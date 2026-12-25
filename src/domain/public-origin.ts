/**
 * Helper para obter a origem pública da API.
 *
 * - Em produção: PUBLIC_BASE_URL é obrigatória e deve ser https://.
 * - Em dev/test: usa a origem da requisição (localhost).
 *
 * NÃO confia em Host ou X-Forwarded-Proto: evita origens forjadas.
 */

import type { Context } from "hono";

/**
 * Retorna a origem base correta para URLs públicas da API (og:url, og:image,
 * links de confirmação etc.).
 */
export function publicOrigin(c: Context): string {
	const publicBaseUrl = process.env.PUBLIC_BASE_URL?.trim();

	// Em produção, PUBLIC_BASE_URL é obrigatória e deve ser https://
	if (process.env.NODE_ENV === "production") {
		if (!publicBaseUrl) {
			throw new Error("PUBLIC_BASE_URL não definida em produção — obrigatória");
		}
		const parsed = new URL(publicBaseUrl);
		if (parsed.protocol !== "https:") {
			throw new Error("PUBLIC_BASE_URL deve usar https:// em produção");
		}
		return publicBaseUrl;
	}

	// Em dev/test, usa a origem da requisição
	const reqUrl = new URL(c.req.url);
	return `${reqUrl.protocol}//${reqUrl.host}`;
}

export function isProduction(): boolean {
	return process.env.NODE_ENV === "production";
}
