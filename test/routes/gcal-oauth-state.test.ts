/**
 * SEC-01 (SPEC-gcal-oauth-state v1.0.0) — state OAuth de uso único.
 *
 * Cobertura negativa obrigatória:
 * - state aleatório opaco (≠ uid; 2 chamadas → distintos) + persistência com TTL
 * - callback com state forjado (uid literal) → 400, nada gravado
 * - callback com state válido → 200, token no business do DONO do state
 * - replay do mesmo state → 400, mesmo com code novo
 * - state expirado → 400
 * - state de outro usuário não atende por uid (ownership vem da linha, não do query)
 */
import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));
const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal("fetch", fetchMock);

import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";
const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

function authed(uid: string) {
	return { Authorization: `Bearer ${uid}` };
}

const acceptedUids = new Map<string, string>();
verifyMock.mockImplementation(async (token: string) => {
	const name = acceptedUids.get(token);
	if (!name) throw new Error("invalid");
	return { uid: token, email: `${token}@t.com`, name };
});

async function setupUser(name: string) {
	const uid = `gcal-sec01-${name}-${Date.now()}-${randomUUID().slice(0, 8)}`;
	acceptedUids.set(uid, name);
	await app.request("/v1/auth/sync", {
		method: "POST",
		headers: { "content-type": "application/json", ...authed(uid) },
		body: JSON.stringify({ name }),
	});
	return { uid, h: authed(uid) };
}

/** auth-url → { state } real (persistido, vinculado ao usuário) */
async function mintState(h: Record<string, string>): Promise<string> {
	process.env.GCAL_CLIENT_ID = "gcal-client-teste";
	const res = await app.request("/v1/gcal/auth-url", { headers: h });
	expect(res.status).toBe(200);
	const { url } = (await res.json()) as { url: string };
	return new URL(url).searchParams.get("state") ?? "";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

afterAll(async () => {
	await sql`DELETE FROM gcal_oauth_states WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gcal-sec01-%')`;
	await sql`DELETE FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gcal-sec01-%')`;
	await sql`DELETE FROM users WHERE email LIKE 'gcal-sec01-%'`;
	await sql`DELETE FROM businesses WHERE name LIKE 'Pro SEC01%'`;
	await sql.end();
});

describe("SEC-01: state OAuth uso único + TTL + vinculado ao usuário", () => {
	it("auth-url: state aleatório opaco, distinto por chamada, persistido com TTL ≤ 10 min", async () => {
		const { uid, h } = await setupUser("Pro SEC01 Rand");
		const s1 = await mintState(h);
		const s2 = await mintState(h);
		expect(s1).not.toBe(uid); // opaco: não vaza o uid
		expect(s1).not.toBe(s2); // aleatório por chamada
		expect(s1.length).toBeGreaterThanOrEqual(32); // 32 bytes base64url

		const row = (
			await sql`SELECT user_id, expires_at FROM gcal_oauth_states WHERE state_hash = ${sha256(s1)}`
		)[0];
		const me = (await sql`SELECT id FROM users WHERE firebase_uid = ${uid}`)[0];
		expect(row?.user_id).toBe(me?.id); // vinculado ao usuário
		if (!row) throw new Error("state não persistiu");
		const ttlMs = new Date(row.expires_at).getTime() - Date.now();
		expect(ttlMs).toBeGreaterThan(0);
		expect(ttlMs).toBeLessThanOrEqual(10 * 60 * 1000); // TTL ≤ 10 min
	});

	it("callback com state forjado (uid literal) → 400 e nada gravado", async () => {
		const { uid } = await setupUser("Pro SEC01 Forjado");
		fetchMock.mockResolvedValueOnce(
			Response.json({ refresh_token: "RT-FORJADO" }),
		);
		const res = await app.request(
			`/v1/gcal/callback?code=code-atacante&state=${uid}`,
		);
		expect(res.status).toBe(400);
		const rows =
			await sql`SELECT gcal_refresh_token FROM businesses WHERE name = 'Pro SEC01 Forjado'`;
		expect(rows[0]?.gcal_refresh_token).toBeNull(); // nada gravado
	});

	it("callback com state válido → 200 e token no business do DONO do state", async () => {
		const { h } = await setupUser("Pro SEC01 Dono");
		const { uid: outroUid } = await setupUser("Pro SEC01 Outro");
		const state = await mintState(h);
		fetchMock.mockResolvedValueOnce(
			Response.json({ refresh_token: "RT-DONO" }),
		);
		// state do dono; uid do outro no query NÃO muda o destino
		const res = await app.request(
			`/v1/gcal/callback?code=bom&state=${encodeURIComponent(state)}&uid_fantasma=${outroUid}`,
		);
		expect(res.status).toBe(200);
		const dono =
			await sql`SELECT gcal_refresh_token FROM businesses WHERE name = 'Pro SEC01 Dono'`;
		const outro =
			await sql`SELECT gcal_refresh_token FROM businesses WHERE name = 'Pro SEC01 Outro'`;
		expect(dono[0]?.gcal_refresh_token).toBeTruthy(); // criptografado, não literal
		expect(dono[0]?.gcal_refresh_token).not.toBe("RT-DONO"); // cifrado em repouso
		expect(outro[0]?.gcal_refresh_token).toBeNull(); // dono ≠ outro
	});

	it("replay do mesmo state → 400, mesmo com code novo", async () => {
		const { h } = await setupUser("Pro SEC01 Replay");
		const state = await mintState(h);
		fetchMock.mockResolvedValueOnce(
			Response.json({ refresh_token: "RT-PRIMEIRA" }),
		);
		const first = await app.request(
			`/v1/gcal/callback?code=code-1&state=${encodeURIComponent(state)}`,
		);
		expect(first.status).toBe(200);
		fetchMock.mockResolvedValueOnce(
			Response.json({ refresh_token: "RT-SEGUNDA" }),
		);
		const second = await app.request(
			`/v1/gcal/callback?code=code-2&state=${encodeURIComponent(state)}`,
		);
		expect(second.status).toBe(400); // uso único
		const rows =
			await sql`SELECT gcal_refresh_token, gcal_connected_at FROM businesses WHERE name = 'Pro SEC01 Replay'`;
		expect(rows[0]?.gcal_refresh_token).not.toBe("RT-SEGUNDA");
	});

	it("state expirado → 400", async () => {
		const { h } = await setupUser("Pro SEC01 Expira");
		const state = await mintState(h);
		await sql`UPDATE gcal_oauth_states SET expires_at = now() - interval '1 minute' WHERE state_hash = ${sha256(state)}`;
		fetchMock.mockResolvedValueOnce(
			Response.json({ refresh_token: "RT-EXPIRADO" }),
		);
		const res = await app.request(
			`/v1/gcal/callback?code=bom&state=${encodeURIComponent(state)}`,
		);
		expect(res.status).toBe(400);
		const rows =
			await sql`SELECT gcal_refresh_token FROM businesses WHERE name = 'Pro SEC01 Expira'`;
		expect(rows[0]?.gcal_refresh_token).toBeNull();
	});

	// F1 (review #113): linha 75 de gcal.ts — token válido, usuário inexistente
	it("auth-url com token válido mas usuário inexistente → 404", async () => {
		const fantasma = `gcal-sec01-fantasma-${randomUUID().slice(0, 8)}`;
		acceptedUids.set(fantasma, "Fantasma");
		const res = await app.request("/v1/gcal/auth-url", {
			headers: authed(fantasma),
		});
		expect(res.status).toBe(404);
	});

	// F1 (review #113): linha 140 de gcal.ts — dono do state deletado
	it("callback com state válido cujo dono foi deletado → 404, nada gravado", async () => {
		const { uid, h } = await setupUser("Pro SEC01 Dono Morto");
		const state = await mintState(h);
		// simula a corrida real: dono é deletado ENTRE o claim e o lookup
		// (trigger dispara no UPDATE do claim; FK cascade remove o state
		// depois do RETURNING — ownerId já capturado)
		await sql`CREATE OR REPLACE FUNCTION sec01_kill_owner() RETURNS trigger AS $fn$ BEGIN DELETE FROM users WHERE id = NEW.user_id; RETURN NEW; END $fn$ LANGUAGE plpgsql`;
		await sql`DROP TRIGGER IF EXISTS sec01_kill ON gcal_oauth_states`;
		await sql`CREATE TRIGGER sec01_kill AFTER UPDATE ON gcal_oauth_states FOR EACH ROW WHEN (NEW.used_at IS NOT NULL AND OLD.used_at IS NULL) EXECUTE FUNCTION sec01_kill_owner()`;
		fetchMock.mockResolvedValueOnce(
			Response.json({ refresh_token: "RT-FANTASMA" }),
		);
		const res = await app.request(
			`/v1/gcal/callback?code=orfao&state=${encodeURIComponent(state)}`,
		);
		expect(res.status).toBe(404); // rota NUNCA grava: dono sumiu antes da troca
		await sql`DROP TRIGGER sec01_kill ON gcal_oauth_states`;
		await sql`DROP FUNCTION sec01_kill_owner()`;
	});

	// F3 (review #113): corrida real — N callbacks simultâneos, 1 vencedor
	it("concorrência: 5 callbacks simultâneos com o mesmo state → exatamente 1×200", async () => {
		const { h } = await setupUser("Pro SEC01 Corrida");
		const state = await mintState(h);
		fetchMock.mockReset();
		fetchMock.mockImplementation(async () =>
			Response.json({ refresh_token: "RT-CORRIDA" }),
		);
		const resps = await Promise.all(
			[1, 2, 3, 4, 5].map((i) =>
				app.request(
					`/v1/gcal/callback?code=corr-${i}&state=${encodeURIComponent(state)}`,
				),
			),
		);
		const ok = resps.filter((r) => r.status === 200);
		expect(ok.length).toBe(1);
		const rows =
			await sql`SELECT gcal_refresh_token FROM businesses WHERE name = 'Pro SEC01 Corrida'`;
		expect(rows[0]?.gcal_refresh_token).toBe("RT-CORRIDA");
	});
});
