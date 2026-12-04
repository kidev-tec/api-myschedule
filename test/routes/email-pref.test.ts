/**
 * 0044 — GET /v1/p/email-pref/:userId?token= (RF-R6): unsubscribe 1-click.
 * Público (sem auth). Token HMAC de INTERNAL_KEY; errado → 404; sem chave → 503.
 */
import postgres from "postgres";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: vi.fn() }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { createApp } from "../../src/app.js";
import {
	emailPrefToken,
	verifyEmailPrefToken,
} from "../../src/domain/email-pref-token.js";

const DATABASE_URL = process.env.TEST_DATABASE_URL as string;
const sql = postgres(DATABASE_URL);
const app = createApp({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

vi.stubEnv("INTERNAL_KEY", "kret-123");
vi.stubEnv("RESEND_API_KEY", "");

const RUN = `emailpref-${Date.now()}`;
let seq = 0;

async function makeUser(optIn: boolean): Promise<string> {
	const slug = `${RUN}-${seq++}`;
	const [biz] =
		await sql`INSERT INTO businesses (name, slug, subscription_status)
		VALUES (${slug}, ${slug}, 'incomplete') RETURNING id`;
	const [u] =
		await sql`INSERT INTO users (business_id, firebase_uid, email, name, retention_opt_in)
		VALUES (${(biz as { id: string }).id}, ${`uid-${slug}`}, ${`${slug}@t.com`}, 'Pro Pref', ${optIn})
		RETURNING id`;
	return (u as { id: string }).id;
}

const url = (id: string, token: string) =>
	`/v1/p/email-pref/${id}?token=${token}`;

afterEach(() => {
	vi.unstubAllEnvs();
	vi.stubEnv("INTERNAL_KEY", "kret-123");
	vi.stubEnv("RESEND_API_KEY", "");
});

afterAll(async () => {
	await sql`DELETE FROM users WHERE business_id IN (SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`})`;
	await sql`DELETE FROM businesses WHERE slug LIKE ${`${RUN}%`}`;
	await sql.end();
});

describe("token HMAC (domain)", () => {
	it("gera e valida; rejeita errado e id userId diferente", () => {
		const t = emailPrefToken("u1", "pepper");
		expect(verifyEmailPrefToken("u1", t, "pepper")).toBe(true);
		expect(verifyEmailPrefToken("u2", t, "pepper")).toBe(false);
		expect(verifyEmailPrefToken("u1", "deadbeef", "pepper")).toBe(false);
	});

	it("sem INTERNAL_KEY o pepper default é vazio", () => {
		vi.stubEnv("INTERNAL_KEY", undefined);
		expect(emailPrefToken("u1")).toBe(emailPrefToken("u1", ""));
	});
});

describe("GET /v1/p/email-pref/:userId", () => {
	it("token válido → 200 HTML + opt_in=false persistido (idempotente)", async () => {
		const id = await makeUser(true);
		const token = emailPrefToken(id);
		const res = await app.request(url(id, token));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/html");
		const html = await res.text();
		expect(html).toContain("Você não vai mais receber e-mails de novidades");
		expect(html).not.toMatch(/@t\.com/); // sem PII
		const [row] =
			await sql`SELECT retention_opt_in FROM users WHERE id = ${id}`;
		expect((row as { retention_opt_in: boolean }).retention_opt_in).toBe(false);
		// re-click = mesmo estado
		expect((await app.request(url(id, token))).status).toBe(200);
	});

	it("token errado → 404", async () => {
		const id = await makeUser(true);
		const res = await app.request(url(id, "deadbeef"));
		expect(res.status).toBe(404);
		// sem query token → mesmo 404 (não revela nada)
		expect((await app.request(`/v1/p/email-pref/${id}`)).status).toBe(404);
	});

	it("user inexistente com token válido → 404 (não revela existência)", async () => {
		const ghost = "00000000-0000-4000-8000-000000000999";
		const res = await app.request(url(ghost, emailPrefToken(ghost)));
		expect(res.status).toBe(404);
	});

	it("sem INTERNAL_KEY → 503 fail-closed", async () => {
		vi.unstubAllEnvs();
		vi.stubEnv("RESEND_API_KEY", "");
		process.env.INTERNAL_KEY = "";
		const id = "00000000-0000-4000-8000-000000000998";
		const res = await app.request(url(id, emailPrefToken(id, "")));
		expect(res.status).toBe(503);
		delete process.env.INTERNAL_KEY;
	});
});
