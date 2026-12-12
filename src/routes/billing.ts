/**
 * Billing (RF-14 — SPEC .planning/billing-asaas/SPEC.md, Fase A).
 *
 * - GET  /plans                 preços e promoção do painel (público)
 * - GET  /billing/subscription  plano, validade e últimos pagamentos
 * - GET  /billing/promo-links/:code  plano e preço de um link de promoção
 * - POST /billing/checkout      cria (ou reabre) a cobrança no Asaas
 * - POST /billing/cancel        para a cobrança mensal
 *
 * O app nunca fala com o Asaas: só recebe a URL de checkout.
 * Quem libera o acesso é o pagamento (webhook ou conferência diária).
 */

import { and, count, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { type Db, getDb } from "../db/connection.js";
import { billingPayments, businesses, users } from "../db/schema.js";
import { effectiveStatus, GRACE_DAYS } from "../domain/access.js";
import { brDate, type Installment, type Plan } from "../domain/pricing.js";
import { linkInstallments, type PromoLink } from "../domain/promo-link.js";
import {
	type AsaasConfig,
	cancelSubscription,
	createAnnualPayment,
	createCustomer,
	createSubscription,
	deleteAnnualPayment,
	getAnnualState,
	getSubscriptionState,
	loadAsaasConfig,
	updateCustomerCpf,
} from "../services/asaas.js";
import { SUBSCRIPTION_URL } from "../services/billing-notices.js";
import { paidMonths } from "../services/billing-state.js";
import { loadPlans, loadSettings } from "../services/plans.js";
import {
	markCheckout,
	markOpened,
	usablePromo,
} from "../services/promo-links.js";
import type { AppEnv } from "../types.js";

type Biz = typeof businesses.$inferSelect;

const DAY = 86_400_000;
/** Plano anual: dá para renovar nos últimos 30 dias, sem perder os que restam. */
const RENEW_DAYS = 30;

const UNAVAILABLE = { error: "Cobrança indisponível no momento" };
const PROCESSING = {
	error:
		"Sua cobrança está sendo processada. Aguarde um minuto e tente de novo.",
};

async function loadOwner(db: Db, uid: string) {
	const row = (
		await db
			.select({ me: users, biz: businesses })
			.from(users)
			.innerJoin(businesses, eq(businesses.id, users.businessId))
			.where(eq(users.firebaseUid, uid))
			.limit(1)
	)[0];
	return { me: row?.me, biz: row?.biz };
}

function canRenewAnnual(biz: Biz): boolean {
	return (
		biz.plan === "annual" &&
		biz.paidUntil !== null &&
		biz.paidUntil.getTime() - Date.now() <= RENEW_DAYS * DAY
	);
}

/** Em dia e sem nada a pagar agora. */
function nothingToPay(biz: Biz): boolean {
	return (
		biz.subscriptionStatus === "active" &&
		effectiveStatus(biz) === "active" &&
		(biz.asaasSubscriptionId !== null || biz.annualRef !== null) &&
		!canRenewAnnual(biz)
	);
}

/** A cobrança anual guardada já foi paga (não é uma pendência)? */
async function annualSettled(db: Db, biz: Biz): Promise<boolean> {
	const [row] = await db
		.select({ n: count() })
		.from(billingPayments)
		.where(
			and(
				eq(billingPayments.businessId, biz.id),
				eq(billingPayments.ref, biz.annualRef as string),
				eq(billingPayments.status, "paid"),
			),
		);
	return (row as { n: number }).n > 0;
}

type Wanted = {
	plan: Plan;
	installments: number;
	chargeCents: number;
	/** O valor que a pessoa viu na tela não é mais o atual. */
	priceChanged: boolean;
	regularCents: number;
	cycles: number | null;
	/** Link de promoção usado; null = compra comum. */
	promoLinkId: string | null;
};

type Offer = {
	plan: Plan;
	priceCents: number;
	regularCents: number;
	cycles: number | null;
	installments: Installment[];
};

/** O que o link oferece: o plano e o preço são dele, não os do painel geral. */
async function promoOffer(db: Db, link: PromoLink): Promise<Offer> {
	const settings = await loadSettings(db);
	const annual = link.plan === "annual";
	return {
		plan: link.plan,
		priceCents: link.priceCents,
		regularCents: annual ? settings.annualCents : settings.monthlyCents,
		cycles: annual ? null : link.monthlyCycles,
		installments: linkInstallments(link, settings.installmentRates),
	};
}

async function generalOffer(db: Db, plan: Plan): Promise<Offer> {
	const plans = await loadPlans(db);
	return {
		plan,
		priceCents: plans[plan].price_cents,
		regularCents: plans[plan].regular_cents,
		cycles:
			plan === "monthly" && plans.promotion?.monthly
				? plans.promotion.monthly_cycles
				: null,
		installments: plan === "annual" ? plans.annual.installments : [],
	};
}

/**
 * Voltou sem ter pago: reabre a cobrança igual à pedida. Se mudou de plano,
 * de parcelas ou o preço mudou, apaga a pendente para não ficarem duas.
 */
async function resolvePending(
	db: Db,
	config: AsaasConfig,
	biz: Biz,
	want: Wanted,
): Promise<{ invoiceUrl: string } | "processing" | "price_changed" | null> {
	// cobrança de um link não é reaberta numa compra comum (e vice-versa)
	const sameOrigin = biz.promoLinkId === want.promoLinkId;
	if (biz.asaasSubscriptionId) {
		const state = await getSubscriptionState(config, biz.asaasSubscriptionId);
		if (state.kind === "processing") return "processing";
		if (state.kind === "payable") {
			const samePrice =
				state.valueCents === undefined || state.valueCents === want.chargeCents;
			const subscriber = (await paidMonths(db, biz)) > 0;
			const sameCharge =
				(samePrice && sameOrigin) ||
				// já é assinante: o preço contratado não muda (a não ser por link)
				(want.promoLinkId === null && subscriber);
			if (want.plan === "monthly" && sameCharge) {
				// ainda não pagou: valem as condições que a tela mostra agora
				if (!subscriber) {
					await db
						.update(businesses)
						.set({
							planPriceCents: want.chargeCents,
							planRegularCents: want.regularCents,
							promoCycles: want.cycles,
						})
						.where(eq(businesses.id, biz.id));
				}
				return { invoiceUrl: state.invoiceUrl };
			}
			// só apaga a cobrança antiga depois de a pessoa aceitar o preço novo
			if (want.priceChanged) return "price_changed";
			await cancelSubscription(config, biz.asaasSubscriptionId);
		}
	}
	if (biz.annualRef && !(await annualSettled(db, biz))) {
		const state = await getAnnualState(
			config,
			biz.annualRef,
			biz.annualInstallments,
		);
		if (state.kind === "processing") return "processing";
		if (state.kind === "payable") {
			if (
				want.plan === "annual" &&
				sameOrigin &&
				biz.annualInstallments === want.installments &&
				state.valueCents === want.chargeCents
			) {
				return { invoiceUrl: state.invoiceUrl };
			}
			if (want.priceChanged) return "price_changed";
			await deleteAnnualPayment(config, biz.annualRef, biz.annualInstallments);
		}
	}
	return want.priceChanged ? "price_changed" : null;
}

/**
 * A subscription não traz a URL: ela fica na cobrança, gerada em seguida
 * (provado no sandbox). Tenta algumas vezes; sem URL o app orienta a repetir.
 */
async function findInvoiceUrl(config: AsaasConfig, subscriptionId: string) {
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			await new Promise((r) => setTimeout(r, attempt * 1500));
			const resp = await fetch(
				`${config.baseUrl}/v3/payments?subscription=${subscriptionId}&limit=1`,
				{ headers: { access_token: config.apiKey } },
			);
			if (!resp.ok) continue;
			const pays = (await resp.json()) as {
				data?: { invoiceUrl?: string; bankSlipUrl?: string }[];
			};
			const url = pays.data?.[0]?.invoiceUrl ?? pays.data?.[0]?.bankSlipUrl;
			if (url) return url;
		} catch {
			/* best-effort */
		}
	}
	return null;
}

export function billingRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	// público: o site também mostra estes preços
	routes.use("/plans", cors({ origin: "*", allowMethods: ["GET"] }));
	routes.get("/plans", async (c) => {
		c.header("Cache-Control", "no-store");
		return c.json(await loadPlans(db));
	});

	routes.get("/billing/subscription", async (c) => {
		const { biz } = await loadOwner(db, c.get("authUser").uid);
		if (!biz) return c.json({ error: "Usuário não encontrado" }, 404);
		const payments = await db
			.select()
			.from(billingPayments)
			.where(eq(billingPayments.businessId, biz.id))
			.orderBy(desc(billingPayments.dueDate), desc(billingPayments.createdAt))
			.limit(12);
		const overdue =
			biz.subscriptionStatus === "past_due" ||
			effectiveStatus(biz) === "past_due";
		return c.json({
			status: effectiveStatus(biz),
			// 0044: fonte única de onde a assinatura é gerenciada (RF-R5)
			subscription_url: SUBSCRIPTION_URL,
			plan: biz.plan,
			paid_until: biz.paidUntil?.toISOString() ?? null,
			price_cents: biz.planPriceCents,
			regular_cents: biz.planRegularCents,
			promo_cycles: biz.promoCycles,
			installments: biz.annualInstallments,
			overdue,
			grace_until:
				overdue && biz.paidUntil
					? new Date(biz.paidUntil.getTime() + GRACE_DAYS * DAY).toISOString()
					: null,
			canceled: biz.subscriptionStatus === "canceled",
			can_pay: !nothingToPay(biz),
			can_cancel: biz.asaasSubscriptionId !== null,
			payments: payments.map((p) => ({
				id: p.asaasPaymentId,
				plan: p.plan,
				status: p.status,
				value_cents: p.valueCents,
				due_date: p.dueDate,
			})),
		});
	});

	routes.get("/billing/promo-links/:code", async (c) => {
		const { biz, me } = await loadOwner(db, c.get("authUser").uid);
		if (!biz) return c.json({ error: "Usuário não encontrado" }, 404);
		const promo = await usablePromo(
			db,
			c.req.param("code"),
			biz,
			(me as { email: string }).email,
		);
		if ("error" in promo) return c.json({ error: promo.error }, promo.status);
		await markOpened(db, promo.link.id, biz.id);
		const offer = await promoOffer(db, promo.link);
		return c.json({
			code: promo.link.code,
			message: promo.link.message,
			plan: offer.plan,
			price_cents: offer.priceCents,
			regular_cents: offer.regularCents,
			monthly_cycles: offer.cycles,
			installments: offer.installments,
			ends_at: promo.link.endsAt?.toISOString() ?? null,
		});
	});

	routes.post("/billing/cancel", async (c) => {
		const { biz } = await loadOwner(db, c.get("authUser").uid);
		if (!biz) return c.json({ error: "Usuário não encontrado" }, 404);
		if (!biz.asaasSubscriptionId) {
			return c.json(
				{ error: "Você não tem cobrança mensal para cancelar" },
				409,
			);
		}
		try {
			const config = loadAsaasConfig(process.env);
			if (!config) throw new Error("ASAAS_API_KEY ausente");
			await cancelSubscription(config, biz.asaasSubscriptionId);
		} catch (e) {
			console.error("[billing] falha ao cancelar no Asaas:", e);
			return c.json(
				{
					error: "Não conseguimos cancelar agora. Tente de novo em instantes.",
				},
				503,
			);
		}
		const paying = ["active", "past_due"].includes(biz.subscriptionStatus);
		const next = {
			...biz,
			subscriptionStatus: paying ? "canceled" : biz.subscriptionStatus,
		};
		await db
			.update(businesses)
			.set({
				asaasSubscriptionId: null,
				subscriptionStatus: next.subscriptionStatus,
				// 0045: carimba a transição (churn — SPEC-metrics ADR-M4)
				...(paying ? { subscriptionStatusChangedAt: new Date() } : {}),
			})
			.where(eq(businesses.id, biz.id));
		return c.json({
			ok: true,
			status: effectiveStatus(next),
			paid_until: biz.paidUntil?.toISOString() ?? null,
		});
	});

	routes.post("/billing/checkout", async (c) => {
		const config = loadAsaasConfig(process.env);
		if (config === null) {
			return c.json(UNAVAILABLE, 503);
		}

		const body = (await c.req.json().catch(() => null)) as {
			cpf_cnpj?: unknown;
			plan?: unknown;
			installments?: unknown;
			expected_cents?: unknown;
			promo_code?: unknown;
		} | null;
		// Asaas sandbox exige CPF/CNPJ do pagador (descoberta Fase D 20/09:
		// sem isso a subscription é rejeitada com invalid_object)
		const cpfCnpj =
			typeof body?.cpf_cnpj === "string"
				? body.cpf_cnpj.replace(/\D/g, "")
				: "";
		if (cpfCnpj.length !== 11 && cpfCnpj.length !== 14) {
			return c.json(
				{ error: "Informe seu CPF (11 números) para criar a cobrança" },
				400,
			);
		}

		const { biz, me } = await loadOwner(db, c.get("authUser").uid);
		if (!biz) return c.json({ error: "Usuário não encontrado" }, 404);

		let link: PromoLink | null = null;
		if (typeof body?.promo_code === "string") {
			const promo = await usablePromo(
				db,
				body.promo_code,
				biz,
				(me as { email: string }).email,
			);
			if ("error" in promo) {
				return c.json({ error: promo.error }, promo.status);
			}
			link = promo.link;
		}

		// o link dita o plano; app antigo não manda plano: continua no mensal
		const plan = link?.plan ?? body?.plan ?? "monthly";
		const installments = body?.installments ?? 1;
		if (
			(plan !== "monthly" && plan !== "annual") ||
			typeof installments !== "number" ||
			(plan === "monthly" && installments !== 1)
		) {
			return c.json({ error: "Escolha um plano válido" }, 400);
		}
		if (nothingToPay(biz)) {
			return c.json({ error: "Você já tem uma assinatura ativa" }, 409);
		}

		const offer = link
			? await promoOffer(db, link)
			: await generalOffer(db, plan);
		const option = offer.installments.find((i) => i.count === installments);
		if (installments !== 1 && !option) {
			return c.json(
				{ error: "Esse parcelamento não está disponível. Escolha outro." },
				400,
			);
		}
		const totalCents = option?.total_cents ?? offer.priceCents;

		try {
			const pending = await resolvePending(db, config, biz, {
				plan,
				installments,
				promoLinkId: link?.id ?? null,
				regularCents: offer.regularCents,
				cycles: offer.cycles,
				chargeCents: option?.installment_cents ?? offer.priceCents,
				priceChanged:
					body?.expected_cents !== undefined &&
					body.expected_cents !== totalCents,
			});
			if (pending === "processing") return c.json(PROCESSING, 409);
			if (pending === "price_changed") {
				return c.json(
					{
						error: "O preço foi atualizado. Confira o novo valor.",
						code: "price_changed",
					},
					409,
				);
			}
			if (pending) return c.json(pending, 200);

			// Sempre atualiza o CPF: o Asaas rejeita cobrança sem cpfCnpj e a
			// pessoa pode ter errado na primeira tentativa.
			if (biz.asaasCustomerId) {
				await updateCustomerCpf(config, biz.asaasCustomerId, cpfCnpj);
			}
			const customerId =
				biz.asaasCustomerId ??
				(
					await createCustomer(config, {
						name: biz.name,
						email: (me as { email: string }).email,
						externalReference: biz.id,
						cpfCnpj,
					})
				).id;

			// 1º vencimento: amanhã (o Asaas exige data futura) ou o fim do que a
			// pessoa já tem — ninguém perde dias de teste nem dias pagos.
			const nextDue = brDate(
				new Date(
					Math.max(
						Date.now() + DAY,
						biz.trialEndsAt?.getTime() ?? 0,
						biz.paidUntil?.getTime() ?? 0,
					),
				),
			);
			const contract = {
				asaasCustomerId: customerId,
				planPriceCents: totalCents,
				planRegularCents: offer.regularCents,
				promoCycles: offer.cycles,
				promoLinkId: link?.id ?? null,
			};
			if (link) await markCheckout(db, link.id, biz.id);

			if (plan === "annual") {
				// à vista/parcelado é cobrado já; o ano soma ao que ainda resta
				const payment = await createAnnualPayment(config, {
					customerId,
					dueDate: brDate(new Date(Date.now() + DAY)),
					totalCents,
					installments,
				});
				await db
					.update(businesses)
					.set({
						...contract,
						asaasSubscriptionId: null,
						annualRef: payment.installment ?? payment.id,
						annualInstallments: installments,
					})
					.where(eq(businesses.id, biz.id));
				return c.json({ invoiceUrl: payment.invoiceUrl ?? null }, 201);
			}

			const subscription = await createSubscription(config, {
				customerId,
				nextDueDate: nextDue,
				valueCents: totalCents,
			});
			await db
				.update(businesses)
				.set({
					...contract,
					asaasSubscriptionId: subscription.id,
					annualRef: null,
					annualInstallments: null,
				})
				.where(eq(businesses.id, biz.id));
			return c.json(
				{ invoiceUrl: await findInvoiceUrl(config, subscription.id) },
				201,
			);
		} catch (e) {
			// o Asaas confere os dígitos do CPF/CNPJ: a pessoa pode corrigir
			if (/CPF\/CNPJ[^"]*inv[áa]lido/i.test(String(e))) {
				return c.json({ error: "CPF inválido. Confira os números." }, 400);
			}
			console.error("[billing] falha no checkout do Asaas:", e);
			return c.json(UNAVAILABLE, 503);
		}
	});

	return routes;
}
