/**
 * DATA-01 — corrida de concorrência no POST /p/:slug/book.
 *
 * O handler faz SELECT de conflito e depois INSERT (sem transação). Dois POSTs
 * simultâneos no mesmo slot passam no SELECT; o segundo INSERT bate na
 * exclusion constraint (23P01) e — sem catch — vira 500.
 *
 * Prova em duas camadas (SPEC DATA-01):
 * 1. Determinística: shadow trigger insere o concorrente vencedor dentro da
 *    janela SELECT→INSERT (mesmo padrão de appointments-gaps.test.ts).
 * 2. Corrida real: 2 POSTs simultâneos (Promise.all) → um 201 + um 409,
 *    NUNCA 500.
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

import { resetRateLimit } from "../../src/routes/public-booking.js";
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

async function setup(tag: string) {
	const uid = `pub-race-${tag}-${Date.now()}`;
	verifyMock.mockImplementation(async (token: string) => {
		if (token !== uid) throw new Error("invalid");
		return { uid, email: `${uid}@t.com`, name: "Pro Race" };
	});
	const h = authed(uid);
	const syncRes = await app.request("/v1/auth/sync", {
		method: "POST",
		headers: { "content-type": "application/json", ...h },
		body: JSON.stringify({ name: `Pro Race ${tag}` }),
	});
	expect(syncRes.status === 200 || syncRes.status === 201).toBe(true);
	const slug = ((await syncRes.json()) as { business?: { slug?: string } })
		.business?.slug as string;

	const svcRes = await app.request("/v1/services", {
		method: "POST",
		headers: { "content-type": "application/json", ...h },
		body: JSON.stringify({
			name: `Corte Race ${tag}`,
			duration_min: 30,
			price_cents: 5000,
		}),
	});
	const svc = (await svcRes.json()) as { id: string };

	const tomorrow = new Date(Date.now() + 86400_000);
	const start = new Date(tomorrow);
	start.setHours(10, 0, 0, 0);
	return { slug, serviceId: svc.id, start, h };
}

function bookBody(serviceId: string, start: Date, phone: string) {
	return JSON.stringify({
		name: "Cliente Race",
		phone,
		service_id: serviceId,
		starts_at: start.toISOString(),
	});
}

async function postBook(slug: string, body: string) {
	return app.request(`/p/${slug}/book`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body,
	});
}

afterEach(() => {
	resetRateLimit();
});

async function cleanupMine() {
	await sql`DELETE FROM appointments WHERE business_id IN (SELECT id FROM businesses WHERE name LIKE 'Pro Race%')`;
	await sql`DELETE FROM time_offs WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'pub-race-%')`;
	await sql`DELETE FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'pub-race-%')`;
	await sql`DELETE FROM clients WHERE business_id IN (SELECT id FROM businesses WHERE name LIKE 'Pro Race%')`;
	await sql`DELETE FROM services WHERE business_id IN (SELECT id FROM businesses WHERE name LIKE 'Pro Race%')`;
	await sql`DELETE FROM users WHERE email LIKE 'pub-race-%'`;
	await sql`DELETE FROM businesses WHERE name LIKE 'Pro Race%'`;
}

afterAll(async () => {
	await cleanupMine();
	await sql.end();
});

describe("DATA-01: corrida no POST /p/:slug/book", () => {
	it("23P01 na janela SELECT→INSERT → 409 (não 500)", async () => {
		const { slug, serviceId, start } = await setup("trig");
		const body = bookBody(serviceId, start, "+5511999000001");

		// concorrente vence a corrida: insere o MESMO slot dentro da janela
		await sql.unsafe(`CREATE OR REPLACE FUNCTION race_shadow() RETURNS trigger AS $$
      BEGIN
        IF pg_trigger_depth() > 1 THEN RETURN NEW; END IF;
        INSERT INTO appointments (business_id, client_id, service_id, user_id, starts_at, ends_at, status, source, created_by_user_id)
        VALUES (NEW.business_id, NEW.client_id, NEW.service_id, NEW.user_id, NEW.starts_at, NEW.ends_at, 'confirmed', 'app', NEW.user_id);
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql`);
		await sql.unsafe(`DROP TRIGGER IF EXISTS race_shadow_trig ON appointments`);
		await sql.unsafe(`CREATE TRIGGER race_shadow_trig BEFORE INSERT ON appointments
      FOR EACH ROW EXECUTE FUNCTION race_shadow()`);

		try {
			const res = await postBook(slug, body);
			expect(res.status).toBe(409);
			expect(((await res.json()) as { error: string }).error).toContain(
				"ocupado",
			);
		} finally {
			await sql.unsafe(`DROP TRIGGER race_shadow_trig ON appointments`);
			await sql.unsafe(`DROP FUNCTION race_shadow()`);
		}
	});

	it("erro de banco NÃO-conflito no INSERT → rethrow → 500 (não engole falha)", async () => {
		const { slug, serviceId, start } = await setup("err");
		const body = bookBody(serviceId, start, "+5511999900021");

		await sql.unsafe(`CREATE OR REPLACE FUNCTION race_boom() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'boom' USING ERRCODE = '23502';
      END;
      $$ LANGUAGE plpgsql`);
		await sql.unsafe(`DROP TRIGGER IF EXISTS race_boom_trig ON appointments`);
		await sql.unsafe(`CREATE TRIGGER race_boom_trig BEFORE INSERT ON appointments
      FOR EACH ROW EXECUTE FUNCTION race_boom()`);

		try {
			const res = await postBook(slug, body);
			// qualquer código que NÃO seja 23P01/40P01 escapa do catch → 500
			expect(res.status).toBe(500);
		} finally {
			await sql.unsafe(`DROP TRIGGER race_boom_trig ON appointments`);
			await sql.unsafe(`DROP FUNCTION race_boom()`);
		}
	});

	it("corrida real: 2 POSTs simultâneos no mesmo slot → 201 + 409, nunca 500", async () => {
		const { slug, serviceId, start } = await setup("real");

		const [a, b] = await Promise.all([
			postBook(slug, bookBody(serviceId, start, "+5511999900031")),
			postBook(slug, bookBody(serviceId, start, "+5511999900032")),
		]);
		const statuses = [a.status, b.status].sort();
		// o rate limit é por IP (mesma origem) — 2 requests não estouram 10/min
		// e ambos chegam ao INSERT; exatamente um vence.
		expect(statuses).toEqual([201, 409]);
		for (const res of [a, b]) {
			expect(res.status).not.toBe(500);
		}
	});

	it("AC2: POST fora da jornada (pro com WH 08h-18h, book 06h) → 400", async () => {
		const { slug, serviceId, start, h } = await setup("wh");
		const weekday = start.getDay();
		const whRes = await app.request("/v1/working-hours", {
			method: "PUT",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				slots: [{ weekday, start_minute: 480, end_minute: 1080 }],
			}),
		});
		expect(whRes.status).toBe(200);

		const early = new Date(start);
		early.setHours(6, 0, 0, 0);
		const res = await postBook(
			slug,
			bookBody(serviceId, early, "+5511999900041"),
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain(
			"jornada",
		);
	});

	it("AC3: POST sobre time-off do pro → 409", async () => {
		const { slug, serviceId, start, h } = await setup("to");
		const from = new Date(start.getTime() - 60 * 60_000);
		const to = new Date(start.getTime() + 2 * 60 * 60_000);
		const toRes = await app.request("/v1/time-offs", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				starts_at: from.toISOString(),
				ends_at: to.toISOString(),
			}),
		});
		expect([200, 201]).toContain(toRes.status);

		const res = await postBook(
			slug,
			bookBody(serviceId, start, "+5511999900051"),
		);
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: string }).error).toContain(
			"bloqueado",
		);
	});

	it("AC4: pro SEM working hours → 201 (regressão preservada)", async () => {
		const { slug, serviceId, start } = await setup("nowh");
		const res = await postBook(
			slug,
			bookBody(serviceId, start, "+5511999900061"),
		);
		expect(res.status).toBe(201);
	});
});
