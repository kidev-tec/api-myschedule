/**
 * CORS do painel admin (site agenva.app.br → /v1/admin/*).
 *
 * Vem ANTES da auth: o preflight do navegador chega sem token. Só decide quais
 * sites podem ler a resposta; login e platform_admin seguem obrigatórios.
 * CORS_ORIGINS (separada por vírgula) troca a lista; "*" e vazio caem no site
 * oficial — o painel nunca fica aberto a qualquer site.
 */

import { cors } from "hono/cors";

const DEFAULT_ORIGINS = ["https://agenva.app.br"];

export function adminCors(corsOrigins = "") {
	const list = corsOrigins
		.split(",")
		.map((o) => o.trim())
		.filter((o) => o !== "" && o !== "*");
	return cors({
		origin: list.length > 0 ? list : DEFAULT_ORIGINS,
		allowMethods: ["GET", "POST", "PATCH"],
		allowHeaders: ["Authorization", "Content-Type"],
		maxAge: 600,
	});
}
