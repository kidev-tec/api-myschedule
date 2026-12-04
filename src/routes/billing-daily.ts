/**
 * POST /internal/billing-daily — chamado 1x por dia pelo cron da VPS
 * (x-internal-key, igual aos lembretes). Pode rodar de novo sem repetir nada.
 *
 * 1. confere com o Asaas as cobranças (aviso perdido libera/atualiza a conta)
 * 2. devolve ao preço normal quem terminou os meses de promoção
 * 3. avisa quem está perto de vencer
 * 4. retenção: trial/inatividade/churn (0044, roda mesmo sem Asaas)
 */

import { eq, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { getDb } from "../db/connection.js";
import { businesses } from "../db/schema.js";
import {
	type AsaasConfig,
	byDueDate,
	listAnnualPayments,
	listSubscriptionPayments,
	loadAsaasConfig,
	updateSubscriptionValue,
} from "../services/asaas.js";
import { sendBillingNotices } from "../services/billing-notices.js";
import { sendRetentionNotices } from "../services/retention.js";
import {
	applyPayment,
	type BillingOutcome,
	paidMonths,
} from "../services/billing-state.js";
import type { AppEnv } from "../types.js";

const PAYMENT_OUTCOME: Record<string, BillingOutcome> = {
	CONFIRMED: "paid",
	RECEIVED: "paid",
	RECEIVED_IN_CASH: "paid",
	OVERDUE: "overdue",
	REFUNDED: "refunded",
	CHARGEBACK_REQUESTED: "refunded",
};

type Biz = typeof businesses.$inferSelect;

export function billingDailyRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	async function reconcile(config: AsaasConfig, biz: Biz) {
		const payments = [
			...(biz.asaasSubscriptionId
				? await listSubscriptionPayments(config, biz.asaasSubscriptionId)
				: []),
			...(biz.annualRef
				? await listAnnualPayments(
						config,
						biz.annualRef,
						biz.annualInstallments,
					)
				: []),
		];
		// do mais antigo ao mais novo, como os avisos teriam chegado
		payments.sort(byDueDate);
		for (const p of payments) {
			const outcome = PAYMENT_OUTCOME[p.status];
			if (outcome) {
				await applyPayment(db, biz.asaasCustomerId as string, outcome, p);
			}
		}
	}

	async function endPromotion(config: AsaasConfig, biz: Biz) {
		if (
			!biz.asaasSubscriptionId ||
			biz.promoCycles === null ||
			biz.planRegularCents === null ||
			(await paidMonths(db, biz)) < biz.promoCycles
		) {
			return;
		}
		await updateSubscriptionValue(
			config,
			biz.asaasSubscriptionId,
			biz.planRegularCents,
		);
		await db
			.update(businesses)
			.set({ planPriceCents: biz.planRegularCents, promoCycles: null })
			.where(eq(businesses.id, biz.id));
	}

	routes.post("/internal/billing-daily", async (c) => {
		const expected = process.env.INTERNAL_KEY;
		if (!expected) {
			return c.json({ error: "INTERNAL_KEY não configurada" }, 503);
		}
		if (c.req.header("x-internal-key") !== expected) {
			return c.json({ error: "não autorizado" }, 401);
		}

		const config = loadAsaasConfig(process.env);
		let checked = 0;
		let failed = 0;
		if (config) {
			const rows = await db
				.select()
				.from(businesses)
				.where(
					sql`${businesses.asaasCustomerId} IS NOT NULL AND ${or(
						sql`${businesses.asaasSubscriptionId} IS NOT NULL`,
						sql`${businesses.annualRef} IS NOT NULL`,
					)}`,
				);
			for (const biz of rows) {
				try {
					await reconcile(config, biz);
					await endPromotion(config, biz);
					checked++;
				} catch (e) {
					// uma conta com problema não para as outras
					failed++;
					console.error(`[billing-daily] ${biz.id}:`, e);
				}
			}
		}
		const notices = await sendBillingNotices(databaseUrl);
		const retention = await sendRetentionNotices(databaseUrl);
		return c.json({ checked, failed, notices, retention });
	});

	return routes;
}
