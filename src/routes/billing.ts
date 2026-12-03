/**
 * Billing (RF-14 — SPEC .planning/billing-asaas/SPEC.md, Fase A).
 *
 * POST /billing/checkout (authed, writable):
 * - 503 se o ambiente não tem ASAAS_API_KEY (fail-closed)
 * - 409 se o business já tem assinatura ativa
 * - 200 com a cobrança em aberto se já criou a assinatura e não pagou
 * - cria/recupera customer + cria subscription MONTHLY no Asaas,
 *   persiste os ids e devolve { invoiceUrl } pro app abrir no browser.
 *
 * O app nunca fala com o Asaas: só recebe a URL de checkout.
 * O status da assinatura muda EXCLUSIVAMENTE pelo webhook (Fase B).
 */

import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import { businesses, users } from "../db/schema.js";
import {
	createCustomer,
	createSubscription,
	getSubscriptionState,
	loadAsaasConfig,
	updateCustomerCpf,
} from "../services/asaas.js";
import type { AppEnv } from "../types.js";

export function billingRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.post("/billing/checkout", async (c) => {
		const config = loadAsaasConfig(process.env);
		if (config === null || config.planValueCents <= 0) {
			return c.json({ error: "Cobrança indisponível no momento" }, 503);
		}

		const body = (await c.req.json().catch(() => null)) as {
			cpf_cnpj?: unknown;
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

		const me = (
			await db
				.select()
				.from(users)
				.where(eq(users.firebaseUid, c.get("authUser").uid))
				.limit(1)
		)[0];
		/* v8 ignore next -- inatingível: paywall/auth retorna antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);

		const biz = (
			await db
				.select()
				.from(businesses)
				.where(eq(businesses.id, me.businessId))
				.limit(1)
		)[0];
		/* v8 ignore next -- inatingível: FK NOT NULL user→business */
		if (!biz) return c.json({ error: "negócio não encontrado" }, 404);

		if (biz.asaasSubscriptionId && biz.subscriptionStatus === "active") {
			return c.json({ error: "Você já tem uma assinatura ativa" }, 409);
		}

		try {
			// Voltou sem ter pago: reabre a mesma cobrança em vez de travar.
			if (biz.asaasSubscriptionId) {
				const state = await getSubscriptionState(
					config,
					biz.asaasSubscriptionId,
				);
				if (state.kind === "payable") {
					return c.json({ invoiceUrl: state.invoiceUrl }, 200);
				}
				if (state.kind === "processing") {
					return c.json(
						{
							error:
								"Sua cobrança está sendo processada. Aguarde um minuto e tente de novo.",
						},
						409,
					);
				}
			}

			// Sempre atualiza o CPF: o Asaas rejeita subscription sem cpfCnpj
			// e o prestador pode ter errado no primeiro attempt.
			const customer = await (async () => {
				if (biz.asaasCustomerId) {
					await updateCustomerCpf(config, biz.asaasCustomerId, cpfCnpj);
					return { id: biz.asaasCustomerId };
				}
				return createCustomer(config, {
					name: biz.name,
					email: me.email,
					externalReference: biz.id,
					cpfCnpj,
				});
			})();

			// 1º vencimento = amanhã (Asaas exige data futura, YYYY-MM-DD) ou o fim
			// da degustação: quem assina antes não perde os dias que faltam.
			const nextDue = new Date(
				Math.max(Date.now() + 86_400_000, biz.trialEndsAt?.getTime() ?? 0),
			)
				.toISOString()
				.slice(0, 10);
			const subscription = await createSubscription(config, {
				customerId: customer.id,
				nextDueDate: nextDue,
			});

			await db
				.update(businesses)
				.set({
					asaasCustomerId: customer.id,
					asaasSubscriptionId: subscription.id,
				})
				.where(eq(businesses.id, biz.id));

			// A subscription não traz invoiceUrl — a URL de pagamento fica na
			// COBRANça gerada por ela (provado no sandbox, Fase D). Buscamos a
			// payment mais recente do customer; se falhar, devolve null e o app
			// orientará a conferir o e-mail.
			// O Asaas gera a cobrança da subscription ASYNC — a URL de pagamento
			// nem sempre existe no primeiro GET (race provada no sandbox). Retry
			// curto; se ainda não houver, null e o app orienta pelo e-mail.
			let invoiceUrl: string | null = null;
			for (let attempt = 0; attempt < 5 && invoiceUrl === null; attempt++) {
				try {
					// delay entre tentativas: o Asaas gera a cobrança async
					// (o delay do attempt 0 é pulado — primeira consulta imediata)
					await new Promise((r) => setTimeout(r, attempt * 1500));
					const paysResp = await fetch(
						`${config.baseUrl}/v3/payments?subscription=${subscription.id}&limit=1`,
						{ headers: { access_token: config.apiKey } },
					);
					if (paysResp.ok) {
						const pays = (await paysResp.json()) as {
							data?: { invoiceUrl?: string; bankSlipUrl?: string }[];
						};
						const first = pays.data?.[0];
						invoiceUrl = first?.invoiceUrl ?? first?.bankSlipUrl ?? null;
					}
				} catch {
					/* best-effort */
				}
			}

			return c.json({ invoiceUrl }, 201);
		} catch (e) {
			console.error("[billing] falha no checkout do Asaas:", e);
			return c.json({ error: "Cobrança indisponível no momento" }, 503);
		}
	});

	return routes;
}
