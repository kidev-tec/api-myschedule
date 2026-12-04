/**
 * O site cria a conta e faz a assinatura: o navegador precisa poder chamar
 * /auth/sync, /me e /billing/* (o app das lojas não vende o plano).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { createApp } from "../../src/app.js";

const app = createApp({
	databaseUrl: process.env.TEST_DATABASE_URL as string,
	firebaseProjectId: "test-project",
});

describe("CORS do site", () => {
	it.each(["/v1/auth/sync", "/v1/me", "/v1/billing/checkout"])(
		"%s aceita o site oficial e recusa outro",
		async (path) => {
			const ask = (origin: string) =>
				app.request(path, {
					method: "OPTIONS",
					headers: {
						Origin: origin,
						"Access-Control-Request-Method": "POST",
					},
				});
			const ok = await ask("https://agenva.app.br");
			expect(ok.headers.get("access-control-allow-origin")).toBe(
				"https://agenva.app.br",
			);
			const other = await ask("https://outro.site");
			expect(other.headers.get("access-control-allow-origin")).toBeNull();
		},
	);
});
