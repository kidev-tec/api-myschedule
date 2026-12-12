/**
 * RF-S7 (SPEC-seguranca-lgpd v1.0.0, ADR-3) — GCAL fail-closed.
 *
 * NODE_ENV=production SEM GCAL_ENC_KEY → /v1/gcal/connect + /v1/gcal/callback
 * respondem 503 (o refresh token nunca é gravado em plaintext). Com a chave,
 * o fluxo normal segue (200 no auth-url).
 *
 * A flag é avaliada na factory (boot log 1× por processo) — o app é criado
 * DEPOIS de mexer no env, e o env é restaurado ao final.
 */
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:postgres@localhost:5433/minha_agenda_dev";
const sql = postgres(DATABASE_URL);

function authed(uid: string) {
	verifyMock.mockImplementation(async (t: string) => {
		if (t !== uid) throw new Error("invalid token");
		return { uid, email: `${uid}@t.com`, name: "Pro Gcal" };
	});
	return { Authorization: `Bearer ${uid}` };
}

const UUID = "00000000-0000-4000-8000-000000000000";

afterAll(async () => {
	await sql.end();
});

describe("RF-S7: GCAL fail-closed em produção sem GCAL_ENC_KEY", () => {
	it("production sem key: /gcal/auth-url e /gcal/callback → 503", async () => {
		const prevNodeEnv = process.env.NODE_ENV;
		const prevKey = process.env.GCAL_ENC_KEY;
		process.env.NODE_ENV = "production";
		delete process.env.GCAL_ENC_KEY;

		const app = createAppActive({
			databaseUrl: DATABASE_URL,
			firebaseProjectId: "test-project",
		});

		try {
			const uid = `gcal-fc-${Date.now()}`;
			const auth = await app.request("/v1/gcal/auth-url", {
				headers: authed(uid),
			});
			expect(auth.status).toBe(503);
			expect(((await auth.json()) as { error: string }).error).toContain(
				"Google Calendar",
			);

			// callback é público (Google chama) — também 503, sem auth
			const cb = await app.request(`/v1/gcal/callback?code=x&state=${uid}`);
			expect(cb.status).toBe(503);
		} finally {
			if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = prevNodeEnv;
			if (prevKey !== undefined) process.env.GCAL_ENC_KEY = prevKey;
		}
	});

	it("com key (ou dev): fluxo normal segue — auth-url 200", async () => {
		const prevNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "production";
		process.env.GCAL_ENC_KEY = "fake-enc-key-valor-de-teste-nao-e-segredo";

		const app = createAppActive({
			databaseUrl: DATABASE_URL,
			firebaseProjectId: "test-project",
		});

		try {
			const uid = `gcal-ok-${Date.now()}`;
			// SEC-01: auth-url agora resolve o usuário (dono do state) — sinc primeiro
			await app.request("/v1/auth/sync", {
				method: "POST",
				headers: { "content-type": "application/json", ...authed(uid) },
				body: JSON.stringify({ name: `Pro GCal OK FC ${Date.now()}` }),
			});
			const res = await app.request("/v1/gcal/auth-url", {
				headers: authed(uid),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { url: string };
			expect(body.url).toContain("accounts.google.com");
		} finally {
			if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
			else process.env.NODE_ENV = prevNodeEnv;
			delete process.env.GCAL_ENC_KEY;
		}
	});

	it("404: callback sem code/state (fluxo normal, sem fail-closed)", async () => {
		const res = await appRequest("/v1/gcal/callback");
		expect([400, 404]).toContain(res.status);
	});
});

// app criado em env de teste (não-production) — usado pelo caso do fluxo normal
async function appRequest(path: string): Promise<Response> {
	const app = createAppActive({
		databaseUrl: DATABASE_URL,
		firebaseProjectId: "test-project",
	});
	return app.request(path);
}
