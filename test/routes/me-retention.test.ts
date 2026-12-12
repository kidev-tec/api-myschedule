/**
 * 0044 — PATCH/GET /me retention_opt_in (RF-R4/AC7) e
 * GET /v1/billing/subscription subscription_url (RF-R5/AC8).
 */
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
	"postgres://postgres:***@localhost:5433/minha_agenda_dev";

const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

let seq = 0;
const uid = () => `test-uid-ret-${Date.now()}-${seq++}`;
function authed(u: string) {
	verifyMock.mockImplementation(async (t: string) => {
		if (t !== u) throw new Error("invalid");
		return { uid: u, email: `${u}@t.com`, name: "Pro RetMe" };
	});
	return { Authorization: `Bearer ${u}` };
}

async function syncUser(h: Record<string, string>) {
	return app.request("/v1/auth/sync", {
		method: "POST",
		headers: { "content-type": "application/json", ...h },
		body: JSON.stringify({ name: `Pro RetMe ${Date.now()}-${seq}` }),
	});
}

function req(
	h: Record<string, string>,
	method: string,
	path: string,
	body?: unknown,
) {
	return app.request(path, {
		method,
		headers: { "content-type": "application/json", ...h },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

beforeAll(async () => {
	await sql`SELECT 1`;
});

afterAll(async () => {
	await sql`DELETE FROM users WHERE email LIKE 'test-uid-ret-%'`;
	await sql`DELETE FROM businesses WHERE name LIKE 'Pro RetMe%'`;
	await sql.end();
});

describe("PATCH/GET /me retention_opt_in (AC7)", () => {
	it("default false no GET; PATCH true persiste e reflete; PATCH 'sim' → 400", async () => {
		const h = authed(uid());
		expect((await syncUser(h)).status).toBe(201);
		const me = (await (await req(h, "GET", "/v1/me")).json()) as {
			retention_opt_in: boolean;
		};
		expect(me.retention_opt_in).toBe(false);
		const ok = await req(h, "PATCH", "/v1/me", { retention_opt_in: true });
		expect(ok.status).toBe(200);
		const me2 = (await (await req(h, "GET", "/v1/me")).json()) as {
			retention_opt_in: boolean;
		};
		expect(me2.retention_opt_in).toBe(true);
		const bad = await req(h, "PATCH", "/v1/me", { retention_opt_in: "sim" });
		expect(bad.status).toBe(400);
	});
});

describe("GET /v1/billing/subscription (AC8)", () => {
	it("traz subscription_url do site", async () => {
		const h = authed(uid());
		expect((await syncUser(h)).status).toBe(201);
		const sub = (await (
			await req(h, "GET", "/v1/billing/subscription")
		).json()) as {
			subscription_url: string;
		};
		expect(sub.subscription_url).toBe("https://agenva.app.br/assinatura");
	});
});
