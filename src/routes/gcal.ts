/**
 * RF-08 — Google Calendar (OAuth 2 toques).
 *
 * Fluxo (client OAuth tipo "installed", sem backend secret exposure):
 * 1. GET  /v1/gcal/auth-url  (authed) → { url } consent screen
 *    — SEC-01: `state` aleatório de uso único (gcal_oauth_states: sha256 no
 *      banco, TTL 10 min) vinculado ao usuário que pediu a URL.
 * 2. Google → GET /v1/gcal/callback?code=...&state=<aleatório>
 *    → consome o state (UPDATE atômico, uso único) → troca code por tokens
 *      → salva refresh_token no business do DONO do state
 *      → HTML "autorizado, volte ao app"
 * 3. Espelho: todo agendamento confirmado ganha evento no Calendar
 *    (POST /v1/gcal/disconnect remove)
 */

import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { getDb } from "../db/connection.js";
import { businesses, gcalOAuthStates, users } from "../db/schema.js";
import { encryptToken } from "../domain/token-crypto.js";
import type { AppEnv } from "../types.js";

const GCAL_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GCAL_TOKEN = "https://oauth2.googleapis.com/token";
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const GCAL_STATE_TTL_MS = 10 * 60 * 1000;

function env(name: string): string {
	return process.env[name] ?? "";
}

/** SEC-01: guarda só o sha256 — vazamento do banco não permite forjar state. */
function sha256(s: string): string {
	return createHash("sha256").update(s).digest("hex");
}

function redirectUri(): string {
	// redirect_uris do client "installed": loopback. Em dev: porta da API.
	return env("GCAL_REDIRECT_URI") || "http://localhost:3200/v1/gcal/callback";
}

export function gcalRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	// RF-S7 (SPEC-seguranca-lgpd, ADR-3): fail-closed no padrão da casa
	// (igual Asaas sem ASAAS_API_KEY). Produção sem GCAL_ENC_KEY → o refresh
	// token seria gravado em plaintext → 503 nas rotas do fluxo OAuth.
	// Boot log ERROR UMA vez (a factory roda 1x por processo).
	const gcalEncMissing =
		process.env.NODE_ENV === "production" && !process.env.GCAL_ENC_KEY;
	if (gcalEncMissing) {
		console.error(
			"[gcal] FALHA DE CONFIGURAÇÃO: NODE_ENV=production sem GCAL_ENC_KEY — /v1/gcal/* responde 503 (fail-closed). Configure a chave e redeploye.",
		);
	}
	const failClosed = (c: Context<AppEnv>) =>
		c.json(
			{
				error:
					"Conexão com o Google Calendar temporariamente indisponível. Contate o suporte.",
			},
			503,
		);

	// 1) URL de consentimento (authed)
	routes.get("/gcal/auth-url", async (c) => {
		if (gcalEncMissing) return failClosed(c);
		const uid = c.get("authUser").uid;
		const me = (
			await db.select().from(users).where(eq(users.firebaseUid, uid)).limit(1)
		)[0];
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);

		// SEC-01: state aleatório opaco (CSPRNG 256 bits), persistido como
		// sha256 com TTL de 10 min, vinculado ao usuário — uso único abaixo.
		const state = randomBytes(32).toString("base64url");
		await db.insert(gcalOAuthStates).values({
			stateHash: sha256(state),
			userId: me.id,
			expiresAt: new Date(Date.now() + GCAL_STATE_TTL_MS),
		});
		// purge oportunista: expirados e já consumidos
		await db
			.delete(gcalOAuthStates)
			.where(
				or(
					lt(gcalOAuthStates.expiresAt, sql`now()`),
					isNotNull(gcalOAuthStates.usedAt),
				),
			);

		const url = new URL(GCAL_AUTH);
		url.searchParams.set("client_id", env("GCAL_CLIENT_ID"));
		url.searchParams.set("redirect_uri", redirectUri());
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", GCAL_SCOPE);
		url.searchParams.set("access_type", "offline"); // refresh_token
		url.searchParams.set("prompt", "consent"); // garante refresh_token
		url.searchParams.set("state", state);
		return c.json({ url: url.toString() });
	});

	// 2) callback do Google (sem auth — o dono vem da linha do state)
	routes.get("/gcal/callback", async (c) => {
		if (gcalEncMissing) return failClosed(c);
		const code = c.req.query("code");
		const state = c.req.query("state");
		if (!code || !state) {
			return c.html("<h1>Faltou código de autorização</h1>", 400);
		}

		// SEC-01: consumo único atômico — o UPDATE só vence 1x por state
		// (forjado/expirado/replay não retorna linha → 400 genérico, sem
		// revelar motivo). O dono vem da LINHA, nunca do query string.
		const consumed = await db
			.update(gcalOAuthStates)
			.set({ usedAt: new Date() })
			.where(
				and(
					eq(gcalOAuthStates.stateHash, sha256(state)),
					isNull(gcalOAuthStates.usedAt),
					gt(gcalOAuthStates.expiresAt, sql`now()`),
				),
			)
			.returning({ userId: gcalOAuthStates.userId });
		const ownerId = consumed[0]?.userId;
		if (!ownerId) {
			return c.html(
				"<h1>Link de autorização inválido ou expirado</h1><p>Gere a autorização novamente no app.</p>",
				400,
			);
		}

		const me = (
			await db.select().from(users).where(eq(users.id, ownerId)).limit(1)
		)[0];
		if (!me) return c.html("<h1>Usuário não encontrado</h1>", 404);

		const tokenRes = await fetch(GCAL_TOKEN, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				code,
				client_id: env("GCAL_CLIENT_ID"),
				client_secret: env("GCAL_CLIENT_SECRET"),
				redirect_uri: redirectUri(),
				grant_type: "authorization_code",
			}),
		});
		if (!tokenRes.ok) {
			return c.html("<h1>Google recusou a autorização</h1>", 502);
		}
		const tokens = (await tokenRes.json()) as {
			refresh_token?: string;
		};
		if (!tokens.refresh_token) {
			return c.html(
				"<h1>Sem permissão permanente</h1><p>Autorize novamente aceitando 'manter conectado'.</p>",
				400,
			);
		}

		await db
			.update(businesses)
			.set({
				// B9: refresh_token cifrado em repouso (AES-256-GCM)
				gcalRefreshToken: encryptToken(tokens.refresh_token),
				gcalConnectedAt: new Date(),
			})
			.where(eq(businesses.id, me.businessId));

		return c.html(
			'<div style="font-family:system-ui;text-align:center;padding:40px">' +
				"<h1>✅ Google Calendar conectado!</h1>" +
				"<p>Volte ao app AGENVA — os agendamentos confirmados vão aparecer no seu Calendar.</p>" +
				"</div>",
		);
	});

	// 3) status + disconnect (authed)
	routes.get("/gcal/status", async (c) => {
		const uid = c.get("authUser").uid;
		const me = (
			await db.select().from(users).where(eq(users.firebaseUid, uid)).limit(1)
		)[0];
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		const biz = (
			await db
				.select({ gcal: businesses.gcalConnectedAt })
				.from(businesses)
				.where(eq(businesses.id, me.businessId))
				.limit(1)
		)[0];
		return c.json({ connected: Boolean(biz?.gcal) });
	});

	routes.delete("/gcal", async (c) => {
		const uid = c.get("authUser").uid;
		const me = (
			await db.select().from(users).where(eq(users.firebaseUid, uid)).limit(1)
		)[0];
		/* v8 ignore next -- inatingível: paywall/404 pega ghost antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		await db
			.update(businesses)
			.set({ gcalRefreshToken: null, gcalConnectedAt: null })
			.where(eq(businesses.id, me.businessId));
		return c.json({ ok: true });
	});

	return routes;
}
