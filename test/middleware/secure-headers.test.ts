/**
 * RF-S9 (ADDENDUM D2, AC-H4): os 4 headers de segurança vêm do createApp real,
 * em /health (rota registrada antes do app.use) e em /p/:slug, uma vez cada.
 */

import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:***@localhost:5433/minha_agenda_dev";

const app = createApp({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

const EXPECTED: Record<string, string> = {
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "strict-origin-when-cross-origin",
	"strict-transport-security": "max-age=15552000",
};

function expectHeaders(res: Response) {
	for (const [name, value] of Object.entries(EXPECTED)) {
		// get() junta duplicatas com ", " — igualdade exata prova "uma vez só"
		expect(res.headers.get(name), name).toBe(value);
	}
	expect(res.headers.get("strict-transport-security")).not.toMatch(/;/);
}

describe("secureHeaders (createApp real)", () => {
	afterAll(async () => {
		await postgres(DATABASE_URL).end();
	});

	it("GET /health tem os 4 headers", async () => {
		const res = await app.request("/health");
		expect(res.status).toBe(200);
		expectHeaders(res);
	});

	it("GET /p/:slug tem os 4 headers", async () => {
		const res = await app.request("/p/slug-que-nao-existe");
		expect(res.status).toBe(200);
		expectHeaders(res);
	});
});
