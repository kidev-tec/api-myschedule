/**
 * Rotas de infraestrutura 2026-09-16:
 * - POST/DELETE /devices — registro de token FCM (auth obrigatória)
 * - GET  /businesses/:slug/logo — logo pública (sem auth; app + link de agendamento)
 * - POST /internal/appointment-reminders — lembretes de compromisso (F2)
 */

import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import {
	appointments,
	businesses,
	clients,
	deviceTokens,
	services,
	users,
} from "../db/schema.js";
import { notify } from "../services/notify.js";
import type { AppEnv } from "../types.js";

export function deviceRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.post("/devices", async (c) => {
		const authUser = c.get("authUser");
		const me = (
			await db
				.select()
				.from(users)
				.where(eq(users.firebaseUid, authUser.uid))
				.limit(1)
		)[0];
		/* v8 ignore next -- inatingível: paywall/auth retorna antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);

		const body = (await c.req.json().catch(() => null)) as {
			fcmToken?: unknown;
			platform?: unknown;
		} | null;
		const token =
			typeof body?.fcmToken === "string" ? body.fcmToken.trim() : "";
		const platform = body?.platform;
		if (token.length < 10) {
			return c.json({ error: "Dispositivo inválido" }, 400);
		}
		if (platform !== "android" && platform !== "ios") {
			return c.json({ error: "platform deve ser android ou ios" }, 400);
		}
		await db
			.insert(deviceTokens)
			.values({ userId: me.id, fcmToken: token, platform })
			.onConflictDoUpdate({
				target: deviceTokens.fcmToken,
				set: { userId: me.id, platform, updatedAt: new Date() },
			});
		return c.json({ ok: true }, 201);
	});

	routes.delete("/devices", async (c) => {
		const body = (await c.req.json().catch(() => null)) as {
			fcmToken?: unknown;
		} | null;
		const token =
			typeof body?.fcmToken === "string" ? body.fcmToken.trim() : "";
		if (token.length < 10) {
			return c.json({ error: "Dispositivo inválido" }, 400);
		}
		await db.delete(deviceTokens).where(eq(deviceTokens.fcmToken, token));
		return c.body(null, 204);
	});

	return routes;
}

/** Logo pública do business — servida direto do Postgres (bytea). */
export function logoRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.get("/businesses/:slug/logo", async (c) => {
		const biz = (
			await db
				.select()
				.from(businesses)
				.where(eq(businesses.slug, c.req.param("slug")))
				.limit(1)
		)[0];
		if (!biz?.logoData || !biz.logoMime) {
			return c.json({ error: "logo não encontrada" }, 404);
		}
		c.header("Content-Type", biz.logoMime);
		c.header("Cache-Control", "public, max-age=300");
		return c.body(new Uint8Array(biz.logoData));
	});

	return routes;
}

/**
 * Rotas internas (chamadas por cron externo).
 * Proteção: header x-internal-key === INTERNAL_KEY (401 errado/ausente;
 * 503 se INTERNAL_KEY não configurado — fail-closed).
 *
 * A rota de lembretes de trial foi extinta com o fim da gratuidade (SPEC
 * sem trial, nada a lembrar. O cron externo deve ser desligado no deploy.
 */
export function internalRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	/**
	 * POST /internal/appointment-reminders — lembrete de compromisso (F2).
	 *
	 * Mesmo contrato das rotas internas: header x-internal-key, chamado por
	 * job externo (cron do servidor chama a cada 30 min). Varre appointments
	 * confirmados/pending que começam entre agora e 24h, cujo lembrete ainda
	 * não foi enviado, e manda push pro prestador via FCM.
	 *
	 * Idempotência: appointments.reminderSentAt (migration 0014) é reservado
	 * antes do envio — repetir o job, mesmo ao mesmo tempo, não duplica push.
	 * Entrega no máximo uma vez: se o processo cair entre a reserva e o envio,
	 * o lembrete daquele agendamento não é reenviado.
	 */
	routes.post("/internal/appointment-reminders", async (c) => {
		const expected = process.env.INTERNAL_KEY;
		if (!expected) {
			return c.json({ error: "INTERNAL_KEY não configurada" }, 503);
		}
		if (c.req.header("x-internal-key") !== expected) {
			return c.json({ error: "não autorizado" }, 401);
		}

		const now = new Date();
		const in24h = new Date(now.getTime() + 24 * 3_600_000);
		// pendentes/confirmados que começam em <=24h e ainda sem lembrete
		const rows = await db
			.select({
				id: appointments.id,
				startsAt: appointments.startsAt,
				serviceName: services.name,
				clientName: clients.name,
				userId: appointments.userId,
				businessTimezone: businesses.timezone,
			})
			.from(appointments)
			.innerJoin(services, eq(services.id, appointments.serviceId))
			.innerJoin(clients, eq(clients.id, appointments.clientId))
			.innerJoin(businesses, eq(businesses.id, appointments.businessId))
			.where(
				and(
					sql`${appointments.status} IN ('pending', 'confirmed')`,
					gt(appointments.startsAt, now),
					lte(appointments.startsAt, in24h),
					sql`(${appointments.reminderSentAt} IS NULL)`,
					// bloqueio de horário não é compromisso com cliente
					sql`${appointments.source} <> 'block'`,
				),
			);

		let sent = 0;
		for (const appt of rows) {
			// Reserva ANTES de enviar: com chamadas simultâneas, só uma consegue
			// marcar a linha; as outras pulam (sem lembrete duplicado).
			const claimed = await db
				.update(appointments)
				.set({ reminderSentAt: now })
				.where(
					and(
						eq(appointments.id, appt.id),
						isNull(appointments.reminderSentAt),
					),
				)
				.returning({ id: appointments.id });
			if (claimed.length === 0) continue;

			const when = appt.startsAt.toLocaleString("pt-BR", {
				day: "2-digit",
				month: "2-digit",
				hour: "2-digit",
				minute: "2-digit",
				// Sempre no fuso do negócio — nunca no fuso do servidor (UTC em prod).
				timeZone: appt.businessTimezone,
			});
			await notify(databaseUrl, {
				userId: appt.userId,
				type: "reminder",
				title: "Lembrete de agendamento",
				body: `${appt.clientName} — ${appt.serviceName} em ${when}`,
				data: {
					appointment_id: appt.id,
					starts_at: appt.startsAt.toISOString(),
				},
			});
			sent++;
		}
		return c.json({ sent, checked: rows.length });
	});

	return routes;
}
