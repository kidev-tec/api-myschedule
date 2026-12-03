/**
 * Conta do Firebase sem espelho no Postgres: GET /me cria na hora.
 * O app 2.1.1 pulava o /auth/sync no cadastro e a conta ficava presa em
 * "usuário não sincronizado".
 */
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
const getUserMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock, getUser: getUserMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { createApp } from "../../src/app.js";
import { getDb } from "../../src/db/connection.js";
import { provisionUser } from "../../src/services/provision-user.js";

const DATABASE_URL = process.env.TEST_DATABASE_URL as string;
const sql = postgres(DATABASE_URL);
const app = createApp({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

let seq = 0;
function login(name?: string) {
	const uid = `prov-uid-${Date.now()}-${seq++}`;
	verifyMock.mockImplementation(async (t: string) => ({
		uid: t,
		email: `${t}@t.com`,
		name,
	}));
	return { uid, headers: { Authorization: `Bearer ${uid}` } };
}
const rows = (uid: string) => sql<{ name: string; biz: string }[]>`
	SELECT u.name, b.name AS biz FROM users u
	JOIN businesses b ON b.id = u.business_id WHERE u.firebase_uid = ${uid}`;

afterAll(async () => {
	const ids =
		await sql`DELETE FROM users WHERE firebase_uid LIKE 'prov-uid-%' RETURNING business_id`;
	await sql`DELETE FROM businesses WHERE id IN ${sql(ids.map((r) => r.business_id as string))}`;
	await sql.end();
});

describe("GET /me cria a conta que falta", () => {
	it("cria com 7 dias de degustação e libera as finanças", async () => {
		const { uid, headers } = login("Ana Prov");
		const before = await app.request("/v1/finance/cash/current", { headers });
		expect(before.status).toBe(403);

		const res = await app.request("/v1/me", { headers });
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			subscription_status: "pilot",
			trial_ends_at: expect.any(String),
			onboarding_complete: false,
		});
		expect(await rows(uid)).toHaveLength(1);

		const fin = await app.request("/v1/finance/cash/current", { headers });
		expect(fin.status).toBe(200);
	});

	it("chamadas simultâneas (/me e /auth/sync) criam uma conta só", async () => {
		const { uid, headers } = login("Bia Prov");
		const res = await Promise.all([
			app.request("/v1/me", { headers }),
			app.request("/v1/auth/sync", { method: "POST", headers }),
			app.request("/v1/me", { headers }),
			app.request("/v1/auth/sync", { method: "POST", headers }),
		]);
		for (const r of res) expect(r.ok).toBe(true);
		expect(await rows(uid)).toHaveLength(1);
	});

	it("quem perde a corrida recebe a conta já criada", async () => {
		const { uid } = login();
		const db = getDb(DATABASE_URL);
		const auth = { uid, email: undefined, name: "Eva Prov" };
		const first = await provisionUser(db, auth);
		const second = await provisionUser(
			db,
			{ ...auth, email: "eva@t.com" },
			{ name: "Eva Nova" },
		);
		const third = await provisionUser(db, auth);
		expect(second.user.id).toBe(first.user.id);
		expect(second.business.id).toBe(first.business.id);
		expect(first.user.email).toBe("");
		expect(second.user).toMatchObject({ name: "Eva Nova", email: "eva@t.com" });
		// sem nome/e-mail novos, mantém os salvos
		expect(third.user).toMatchObject({ name: "Eva Nova", email: "eva@t.com" });
	});

	it("homônimos simultâneos: os dois entram", async () => {
		const name = `Homônimo ${Date.now()}`;
		const a = login(name);
		const b = login(name);
		const [ra, rb] = await Promise.all([
			app.request("/v1/me", { headers: a.headers }),
			app.request("/v1/me", { headers: b.headers }),
		]);
		expect([ra.status, rb.status]).toEqual([200, 200]);
	});

	it("token sem nome: usa o nome do Firebase", async () => {
		getUserMock.mockResolvedValueOnce({ displayName: " Carla Firebase " });
		const { uid, headers } = login();
		await app.request("/v1/me", { headers });
		expect((await rows(uid))[0]?.name).toBe("Carla Firebase");
	});

	it.each([
		["Firebase sem nome", () => getUserMock.mockResolvedValueOnce({})],
		[
			"Firebase fora do ar",
			() => getUserMock.mockRejectedValueOnce(new Error("fora")),
		],
	])("%s: cria mesmo assim", async (_, arrange) => {
		arrange();
		const { uid, headers } = login();
		expect((await app.request("/v1/me", { headers })).status).toBe(200);
		expect((await rows(uid))[0]?.name).toBe("Profissional");
	});

	it("sync com token sem nome não apaga o nome salvo", async () => {
		const { uid, headers } = login("Duda Prov");
		await app.request("/v1/me", { headers });
		verifyMock.mockResolvedValueOnce({ uid, email: undefined });
		const r = await app.request("/v1/auth/sync", { method: "POST", headers });
		expect(r.status).toBe(200);
		expect((await rows(uid))[0]?.name).toBe("Duda Prov");
	});

	it("token inválido não cria nada", async () => {
		const { uid, headers } = login();
		verifyMock.mockRejectedValue(new Error("invalid"));
		expect((await app.request("/v1/me", { headers })).status).toBe(401);
		expect(await rows(uid)).toHaveLength(0);
	});
});
