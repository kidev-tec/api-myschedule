/**
 * Paywall (RF-14, fim da gratuidade — SPEC v1.0.0).
 *
 * Regra: quem não assinou/está inadimplente bloqueia ESCRITA (criar/editar
 * agendamentos, serviços, clientes); LEITURA continua liberada para o
 * profissional ver os dados que já existem — o bloqueio tem que incomodar
 * sem destruir o histórico.
 *
 * Estados de subscription_status (regra em domain/access.ts):
 * - 'active'   → pago, tudo liberado
 * - 'pilot'    → degustação/cortesia até trial_ends_at; sem data não vence
 * - 'incomplete' / 'canceled' / 'past_due' / 'trial' legado / desconhecido
 *             → somente leitura (fail-closed)
 */

import { eq } from "drizzle-orm";
import type { Context, Next } from "hono";

// biome_ignore: middleware Hono usa Response | void como assinatura padrão
import { type Db, getDb } from "../db/connection.js";
import { businesses, users } from "../db/schema.js";
import { effectiveStatus, hasAccess } from "../domain/access.js";
import type { AppEnv } from "../types.js";

export type BusinessGate = {
	businessId: string;
	subscriptionStatus: string;
	trialEndsAt: Date | null;
};

/** Busca o business do usuário logado e indica se a conta pode escrever. */
export async function loadBusinessGate(
	db: Db,
	firebaseUid: string,
): Promise<BusinessGate | null> {
	const me = (
		await db
			.select()
			.from(users)
			.where(eq(users.firebaseUid, firebaseUid))
			.limit(1)
	)[0];
	if (!me) return null;
	const biz = (
		await db
			.select()
			.from(businesses)
			.where(eq(businesses.id, me.businessId))
			.limit(1)
	)[0];
	/* v8 ignore next 3 -- inatingível no fluxo real: user sempre tem business
	   (FK NOT NULL + sync atômico); coberto defensivamente */
	if (!biz) return null;
	return {
		businessId: biz.id,
		/* v8 ignore next -- coluna NOT NULL; guard defensivo p/ legado */
		subscriptionStatus: biz.subscriptionStatus ?? "incomplete",
		trialEndsAt: biz.trialEndsAt,
	};
}

export function canWrite(gate: BusinessGate): boolean {
	return hasAccess(gate.subscriptionStatus, gate.trialEndsAt);
}

/** 402 quando a conta não pode escrever. Chame DEPOIS do auth middleware. */
export function requireWritableFactory(databaseUrl: string) {
	return async function requireWritable(
		c: Context<AppEnv>,
		next: Next,
	): Promise<globalThis.Response | undefined> {
		const db: Db = getDb(databaseUrl);
		const gate = await loadBusinessGate(db, c.get("authUser").uid);
		if (!gate) return c.json({ error: "Usuário não encontrado" }, 404);
		if (!canWrite(gate)) {
			return c.json(
				{
					error: "assinatura necessária",
					// CP-3 (copy canônica da SPEC fim-gratuidade v1.0.0)
					hint: "Assine para usar o AGENVA — R$ 29,90/mês, preço promocional de lançamento.",
					subscription_status: effectiveStatus(
						gate.subscriptionStatus,
						gate.trialEndsAt,
					),
				},
				402,
			);
		}
		c.set("businessGate", gate);
		await next();
		return undefined;
	};
}
