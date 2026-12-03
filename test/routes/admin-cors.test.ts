/**
 * CORS do painel admin: o site (agenva.app.br) chama /v1/admin/* do navegador.
 * O preflight (OPTIONS) chega SEM token e precisa passar; a autorização real
 * (Firebase + platform_admin) continua valendo na chamada de verdade.
 */
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";

const SITE = "https://agenva.app.br";

function makeApp(corsOrigins?: string) {
	return createApp({
		databaseUrl: "postgres://x:x@localhost:5433/x",
		firebaseProjectId: "demo",
		...(corsOrigins === undefined ? {} : { corsOrigins }),
	});
}

function preflight(
	app: ReturnType<typeof makeApp>,
	origin: string,
	path = "/v1/admin/tenants",
	method = "PATCH",
) {
	return app.request(path, {
		method: "OPTIONS",
		headers: {
			Origin: origin,
			"Access-Control-Request-Method": method,
			"Access-Control-Request-Headers": "authorization,content-type",
		},
	});
}

const allowed = (r: Response) => r.headers.get("access-control-allow-origin");

describe("CORS do painel admin", () => {
	it("preflight do site passa sem token e libera o que o painel usa", async () => {
		const r = await preflight(makeApp(), SITE);
		expect(r.status).toBe(204);
		expect(allowed(r)).toBe(SITE);
		expect(r.headers.get("access-control-allow-methods")).toContain("PATCH");
		const headers = r.headers.get("access-control-allow-headers") ?? "";
		expect(headers.toLowerCase()).toContain("authorization");
		expect(headers.toLowerCase()).toContain("content-type");
	});

	it("preflight libera POST: o painel responde chamados (/admin/tickets/:id/messages)", async () => {
		const r = await preflight(
			makeApp(),
			SITE,
			"/v1/admin/tickets/00000000-0000-0000-0000-000000000000/messages",
			"POST",
		);
		expect(r.status).toBe(204);
		expect(allowed(r)).toBe(SITE);
		expect(r.headers.get("access-control-allow-methods")).toContain("POST");
	});

	it("outro site não é liberado", async () => {
		const r = await preflight(makeApp(), "https://malicioso.example");
		expect(allowed(r)).toBeNull();
	});

	it("sem token a chamada real segue 401, mas o navegador consegue ler o erro", async () => {
		const r = await makeApp().request("/v1/admin/tenants", {
			headers: { Origin: SITE },
		});
		expect(r.status).toBe(401);
		expect(allowed(r)).toBe(SITE);
	});

	it("CORS_ORIGINS troca a lista (separada por vírgula)", async () => {
		const app = makeApp("http://localhost:3000, https://stg.example");
		expect(allowed(await preflight(app, "http://localhost:3000"))).toBe(
			"http://localhost:3000",
		);
		expect(allowed(await preflight(app, "https://stg.example"))).toBe(
			"https://stg.example",
		);
		expect(allowed(await preflight(app, SITE))).toBeNull();
	});

	it("'*' e vazio nunca abrem o painel para qualquer site", async () => {
		for (const v of ["*", "", " , "]) {
			const app = makeApp(v);
			expect(allowed(await preflight(app, "https://x.example"))).toBeNull();
			expect(allowed(await preflight(app, SITE))).toBe(SITE);
		}
	});

	it("fora do admin nada muda: preflight segue exigindo login", async () => {
		const r = await preflight(makeApp(), SITE, "/v1/clients");
		expect(r.status).toBe(401);
		expect(allowed(r)).toBeNull();
	});
});
