/**
 * DATA-01 (t_f1abc936) — concorrência e paridade de validação no POST público.
 *
 * SPEC: 01-Public/01-Projects/agenva-launch/SPEC-booking-concorrencia.md
 * Cobertura:
 * - corrida: 2 POSTs simultâneos no mesmo slot → 201 + 409, NUNCA 500
 *   (exclusion constraint 23P01 sem catch = bug auditado REPORT-f00-api R3)
 * - paridade GET↔POST: working hours e time-offs aplicados no POST
 * - regressão: pro sem working hours continua aceitando (contrato legado)
 */

import postgres from "postgres";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());

vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import {
	pgErrorCode,
	resetRateLimit,
} from "../../src/routes/public-booking.js";
import { spAt, spWeekday, spYmd } from "../setup/sp-time.js";
import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:postgres@localhost:5433/minha_agenda_dev";

const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

function authed(uid: string) {
	return { Authorization: `Bearer ${uid}` };
}

async function syncUser(uid: string, name: string) {
	verifyMock.mockImplementation(async (token: string) => {
		if (token !== uid) throw new Error("invalid");
		return { uid, email: `${uid}@t.com`, name };
	});
	const res = await app.request("/v1/auth/sync", {
		method: "POST",
		headers: { "content-type": "application/json", ...authed(uid) },
		body: JSON.stringify({ name }),
	});
	// 201 na criação, 200 em re-sync — ambos deixam business pronto
	expect([200, 201]).toContain(res.status);
	const synced = (await res.json()) as { business?: { slug?: string } };
	return synced.business?.slug as string;
}

function bookBody(svcId: string, start: Date, phone: string) {
	return JSON.stringify({
		name: `Cliente ${phone.slice(-4)}`,
		phone,
		service_id: svcId,
		starts_at: start.toISOString(),
	});
}

async function cleanupMine() {
	await sql`DELETE FROM appointments WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'pub-race-%') OR business_id IN (SELECT id FROM businesses WHERE name = 'Pro Race')`;
	await sql`DELETE FROM clients WHERE business_id IN (SELECT id FROM businesses WHERE name = 'Pro Race')`;
	await sql`DELETE FROM services WHERE business_id IN (SELECT id FROM businesses WHERE name = 'Pro Race')`;
	await sql`DELETE FROM time_offs WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'pub-race-%')`;
	await sql`DELETE FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'pub-race-%')`;
	await sql`DELETE FROM users WHERE email LIKE 'pub-race-%'`;
	await sql`DELETE FROM businesses WHERE name = 'Pro Race'`;
}

afterEach(() => {
	resetRateLimit();
});

afterAll(async () => {
	await cleanupMine();
	await sql.end();
});

describe("DATA-01: POST /p/:slug/book — concorrência + paridade de validação", () => {
	it("corrida: 2 POSTs simultâneos no mesmo slot → exatamente 201 + 409 (nunca 500)", async () => {
		const uid = `pub-race-a-${Date.now()}`;
		const slug = await syncUser(uid, "Pro Race");
		const h = authed(uid);
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Corrida",
				duration_min: 30,
				price_cents: 5000,
			}),
		});
		const svc = (await svcRes.json()) as { id: string };

		// DATA-01: slot em wall-clock SP (ver test/setup/sp-time.ts) — CI roda em UTC
		const ymd = spYmd(new Date(Date.now() + 86_400_000));
		await app.request("/v1/working-hours", {
			method: "PUT",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				slots: [
					{
						weekday: spWeekday(ymd),
						start_minute: 8 * 60,
						end_minute: 18 * 60,
					},
				],
			}),
		});

		const slot = spAt(ymd, 9);

		// Janela de corrida determinística: trigger de TESTE atrasa o INSERT
		// 300ms (BEFORE trigger roda ANTES do check do EXCLUDE gist). Assim os
		// dois SELECTs de overlap enxergam o slot livre e a arbitration final
		// é do constraint — exatamente o cenário auditado (R3, 23P01).
		await sql`CREATE OR REPLACE FUNCTION race_slow_insert() RETURNS trigger AS $$
				BEGIN
					PERFORM pg_sleep(0.3);
					RETURN NEW;
				END;
				$$ LANGUAGE plpgsql`;
		await sql`DROP TRIGGER IF EXISTS race_slow_trg ON appointments`;
		await sql`CREATE TRIGGER race_slow_trg BEFORE INSERT ON appointments
				FOR EACH ROW WHEN (NEW.source = 'public_link')
				EXECUTE FUNCTION race_slow_insert()`;

		const [r1, r2] = await Promise.all([
			app.request(`/p/${slug}/book`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: bookBody(svc.id, slot, "14996000001"),
			}),
			app.request(`/p/${slug}/book`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: bookBody(svc.id, slot, "14996000002"),
			}),
		]);
		const statuses = [r1.status, r2.status].sort();
		expect(statuses).toEqual([201, 409]);

		// remove o trigger de teste imediatamente — não vaza p/ outros testes
		await sql`DROP TRIGGER IF EXISTS race_slow_trg ON appointments`;
		await sql`DROP FUNCTION IF EXISTS race_slow_insert()`;

		// um único agendamento no slot — integridade do banco
		const rows = (await sql`
				select count(*)::int as n from appointments
				where business_id = (select id from businesses where slug = ${slug})
				and starts_at = ${slot}`) as unknown as { n: number }[];
		expect(rows[0]!.n).toBe(1);

		// o perdedor recebe mensagem humana, não 500 cru
		const loser = r1.status === 409 ? r1 : r2;
		const body = (await loser.json()) as { error?: string };
		expect(typeof body.error).toBe("string");
		expect(body.error?.length ?? 0).toBeGreaterThan(0);
	}, 30_000);

	it("paridade: POST fora da jornada (WH 8-18, book 6h) → 400", async () => {
		const uid = `pub-race-b-${Date.now()}`;
		const slug = await syncUser(uid, "Pro Race");
		const h = authed(uid);
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Fora Jornada",
				duration_min: 30,
				price_cents: 5000,
			}),
		});
		const svc = (await svcRes.json()) as { id: string };

		// DATA-01: slot em wall-clock SP (ver test/setup/sp-time.ts) — CI roda em UTC
		const ymd = spYmd(new Date(Date.now() + 86_400_000));
		await app.request("/v1/working-hours", {
			method: "PUT",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				slots: [
					{
						weekday: spWeekday(ymd),
						start_minute: 8 * 60,
						end_minute: 18 * 60,
					},
				],
			}),
		});

		const early = spAt(ymd, 6);
		const res = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: bookBody(svc.id, early, "14996000003"),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error?: string };
		expect(body.error).toContain("jornada");
	});

	it("paridade: POST sobre time-off → 409", async () => {
		const uid = `pub-race-c-${Date.now()}`;
		const slug = await syncUser(uid, "Pro Race");
		const h = authed(uid);
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Bloqueio",
				duration_min: 30,
				price_cents: 5000,
			}),
		});
		const svc = (await svcRes.json()) as { id: string };

		// DATA-01: slot em wall-clock SP (ver test/setup/sp-time.ts) — CI roda em UTC
		const ymd = spYmd(new Date(Date.now() + 86_400_000));
		await app.request("/v1/working-hours", {
			method: "PUT",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				slots: [
					{
						weekday: spWeekday(ymd),
						start_minute: 8 * 60,
						end_minute: 18 * 60,
					},
				],
			}),
		});

		// bloqueio 9h-11h de amanhã (F3): dentro da jornada, mas indisponível
		const blockStart = spAt(ymd, 9);
		const blockEnd = spAt(ymd, 11);
		await sql`
			insert into time_offs (user_id, business_id, starts_at, ends_at, reason)
			select u.id, u.business_id, ${blockStart}, ${blockEnd}, 'teste'
			from users u where u.firebase_uid = ${uid}`;

		const inBlock = spAt(ymd, 9, 30);
		const res = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: bookBody(svc.id, inBlock, "14996000004"),
		});
		expect(res.status).toBe(409);
		const body = (await res.json()) as { error?: string };
		expect(body.error).toContain("bloqueado");
	});

	it("regressão: pro SEM working hours → book 201 (contrato legado)", async () => {
		const uid = `pub-race-d-${Date.now()}`;
		const slug = await syncUser(uid, "Pro Race");
		const h = authed(uid);
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Sem WH",
				duration_min: 30,
				price_cents: 5000,
			}),
		});
		const svc = (await svcRes.json()) as { id: string };

		const slot = new Date(Date.now() + 172_800_000);
		slot.setHours(9, 0, 0, 0);
		const res = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: bookBody(svc.id, slot, "14996000005"),
		});
		expect(res.status).toBe(201);
	});
});

describe("DATA-01: pgErrorCode — extração do código SQL do erro", () => {
	it("erro postgres.js cru: code no próprio objeto", () => {
		expect(pgErrorCode({ code: "23P01" })).toBe("23P01");
	});

	it("erro embrulhado pelo Drizzle: code no cause", () => {
		expect(pgErrorCode({ cause: { code: "40P01" } })).toBe("40P01");
	});

	it("sem código → undefined", () => {
		expect(pgErrorCode(new Error("x"))).toBeUndefined();
	});
});
