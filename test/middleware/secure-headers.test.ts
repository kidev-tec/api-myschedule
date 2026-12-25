/**
 * Testes para o middleware secureHeaders (RF-S9, D2 do ADDENDUM).
 *
 * Verifica os 4 headers de segurança globais aplicados em app.use("*").
 */

import { describe, expect, it } from "vitest";

const { secureHeaders } = await import("hono/secure-headers");
const { Hono } = await import("hono");

describe("secureHeaders middleware", () => {
	it("aplica X-Content-Type-Options: nosniff em todas as rotas", async () => {
		const app = new Hono();
		app.use("*", secureHeaders());
		app.get("/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/ping");
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	it("aplica X-Frame-Options: DENY", async () => {
		const app = new Hono();
		app.use("*", secureHeaders({ xFrameOptions: "DENY" }));
		app.get("/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/ping");
		expect(res.headers.get("X-Frame-Options")).toBe("DENY");
	});

	it("aplica Referrer-Policy", async () => {
		const app = new Hono();
		app.use(
			"*",
			secureHeaders({
				referrerPolicy: "strict-origin-when-cross-origin",
			}),
		);
		app.get("/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/ping");
		expect(res.headers.get("Referrer-Policy")).toBe(
			"strict-origin-when-cross-origin",
		);
	});

	it("aplica Strict-Transport-Security com HSTS", async () => {
		const app = new Hono();
		app.use(
			"*",
			secureHeaders({
				strictTransportSecurity: "max-age=15552000; includeSubDomains",
			}),
		);
		app.get("/ping", (c) => c.json({ ok: true }));

		const res = await app.request("/ping");
		expect(res.headers.get("Strict-Transport-Security")).toBe(
			"max-age=15552000; includeSubDomains",
		);
	});
});
