/**
 * Módulo de finanças — Fase 5: recebimento online (Asaas, subcontas)
 * (.planning/financas/SPEC-F5-CHECKOUT.md; RF-F13).
 *
 * - GET  /finance/online/account  — disponível? situação da subconta
 * - POST /finance/online/account  — ativa (cria a subconta do negócio)
 * - POST /finance/charges         — cobrança por link de um agendamento
 * - GET  /finance/charges?appointment_id=
 * - DELETE /finance/charges/:id   — cancela cobrança pendente
 *
 * Recurso desligado (env incompleta) → 503. A chave da subconta só existe
 * cifrada no banco; nunca aparece em resposta ou log.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { type Db, getDb } from "../db/connection.js";
import { paidCentsOf } from "../db/finance-queries.js";
import {
	appointments,
	businesses,
	charges,
	clients,
	services,
	users,
} from "../db/schema.js";
import { formatBRL, MAX_CENTS } from "../domain/payment-status.js";
import { dayKey } from "../domain/schedule-day.js";
import { decryptWith, encryptWith } from "../domain/token-crypto.js";
import {
	AsaasError,
	accountInfo,
	accountWallet,
	cancelCharge,
	createCharge,
	createPixKey,
	createSubaccount,
	deleteWebhook,
	ensureCustomer,
	getCharge,
	hasActivePixKey,
	loadSubaccountConfig,
	paymentStatusToEvent,
	registerWebhook,
	type SubaccountConfig,
	subaccountStatus,
} from "../services/asaas-subaccounts.js";
import type { AppEnv } from "../types.js";
import { applyPaymentEvent } from "./charge-events.js";
import {
	firstIssue,
	HttpError,
	requireUser,
	uuidSchema,
} from "./finance-shared.js";

const UNAVAILABLE = "Recebimento online ainda não está disponível";

const digits = (v: string) => v.replace(/\D/g, "");
const localDate = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Data inválida (use AAAA-MM-DD)");

export const COMPANY_TYPES = [
	"MEI",
	"LIMITED",
	"INDIVIDUAL",
	"ASSOCIATION",
] as const;

export const activateSchema = z
	.object({
		name: z.string().trim().min(2, "Informe o nome").max(120).optional(),
		// e-mail da conta Asaas; vazio = e-mail do login. O Asaas não aceita
		// e-mail já usado em outra conta dele.
		email: z.email("E-mail inválido").max(200).optional(),
		cpf_cnpj: z
			.string("Informe o CPF ou CNPJ")
			.transform(digits)
			.refine(
				(v) => v.length === 11 || v.length === 14,
				"CPF ou CNPJ inválido",
			),
		birth_date: localDate.optional(),
		company_type: z.enum(COMPANY_TYPES, "Tipo de empresa inválido").optional(),
		mobile_phone: z
			.string("Informe o celular")
			.transform(digits)
			.refine((v) => v.length === 10 || v.length === 11, "Celular inválido"),
		income_cents: z
			.int("Faturamento mensal inválido")
			.min(1, "Faturamento mensal inválido")
			.max(MAX_CENTS, "Faturamento mensal inválido"),
		postal_code: z
			.string("Informe o CEP")
			.transform(digits)
			.refine((v) => v.length === 8, "CEP inválido"),
		address: z.string("Informe a rua").trim().min(2, "Informe a rua").max(200),
		address_number: z
			.string("Informe o número")
			.trim()
			.min(1, "Informe o número")
			.max(20),
		complement: z.string().trim().max(80).optional(),
		province: z
			.string("Informe o bairro")
			.trim()
			.min(2, "Informe o bairro")
			.max(80),
	})
	.superRefine((b, ctx) => {
		if (b.cpf_cnpj.length === 11 && !b.birth_date) {
			ctx.addIssue({ code: "custom", message: "Informe a data de nascimento" });
		}
		if (b.cpf_cnpj.length === 14 && !b.company_type) {
			ctx.addIssue({ code: "custom", message: "Informe o tipo de empresa" });
		}
	});

export const connectSchema = z.object({
	api_key: z
		.string("Cole a chave de API do Asaas")
		.trim()
		.min(20, "Chave de API inválida. Confira se copiou a chave inteira.")
		.max(400, "Chave de API inválida. Confira se copiou a chave inteira.")
		.refine(
			(v) => !/\s/.test(v),
			"Chave de API inválida. Confira se copiou a chave inteira.",
		),
});

export const chargeCreateSchema = z.object({
	appointment_id: z.uuid("Registro inválido"),
	amount_cents: z
		.int("Valor inválido")
		.min(500, "Valor mínimo para cobrar pelo link: R$ 5,00")
		.max(MAX_CENTS, "Valor inválido")
		.optional(),
	due_date: localDate.optional(),
});

/** Situação geral do Asaas → nossa situação. */
export function mapAccountStatus(
	general: string,
): "approved" | "rejected" | "pending" {
	if (general === "APPROVED") return "approved";
	if (general === "REJECTED") return "rejected";
	return "pending";
}

type Biz = typeof businesses.$inferSelect;

function chargeJson(ch: typeof charges.$inferSelect) {
	return {
		id: ch.id,
		appointment_id: ch.appointmentId,
		amount_cents: ch.amountCents,
		status: ch.status,
		invoice_url: ch.invoiceUrl,
		due_date: ch.dueDate,
		created_at: ch.createdAt,
	};
}

/**
 * RF-S8 (SPEC-seguranca-lgpd): erro do Asaas → mensagem FIXA em PT-BR.
 * O texto bruto do Asaas nunca vai para o cliente (só log server-side,
 * sem chave, sem PII). 400 vira 422 mapeado por allowlist de prefixos
 * conhecidos; desconhecido cai no fallback genérico. Outros status = 502
 * com mensagem fixa.
 */
const ASAAS_422_ALLOWLIST: ReadonlyArray<{
	prefix: RegExp;
	error: string;
	field?: "email";
}> = [
	{
		prefix: /^(o )?e-?mail/i,
		error: "O e-mail informado não pôde ser usado no Asaas.",
		field: "email",
	},
	{
		// Condição conhecida do connect (registro de webhook na conta
		// conectada): mensagem já humana, vira entrada da allowlist.
		prefix: /^limite de webhooks/i,
		error: "Limite de webhooks atingido",
	},
	{
		prefix: /^customer/i,
		error:
			"Os dados da conta não puderam ser validados. Revise os dados e tente de novo.",
	},
	{
		prefix: /^billing/i,
		error:
			"Os dados de cobrança não puderam ser validados. Revise valor e vencimento.",
	},
	{
		prefix: /^(creditcard|card|payment)/i,
		error: "O pagamento não pôde ser processado. Tente novamente mais tarde.",
	},
];
const ASAAS_422_FALLBACK =
	"Não foi possível concluir a operação. Contate o suporte.";
const ASAAS_502 = "O Asaas não respondeu. Tente de novo.";

function asaasHttp(err: AsaasError): {
	status: 422 | 502;
	error: string;
	field?: "email";
} {
	// Detalhe bruto SÓ em log server-side (sem chave, sem PII no log).
	console.error(`[asaas] erro upstream (status ${err.status}):`, err.message);
	if (err.status !== 400) return { status: 502, error: ASAAS_502 };
	const hit = ASAAS_422_ALLOWLIST.find((a) => a.prefix.test(err.message));
	if (!hit) return { status: 422, error: ASAAS_422_FALLBACK };
	return { status: 422, error: hit.error, field: hit.field };
}

export function financeOnlineRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();
	const config = () => loadSubaccountConfig(process.env);

	async function business(db: Pick<Db, "select">, id: string) {
		const [b] = await db
			.select()
			.from(businesses)
			.where(eq(businesses.id, id))
			.limit(1);
		/* v8 ignore next -- business do usuário sempre existe (FK) */
		if (!b) throw new Error("negócio desapareceu");
		return b;
	}

	const subKey = (cfg: SubaccountConfig, b: Biz) =>
		decryptWith(cfg.encKey, b.asaasSubApiKeyEnc as string);

	routes.get("/finance/online/account", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const cfg = config();
		const b = await business(db, user.businessId);
		let status = b.asaasSubStatus;
		if (cfg && status === "pending" && b.asaasSubApiKeyEnc) {
			try {
				const fresh = mapAccountStatus(
					await subaccountStatus(cfg, subKey(cfg, b)),
				);
				if (fresh !== status) {
					status = fresh;
					await db
						.update(businesses)
						.set({ asaasSubStatus: fresh, asaasSubUpdatedAt: new Date() })
						.where(eq(businesses.id, b.id));
				}
			} catch (err) {
				// consulta é melhor-esforço: mantém a situação gravada
				console.warn(
					"[online] status da subconta indisponível:",
					(err as Error).message,
				);
			}
		}
		return c.json({
			available: cfg !== null,
			status,
			mode: status === "none" ? null : b.asaasSubMode,
		});
	});

	routes.post("/finance/online/account", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const cfg = config();
		if (!cfg) return c.json({ error: UNAVAILABLE }, 503);
		const raw = await c.req.json().catch(() => undefined);
		if (raw === undefined) return c.json({ error: "Dados inválidos" }, 400);
		const parsed = activateSchema.safeParse(raw);
		if (!parsed.success) {
			return c.json({ error: firstIssue(parsed.error) }, 400);
		}
		const d = parsed.data;
		try {
			await db.transaction(async (tx) => {
				// trava o negócio: duas ativações simultâneas criam 1 subconta
				const [b] = await tx
					.select()
					.from(businesses)
					.where(eq(businesses.id, user.businessId))
					.for("update");
				/* v8 ignore next -- business do usuário sempre existe (FK) */
				if (!b) throw new Error("negócio desapareceu");
				if (b.asaasSubAccountId) {
					throw new HttpError(409, "O recebimento online já foi ativado");
				}
				const [u] = await tx
					.select({ email: users.email, name: users.name })
					.from(users)
					.where(eq(users.id, user.id));
				/* v8 ignore next -- usuário existe (requireUser) */
				if (!u) throw new Error("usuário desapareceu");
				const sub = await createSubaccount(cfg, b.id, {
					name: d.name ?? u.name,
					email: d.email ?? u.email,
					cpfCnpj: d.cpf_cnpj,
					...(d.cpf_cnpj.length === 11
						? { birthDate: d.birth_date }
						: { companyType: d.company_type }),
					mobilePhone: d.mobile_phone,
					incomeValue: d.income_cents / 100,
					postalCode: d.postal_code,
					address: d.address,
					addressNumber: d.address_number,
					complement: d.complement,
					province: d.province,
				});
				await tx
					.update(businesses)
					.set({
						asaasSubAccountId: sub.id,
						asaasSubWalletId: sub.walletId,
						asaasSubApiKeyEnc: encryptWith(cfg.encKey, sub.apiKey),
						asaasSubStatus: "pending",
						asaasSubUpdatedAt: new Date(),
					})
					.where(eq(businesses.id, b.id));
				// chave Pix aleatória: sem ela o Asaas não gera o QR Pix das
				// cobranças. Melhor-esforço — cartão e boleto funcionam sem.
				try {
					await createPixKey(cfg, sub.apiKey);
				} catch (err) {
					console.warn(
						"[online] chave Pix da subconta não criada:",
						(err as Error).message,
					);
				}
			});
			return c.json(
				{ available: true, status: "pending", mode: "subaccount" },
				201,
			);
		} catch (err) {
			if (err instanceof HttpError) {
				return c.json({ error: err.message }, err.status);
			}
			/* v8 ignore next -- falha inesperada do banco: handler global (500) */
			if (!(err instanceof AsaasError)) throw err;
			const h = asaasHttp(err);
			if (h.status === 422 && h.field === "email") {
				return c.json(
					{
						error: `${h.error} Informe outro e-mail no campo "E-mail da conta Asaas".`,
						field: "email",
					},
					422,
				);
			}
			return c.json({ error: h.error }, h.status);
		}
	});

	/**
	 * Conecta a conta Asaas que o profissional JÁ TEM, pela chave de API que
	 * ele gerou com o nome "Agenva" (revogável no Asaas). A chave dá acesso à
	 * conta inteira: fica só cifrada e nunca volta em resposta.
	 */
	routes.post("/finance/online/connect", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const cfg = config();
		if (!cfg) return c.json({ error: UNAVAILABLE }, 503);
		const raw = await c.req.json().catch(() => undefined);
		if (raw === undefined) return c.json({ error: "Dados inválidos" }, 400);
		const parsed = connectSchema.safeParse(raw);
		if (!parsed.success) {
			return c.json({ error: firstIssue(parsed.error) }, 400);
		}
		const key = parsed.data.api_key;
		try {
			await db.transaction(async (tx) => {
				const [b] = await tx
					.select()
					.from(businesses)
					.where(eq(businesses.id, user.businessId))
					.for("update");
				/* v8 ignore next -- business do usuário sempre existe (FK) */
				if (!b) throw new Error("negócio desapareceu");
				if (b.asaasSubAccountId) {
					throw new HttpError(409, "O recebimento online já foi ativado");
				}
				const info = await accountInfo(cfg, key).catch((err) => {
					if (err instanceof AsaasError && err.status === 401) {
						throw new HttpError(
							422,
							"Chave de API inválida. Confira se copiou a chave inteira.",
						);
					}
					throw err;
				});
				if (info.general !== "APPROVED") {
					throw new HttpError(
						422,
						"Sua conta Asaas ainda não está aprovada. Conclua o cadastro no Asaas e tente de novo.",
					);
				}
				const [u] = await tx
					.select({ email: users.email })
					.from(users)
					.where(eq(users.id, user.id));
				/* v8 ignore next -- usuário existe (requireUser) */
				if (!u) throw new Error("usuário desapareceu");
				const wallet = await accountWallet(cfg, key);
				const webhookId = await registerWebhook(cfg, key, b.id, u.email);
				// chave Pix: só cria se a conta ainda não tiver (melhor-esforço)
				try {
					if (!(await hasActivePixKey(cfg, key))) {
						await createPixKey(cfg, key);
					}
				} catch (err) {
					console.warn(
						"[online] chave Pix da conta conectada não criada:",
						(err as Error).message,
					);
				}
				await tx
					.update(businesses)
					.set({
						/* v8 ignore next -- o Asaas sempre devolve o id no status (sandbox 2026-12-01) */
						asaasSubAccountId: info.id ?? "conectada",
						asaasSubWalletId: wallet,
						asaasSubApiKeyEnc: encryptWith(cfg.encKey, key),
						asaasSubStatus: "approved",
						asaasSubMode: "connected",
						asaasSubWebhookId: webhookId,
						asaasSubUpdatedAt: new Date(),
					})
					.where(eq(businesses.id, b.id));
			});
			return c.json(
				{ available: true, status: "approved", mode: "connected" },
				201,
			);
		} catch (err) {
			if (err instanceof HttpError) {
				return c.json({ error: err.message }, err.status);
			}
			/* v8 ignore next -- falha inesperada do banco: handler global (500) */
			if (!(err instanceof AsaasError)) throw err;
			const h = asaasHttp(err);
			return c.json({ error: h.error }, h.status);
		}
	});

	/**
	 * Desconecta a conta Asaas própria: remove o webhook do Agenva da conta
	 * e APAGA a chave guardada. Conta criada pelo Agenva não sai por aqui.
	 */
	routes.delete("/finance/online/account", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const cfg = config();
		if (!cfg) return c.json({ error: UNAVAILABLE }, 503);
		const b = await business(db, user.businessId);
		if (b.asaasSubStatus === "none" || !b.asaasSubApiKeyEnc) {
			return c.json({ error: "Nenhuma conta Asaas conectada" }, 409);
		}
		if (b.asaasSubMode !== "connected") {
			return c.json(
				{
					error:
						"Esta conta Asaas foi criada pelo Agenva e não pode ser desconectada pelo app. Fale com o suporte.",
				},
				409,
			);
		}
		if (b.asaasSubWebhookId) {
			try {
				await deleteWebhook(cfg, subKey(cfg, b), b.asaasSubWebhookId);
			} catch (err) {
				// chave já revogada no Asaas: segue desconectando mesmo assim
				console.warn("[online] webhook não removido:", (err as Error).message);
			}
		}
		await db
			.update(businesses)
			.set({
				asaasSubAccountId: null,
				asaasSubWalletId: null,
				asaasSubApiKeyEnc: null,
				asaasSubStatus: "none",
				asaasSubMode: "subaccount",
				asaasSubWebhookId: null,
				asaasSubUpdatedAt: new Date(),
			})
			.where(eq(businesses.id, b.id));
		return c.json({ available: true, status: "none", mode: null });
	});

	routes.post("/finance/charges", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const cfg = config();
		if (!cfg) return c.json({ error: UNAVAILABLE }, 503);
		const raw = await c.req.json().catch(() => undefined);
		if (raw === undefined) return c.json({ error: "Dados inválidos" }, 400);
		const parsed = chargeCreateSchema.safeParse(raw);
		if (!parsed.success) {
			return c.json({ error: firstIssue(parsed.error) }, 400);
		}
		const body = parsed.data;
		const b = await business(db, user.businessId);
		if (b.asaasSubStatus !== "approved") {
			return c.json(
				{
					error:
						b.asaasSubStatus === "none"
							? "Ative o recebimento online primeiro"
							: "Seu recebimento online ainda não foi aprovado pelo Asaas",
				},
				409,
			);
		}
		try {
			const charge = await db.transaction(async (tx) => {
				const [a] = await tx
					.select({
						id: appointments.id,
						startsAt: appointments.startsAt,
						status: appointments.status,
						priceCents: appointments.priceCents,
						clientId: appointments.clientId,
						clientName: clients.name,
						service: services.name,
					})
					.from(appointments)
					.innerJoin(clients, eq(clients.id, appointments.clientId))
					.innerJoin(services, eq(services.id, appointments.serviceId))
					.where(
						and(
							eq(appointments.id, body.appointment_id),
							eq(appointments.businessId, user.businessId),
						),
					)
					.for("update", { of: appointments });
				if (!a) throw new HttpError(404, "Agendamento não encontrado");
				if (a.status === "canceled") {
					throw new HttpError(
						422,
						"Agendamento cancelado não pode ser cobrado",
					);
				}
				// RF-S1 (SPEC-seguranca-lgpd): CPF do cliente extinto — o
				// customer do Asaas é criado só com nome + externalReference.
				const [pending] = await tx
					.select({
						total: sql<number>`COALESCE(sum(${charges.amountCents}), 0)::int`,
					})
					.from(charges)
					.where(
						and(
							eq(charges.appointmentId, a.id),
							inArray(charges.status, ["pending", "overdue"]),
						),
					);
				/* v8 ignore next -- agregado sempre devolve 1 linha */
				const pendingCents = pending?.total ?? 0;
				const open =
					a.priceCents - (await paidCentsOf(tx, a.id)) - pendingCents;
				if (open <= 0) {
					throw new HttpError(
						422,
						pendingCents > 0
							? "Já existe cobrança em aberto para todo o saldo deste agendamento"
							: "Este agendamento não tem saldo a cobrar",
					);
				}
				const amount = body.amount_cents ?? open;
				if (amount > open) {
					throw new HttpError(
						422,
						`Valor maior que o saldo a cobrar (${formatBRL(open)})`,
					);
				}
				const tz = b.timezone;
				const today = dayKey(new Date(), tz);
				const apptDay = dayKey(a.startsAt, tz);
				const due = body.due_date ?? (apptDay > today ? apptDay : today);
				if (due < today) {
					throw new HttpError(422, "O vencimento não pode ser no passado");
				}
				const key = subKey(cfg, b);
				const customer = await ensureCustomer(cfg, key, {
					name: a.clientName,
					externalReference: a.clientId,
				});
				const asaas = await createCharge(cfg, key, {
					customer,
					valueCents: amount,
					dueDate: due,
					description: `${a.service} — ${apptDay.split("-").reverse().join("/")}`,
					externalReference: a.id,
				});
				const [created] = await tx
					.insert(charges)
					.values({
						businessId: user.businessId,
						appointmentId: a.id,
						asaasPaymentId: asaas.id,
						amountCents: amount,
						invoiceUrl: asaas.invoiceUrl,
						dueDate: due,
						createdBy: user.id,
					})
					.returning();
				/* v8 ignore next -- INSERT..RETURNING nunca é vazio */
				if (!created) throw new Error("falha ao registrar cobrança");
				return created;
			});
			return c.json({ charge: chargeJson(charge) }, 201);
		} catch (err) {
			if (err instanceof HttpError) {
				return c.json({ error: err.message }, err.status);
			}
			/* v8 ignore next -- falha inesperada do banco: handler global (500) */
			if (!(err instanceof AsaasError)) throw err;
			const h = asaasHttp(err);
			return c.json({ error: h.error }, h.status);
		}
	});

	routes.get("/finance/charges", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const id = c.req.query("appointment_id") ?? "";
		if (!uuidSchema.safeParse(id).success) {
			return c.json({ error: "Registro inválido" }, 400);
		}
		const list = () =>
			db
				.select()
				.from(charges)
				.where(
					and(
						eq(charges.appointmentId, id),
						eq(charges.businessId, user.businessId),
					),
				)
				.orderBy(asc(charges.createdAt));
		let rows = await list();
		// sincroniza as cobranças em aberto com o Asaas (cobre webhook que não
		// chegou); mesma regra e idempotência do webhook
		const cfg = config();
		const open = rows.filter(
			(r) => r.status === "pending" || r.status === "overdue",
		);
		const owner =
			cfg && open.length > 0 ? await business(db, user.businessId) : null;
		// conta desconectada: sem chave não sincroniza (mostra o que está gravado)
		if (cfg && owner?.asaasSubApiKeyEnc) {
			const key = subKey(cfg, owner);
			for (const ch of open) {
				try {
					const p = await getCharge(cfg, key, ch.asaasPaymentId);
					const event = paymentStatusToEvent(p);
					if (event) await applyPaymentEvent(db, ch, event, p);
				} catch (err) {
					console.warn(
						"[online] sincronização da cobrança falhou:",
						(err as Error).message,
					);
				}
			}
			rows = await list();
		}
		return c.json({ charges: rows.map(chargeJson) });
	});

	routes.delete("/finance/charges/:id", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const cfg = config();
		if (!cfg) return c.json({ error: UNAVAILABLE }, 503);
		const id = c.req.param("id");
		if (!uuidSchema.safeParse(id).success) {
			return c.json({ error: "Registro inválido" }, 400);
		}
		const [ch] = await db
			.select()
			.from(charges)
			.where(and(eq(charges.id, id), eq(charges.businessId, user.businessId)))
			.limit(1);
		if (!ch) return c.json({ error: "Cobrança não encontrada" }, 404);
		if (ch.status !== "pending" && ch.status !== "overdue") {
			return c.json({ error: "Só dá para cancelar cobrança em aberto" }, 409);
		}
		const b = await business(db, user.businessId);
		if (!b.asaasSubApiKeyEnc) {
			return c.json(
				{
					error:
						"Recebimento online desconectado. Cancele a cobrança direto no Asaas.",
				},
				409,
			);
		}
		try {
			await cancelCharge(cfg, subKey(cfg, b), ch.asaasPaymentId);
		} catch (err) {
			/* v8 ignore next -- falha inesperada: handler global (500) */
			if (!(err instanceof AsaasError)) throw err;
			const h = asaasHttp(err);
			return c.json({ error: h.error }, h.status);
		}
		const [updated] = await db
			.update(charges)
			.set({ status: "canceled", updatedAt: new Date() })
			.where(eq(charges.id, ch.id))
			.returning();
		/* v8 ignore next -- UPDATE..RETURNING na linha encontrada */
		if (!updated) throw new Error("cobrança desapareceu");
		return c.json({ charge: chargeJson(updated) });
	});

	return routes;
}
