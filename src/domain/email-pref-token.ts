/**
 * 0044 — Token HMAC de preferência de e-mail (unsubscribe 1-click, RF-R6).
 * O rodapé dos e-mails de reengajamento carrega
 * GET /v1/p/email-pref/:userId?token=<hmac>. Sem login: pepper = INTERNAL_KEY
 * (mesma chave do job interno; ausente → rota responde 503 fail-closed).
 * Não expira (o estado é booleano; re-click é idempotente).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const DOMAIN = "agenva-email-pref-v1";

export function emailPrefToken(
	userId: string,
	pepper: string = process.env.INTERNAL_KEY ?? "",
): string {
	return createHmac("sha256", pepper)
		.update(`${DOMAIN}:${userId}`)
		.digest("hex");
}

/** Validação em constant-time. */
export function verifyEmailPrefToken(
	userId: string,
	token: string,
	pepper?: string,
): boolean {
	const expected = emailPrefToken(userId, pepper);
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(token, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}
