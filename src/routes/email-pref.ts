/**
 * 0044 — GET /v1/p/email-pref/:userId?token= (RF-R6, público).
 * Unsubscribe 1-click: token HMAC (pepper INTERNAL_KEY). Valido →
 * retention_opt_in = false + HTML 200 inline pt-BR, sem PII. Errado → 404
 * (não revela existência). Sem INTERNAL_KEY → 503 fail-closed. Idempotente.
 */
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { getDb } from "../db/connection.js";
import { users } from "../db/schema.js";
import { verifyEmailPrefToken } from "../domain/email-pref-token.js";
import type { AppEnv } from "../types.js";

const SITE = "https://agenva.app.br";

export function emailPrefRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.get("/p/email-pref/:userId", async (c) => {
		const pepper = process.env.INTERNAL_KEY;
		if (!pepper) {
			return c.html(
				"<p>Não foi possível processar agora. Tente novamente mais tarde.</p>",
				503,
			);
		}
		const userId = c.req.param("userId");
		const token = c.req.query("token") ?? "";
		if (!verifyEmailPrefToken(userId, token, pepper)) {
			return c.html("<p>Link inválido ou expirado.</p>", 404);
		}
		const [me] = await db
			.select({ id: users.id })
			.from(users)
			.where(eq(users.id, userId))
			.limit(1);
		// idem 404: não revela existência de conta
		if (!me) return c.html("<p>Link inválido ou expirado.</p>", 404);
		await db
			.update(users)
			.set({ retentionOptIn: false })
			.where(eq(users.id, userId));
		return c.html(
			`<h1>Pronto!</h1><p>Você não vai mais receber e-mails de novidades da AGENVA.</p><p><a href="${SITE}">Ir para o site</a></p>`,
			200,
		);
	});

	return routes;
}
