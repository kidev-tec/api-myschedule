/**
 * Webhook do Asaas (RF-14, Fase B — SPEC billing-asaas).
 *
 * POST /webhooks/asaas — PÚBLICO (o Asaas não tem nosso Firebase).
 * Auth: header asaas-access-token vs ASAAS_WEBHOOK_TOKEN (constant-time).
 * A conferência diária (billing-daily) cobre avisos que se perderem.
 * Nunca responder 4xx pro Asaas em evento tratável (evita retry loop):
 * evento desconhecido/customer desconhecido → 200 com log.
 */

import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import type { AsaasPayment } from "../services/asaas.js";
import { alertAdmins } from "../services/billing-notices.js";
import {
	applyPayment,
	applySubscriptionEnded,
	type BillingOutcome,
	DISPUTED,
} from "../services/billing-state.js";
import type { AppEnv } from "../types.js";

/**
 * Evento Asaas → subscription_status. null = ignorar.
 *
 * O Asaas envia o campo `event` com UNDERSCORE (ex. "PAYMENT_RECEIVED" —
 * docs.asaas.com/docs/webhook-para-cobrancas e /eventos-para-assinaturas).
 * O formato com ponto ("PAYMENT.CONFIRMED") nunca existiu na API; segue
 * aceito só por compatibilidade com o que já estava no código.
 */
export function eventToStatus(event: string): string | null {
	const outcome = OUTCOMES[event.replaceAll(".", "_")];
	return outcome ? STATUS[outcome] : null;
}

const STATUS = {
	paid: "active",
	overdue: "past_due",
	refunded: "canceled",
	ended: "canceled",
} as const;

const OUTCOMES: Record<string, BillingOutcome | "ended"> = {
	PAYMENT_CONFIRMED: "paid",
	PAYMENT_RECEIVED: "paid",
	PAYMENT_OVERDUE: "overdue",
	PAYMENT_REFUNDED: "refunded",
	// cliente contestou no cartão: bloqueia e avisa o painel
	PAYMENT_CHARGEBACK_REQUESTED: "refunded",
	SUBSCRIPTION_INACTIVATED: "ended",
	SUBSCRIPTION_DELETED: "ended",
	SUBSCRIPTION_CANCELED: "ended", // legado (com ponto) — não é evento oficial
};

function tokenMatches(expected: string | undefined, received: string): boolean {
	if (!expected) return false;
	const a = Buffer.from(expected);
	const b = Buffer.from(received);
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

export function asaasWebhookRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.post("/webhooks/asaas", async (c) => {
		const received =
			c.req.header("asaas-access-token") ??
			c.req.header("Asaas-access-token") ??
			"";
		if (!tokenMatches(process.env.ASAAS_WEBHOOK_TOKEN, received)) {
			return c.json({ error: "não autorizado" }, 401);
		}

		const body = (await c.req.json().catch(() => null)) as {
			event?: string;
			payment?: Partial<AsaasPayment>;
			subscription?: { id?: string; customer?: string };
		} | null;

		const event = typeof body?.event === "string" ? body.event : "";
		const name = event.replaceAll(".", "_");
		const outcome = OUTCOMES[name];
		if (!outcome) {
			console.log(`[webhook-asaas] evento ignorado: ${event || "(vazio)"}`);
			return c.json({ ok: true, ignored: true });
		}

		const customerId = (body?.payment ?? body?.subscription)?.customer;
		if (typeof customerId !== "string" || customerId === "") {
			console.log(`[webhook-asaas] ${event} sem customer — ignorado`);
			return c.json({ ok: true, ignored: true });
		}

		const disputed = name === "PAYMENT_CHARGEBACK_REQUESTED";
		const result =
			outcome === "ended"
				? await applySubscriptionEnded(db, customerId, body?.subscription?.id)
				: await applyPayment(db, customerId, outcome, {
						...body?.payment,
						...(disputed ? { status: DISPUTED } : {}),
					});
		if (result.kind === "ignored") {
			// cliente de outro ambiente, conta que nunca pagou ou cobrança antiga
			console.log(`[webhook-asaas] ${event} sem efeito`);
			return c.json({ ok: true, ignored: true });
		}
		if (disputed) {
			await alertAdmins(databaseUrl, result.businessId);
		}
		console.log(`[webhook-asaas] ${result.businessId}: ${result.status}`);
		return c.json({ ok: true, status: result.status });
	});

	return routes;
}
