/**
 * TDD RED — SPEC-f05-f06 v2.0.0 (RF-03, RF-06; ACs AC-05..AC-08 + AC-01 auth).
 * GET /v1/crm/retention/at-risk e /v1/crm/retention/inactive.
 *
 * Sandbox DB próprio (minha_agenda_crmret), fixture F06-A §6 (offsets de
 * today local — ADR-P9). Firebase mockado; auth por users.firebase_uid.
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { openApiSpec } from "../../src/openapi.js";
import { createAppActive } from "../setup/active-sync.js";

describe("AC-11 — contratos documentados no OpenAPI (docs.ts)", () => {
	it("as 3 operações F05/F06 aparecem na spec servida", () => {
		const documented = Object.keys(openApiSpec.paths);
		expect(documented).toContain("/v1/professional/metrics");
		expect(documented).toContain("/v1/crm/retention/at-risk");
		expect(documented).toContain("/v1/crm/retention/inactive");
	});
});

/** Sandbox: asserts absolutos exigem banco exclusivo (padrão admin-metrics). */
const BASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";
const ADMIN_URL = BASE_URL.replace(/\/[^/]+$/, "/postgres");
const SANDBOX_URL = BASE_URL.replace(/\/[^/]+$/, "/minha_agenda_crmret");

const admin = postgres(ADMIN_URL, { max: 1 });
const found =
	await admin`SELECT 1 FROM pg_database WHERE datname = 'minha_agenda_crmret'`;
if (found.length === 0) {
	await admin.unsafe("CREATE DATABASE minha_agenda_crmret");
}
await admin.end();

const sqlx = postgres(SANDBOX_URL);
{
	await sqlx`CREATE TABLE IF NOT EXISTS _migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())`;
	const files = fs
		.readdirSync(path.resolve("drizzle"))
		.filter((f) => f.endsWith(".sql"))
		.sort();
	const hasBiz =
		await sqlx`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'businesses'`;
	const marked = await sqlx`SELECT count(*)::int AS n FROM _migrations`;
	if (hasBiz.length > 0 && marked[0]!.n === 0) {
		await sqlx`INSERT INTO _migrations (name) SELECT unnest(${files}::text[])`;
	}
	for (const f of files) {
		const done = await sqlx`SELECT 1 FROM _migrations WHERE name = ${f}`;
		if (done.length > 0) continue;
		await sqlx.unsafe(fs.readFileSync(path.resolve("drizzle", f), "utf8"));
		await sqlx`INSERT INTO _migrations (name) VALUES (${f})`;
	}
}

const app = createAppActive({
	databaseUrl: SANDBOX_URL,
	firebaseProjectId: "test-project",
});

const TZ = "America/Sao_Paulo";
const localMidnight = (date: string) => Date.parse(`${date}T00:00:00Z`);
const spDay = (d: Date) =>
	new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const today = spDay(new Date());
const addDays = (iso: string, n: number) => {
	const t = localMidnight(iso) + n * 86_400_000;
	return new Date(t).toISOString().slice(0, 10);
};
/** 12:00 local SP (UTC-3) do dia — hora do atendimentos done. */
const noonSP = (iso: string) => new Date(localMidnight(iso) + 15 * 3_600_000);

let seq = 0;
const uid = () => `crm-${Date.now()}-${seq++}`;
const PREFIX = "CrmRetention";

type Fixture = {
	token: string;
	businessId: string;
	clients: Record<string, string>;
	services: Record<string, string>;
};

/**
 * Seed do bloco F06-A §6. lookback 180. Serviços X/Y exclusivos deste
 * bloco; appointments F05 NÃO existem aqui.
 */
async function seedF06A(): Promise<Fixture> {
	const token = uid();
	const [biz] = await sqlx<{ id: string }[]>`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES (${`${PREFIX} A ${token}`}, ${`crm-a-${token}`}, 'active')
		RETURNING id`;
	const businessId = biz!.id;
	const [u] = await sqlx<{ id: string }[]>`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${businessId}, ${token}, ${`${token}@t.com`}, 'U1', 'owner')
		RETURNING id`;
	const userId = u!.id;
	const mkClient = async (name: string) => {
		const [c] = await sqlx<{ id: string }[]>`
			INSERT INTO clients (business_id, name, phone_e164, marketing_consent)
			VALUES (${businessId}, ${name}, ${`+55119876${String(1000 + seq++).slice(-4)}`}, ${seq % 2 === 0})
			RETURNING id`;
		return c!.id;
	};
	const mkService = async (name: string) => {
		const [s] = await sqlx<{ id: string }[]>`
			INSERT INTO services (business_id, name, duration_min, price_cents)
			VALUES (${businessId}, ${name}, 60, 10000) RETURNING id`;
		return s!.id;
	};
	const clients = {
		C1: await mkClient("C1"),
		C2: await mkClient("C2"),
		C3: await mkClient("C3"),
		C4: await mkClient("C4"),
		C5: await mkClient("C5"),
		C6: await mkClient("C6"),
		C7: await mkClient("C7"),
	};
	const services = {
		X: await mkService("Coloração"),
		Y: await mkService("Corte"),
	};
	const done = (client: string, service: string, day: string) =>
		sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${businessId}, ${client}, ${service}, ${userId},
				${noonSP(day)}, ${new Date(noonSP(day).getTime() + 3_600_000)},
				${new Date(noonSP(day).getTime() + 3_600_000)},
				'done', 'app', 10000, now())`;
	// X: C1 D-42/D-28/D-14; C2 D-35/D-21; C3 D-25
	await done(clients.C1, services.X, addDays(today, -42));
	await done(clients.C1, services.X, addDays(today, -28));
	await done(clients.C1, services.X, addDays(today, -14));
	await done(clients.C2, services.X, addDays(today, -35));
	await done(clients.C2, services.X, addDays(today, -21));
	await done(clients.C3, services.X, addDays(today, -25));
	// C3: appointment futuro confirmado de X amanhã → excluído por futuro
	await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
		starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
		VALUES (${businessId}, ${clients.C3}, ${services.X}, ${userId},
			${noonSP(addDays(today, 1))}, ${new Date(noonSP(addDays(today, 1)).getTime() + 3_600_000)},
			${new Date(noonSP(addDays(today, 1)).getTime() + 3_600_000)},
			'confirmed', 'app', 10000, now())`;
	// Y: C4 D-100/D-80 (gap 20; pairs 1 < 3 → fallback)
	await done(clients.C4, services.Y, addDays(today, -100));
	await done(clients.C4, services.Y, addDays(today, -80));
	// Inativos: C5 D-70 (2 visits, lifetime 20000); C6 D-30 (não); C3 futuro
	await done(clients.C5, services.Y, addDays(today, -90));
	await done(clients.C5, services.Y, addDays(today, -70));
	await done(clients.C6, services.Y, addDays(today, -30));
	// C7 soft-deleted: done D-90 → NUNCA listado/contado
	await done(clients.C7, services.Y, addDays(today, -90));
	await sqlx`UPDATE clients SET deleted_at = now() WHERE id = ${clients.C7}`;

	return { token, businessId, clients, services };
}

/** Fixture dedicada AC-05: gaps [10,20,30,40] → mediana par 25.0. */
async function seedMedianPair(): Promise<Fixture> {
	const token = uid();
	const [biz] = await sqlx<{ id: string }[]>`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES (${`${PREFIX} MP ${token}`}, ${`crm-mp-${token}`}, 'active')
		RETURNING id`;
	const businessId = biz!.id;
	const [u] = await sqlx<{ id: string }[]>`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${businessId}, ${token}, ${`${token}@t.com`}, 'U1', 'owner')
		RETURNING id`;
	const userId = u!.id;
	const [c] = await sqlx<{ id: string }[]>`
		INSERT INTO clients (business_id, name, phone_e164)
		VALUES (${businessId}, 'MP1', '+551198760002') RETURNING id`;
	const [s] = await sqlx<{ id: string }[]>`
		INSERT INTO services (business_id, name, duration_min, price_cents)
		VALUES (${businessId}, 'MP Serviço', 60, 10000) RETURNING id`;
	// 5 done → gaps 10,20,30,40; último hoje (days_since 0, sem risco)
	const days = [0, -40, -70, -90, -100];
	for (const d of days) {
		await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${businessId}, ${c!.id}, ${s!.id}, ${userId},
				${noonSP(addDays(today, d))}, ${new Date(noonSP(addDays(today, d)).getTime() + 3_600_000)},
				${new Date(noonSP(addDays(today, d)).getTime() + 3_600_000)},
				'done', 'app', 10000, now())`;
	}
	// MP2: par fora do lookback (done D-200/D-190) → gap NÃO entra na amostra;
	// last done D-190 → at-risk com cycle 25 (190/25 = 7.6)
	const [c2] = await sqlx<{ id: string }[]>`
		INSERT INTO clients (business_id, name, phone_e164)
		VALUES (${businessId}, 'MP2', '+551198760003') RETURNING id`;
	for (const d of [-190, -200]) {
		await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${businessId}, ${c2!.id}, ${s!.id}, ${userId},
				${noonSP(addDays(today, d))}, ${new Date(noonSP(addDays(today, d)).getTime() + 3_600_000)},
				${new Date(noonSP(addDays(today, d)).getTime() + 3_600_000)},
				'done', 'app', 10000, now())`;
	}
	return {
		token,
		businessId,
		clients: { MP1: c!.id, MP2: c2!.id },
		services: { MPS: s!.id },
	};
}

const get = (token: string, path: string) =>
	app.request(`/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });

describe("GET /v1/crm/retention/at-risk — AC-01 (auth/validação)", () => {
	it("sem token → 401", async () => {
		const res = await app.request("/v1/crm/retention/at-risk");
		expect(res.status).toBe(401);
	});
	it("token válido sem espelho users → 403 'usuário não sincronizado'", async () => {
		verifyMock.mockImplementationOnce(async (t: string) => ({ uid: t }));
		const res = await get(uid(), "/crm/retention/at-risk");
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toBe(
			"usuário não sincronizado",
		);
	});
});

describe("GET /v1/crm/retention/at-risk — fixture F06-A (AC-05/AC-06)", () => {
	it("catálogo de ciclos + at-risk ordenado por overdue_ratio DESC", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk");
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			meta: { threshold: number; lookback_days: number; today: string };
			summary: {
				at_risk_clients: number;
				with_future_appointment_excluded: number;
			};
			services: Array<{
				service_id: string;
				service_name: string;
				pairs_count: number;
				distinct_clients: number;
				median_cycle_days: number;
				cycle_source: string;
			}>;
			business_median_cycle_days: number;
			total: number;
			items: Array<{
				client_id: string;
				name: string;
				phone_e164: string;
				marketing_consent: boolean;
				last_visit_date: string;
				service_id: string;
				service_name: string;
				cycle_days: number;
				days_since_last_visit: number;
				overdue_ratio: number;
				services_at_risk_count: number;
				next_appointment_at: string | null;
			}>;
		};
		expect(j.meta.threshold).toBe(1.3);
		expect(j.meta.lookback_days).toBe(180);
		expect(j.meta.today).toBe(today);
		// ERRATA SPEC §6 (derivação das fórmulas §4 ADR-P6/P7, TDD skill):
		// C5 (70d) e C6 (30d) também superam cycle 14×1.3=18.2 do serviço Y →
		// at_risk_clients=4, ordem C4(5.71), C5(5.0), C6(2.14), C2(1.5).
		expect(j.summary.at_risk_clients).toBe(4);
		expect(j.summary.with_future_appointment_excluded).toBe(1);
		expect(j.business_median_cycle_days).toBe(14);
		// catálogo: X com ciclo próprio; Y com fallback
		const x = j.services.find((s) => s.service_id === f.services.X);
		const y = j.services.find((s) => s.service_id === f.services.Y);
		expect(x?.pairs_count).toBe(3);
		expect(x?.distinct_clients).toBe(3); // C1, C2, C3 (§6 F06-A)
		expect(x?.median_cycle_days).toBe(14);
		expect(x?.cycle_source).toBe("service");
		expect(y?.pairs_count).toBe(2); // C4 + C5 (§6: gap 20 cada — SPEC contava só C4)
		expect(y?.cycle_source).toBe("business_fallback");
		expect(y?.median_cycle_days).toBe(14);
		// items ordenados overdue_ratio DESC: C4, C5, C6, C2; C1 (1.0) fora
		expect(j.total).toBe(4);
		expect(j.items).toHaveLength(4);
		expect(j.items[0]!.client_id).toBe(f.clients.C4);
		expect(j.items[0]!.days_since_last_visit).toBe(80);
		expect(j.items[0]!.cycle_days).toBe(14);
		expect(j.items[0]!.overdue_ratio).toBe(5.71);
		expect(j.items[0]!.services_at_risk_count).toBe(1);
		expect(j.items[0]!.next_appointment_at).toBeNull();
		expect(j.items[1]!.client_id).toBe(f.clients.C5);
		expect(j.items[1]!.overdue_ratio).toBe(5);
		expect(j.items[2]!.client_id).toBe(f.clients.C6);
		expect(j.items[2]!.overdue_ratio).toBe(2.14);
		expect(j.items[3]!.client_id).toBe(f.clients.C2);
		expect(j.items[3]!.days_since_last_visit).toBe(21);
		expect(j.items[3]!.cycle_days).toBe(14);
		expect(j.items[3]!.overdue_ratio).toBe(1.5);
		expect(j.items[3]!.next_appointment_at).toBeNull();
		// C3 (futuro) e C7 (soft-deleted) ausentes
		const ids = j.items.map((i) => i.client_id).join();
		expect(ids).not.toContain(f.clients.C3);
		expect(ids).not.toContain(f.clients.C7);
	});
	it("mediana par [10,20,30,40] → 25.0 (AC-05 fixture dedicada)", async () => {
		const f = await seedMedianPair();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk");
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			services: Array<{ median_cycle_days: number; pairs_count: number }>;
			items: Array<{ client_id: string; overdue_ratio: number }>;
		};
		expect(j.services).toHaveLength(1);
		expect(j.services[0]!.pairs_count).toBe(4);
		expect(j.services[0]!.median_cycle_days).toBe(25);
		// MP2 (gap fora do lookback, last done D-190) → at-risk ratio 7.6
		expect(j.items).toHaveLength(1);
		expect(j.items[0]!.client_id).toBe(f.clients.MP2);
		expect(j.items[0]!.overdue_ratio).toBe(7.6);
	});
	it("gap que começa antes do lookback não entra no ciclo; a última visita segue valendo", async () => {
		const f = await seedMedianPair();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const [u] = await sqlx<{ id: string }[]>`
			SELECT id FROM users WHERE business_id = ${f.businessId}`;
		const [c] = await sqlx<{ id: string }[]>`
			INSERT INTO clients (business_id, name, phone_e164)
			VALUES (${f.businessId}, 'MP3', '+551198760004') RETURNING id`;
		// D-400 fora e D-100 dentro do lookback de 180 → gap de 300 dias ignorado
		for (const d of [-400, -100]) {
			const start = new Date(noonSP(addDays(today, d)).getTime() + 7_200_000);
			const end = new Date(start.getTime() + 3_600_000);
			await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
				starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
				VALUES (${f.businessId}, ${c!.id}, ${f.services.MPS!}, ${u!.id},
					${start}, ${end}, ${end},
					'done', 'app', 10000, now())`;
		}
		const res = await get(f.token, "/crm/retention/at-risk");
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			business_median_cycle_days: number;
			services: Array<{ median_cycle_days: number; pairs_count: number }>;
			items: Array<{ client_id: string; overdue_ratio: number }>;
		};
		expect(j.services[0]!.pairs_count).toBe(4);
		expect(j.services[0]!.median_cycle_days).toBe(25);
		expect(j.business_median_cycle_days).toBe(25);
		// última visita há 100 dias, ciclo 25 → em risco com ratio 4
		const mp3 = j.items.find((i) => i.client_id === c!.id);
		expect(mp3?.overdue_ratio).toBe(4);
	});
});

describe("GET /v1/crm/retention/inactive — fixture F06-A (AC-07)", () => {
	it("C5 (70d, sem futuro) listada com lifetime; C6/C3/C7 fora", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/inactive");
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			meta: { days: number; today: string };
			summary: {
				inactive_clients: number;
				with_future_appointment_excluded: number;
			};
			total: number;
			items: Array<{
				client_id: string;
				name: string;
				last_visit_date: string;
				days_since: number;
				last_service_name: string;
				total_done_visits: number;
				lifetime_sold_cents: number;
				next_appointment_at: string | null;
			}>;
		};
		// ERRATA SPEC §6 (derivação §4 F06.3): C4 (80d) também supera days=60
		// → inactive_clients=2 (C4 80d, C5 70d). C3 (25d) fica abaixo do
		// limiar → with_future_appointment_excluded=0.
		expect(j.meta.days).toBe(60);
		expect(j.meta.today).toBe(today);
		expect(j.summary.inactive_clients).toBe(2);
		expect(j.summary.with_future_appointment_excluded).toBe(0);
		expect(j.total).toBe(2);
		expect(j.items).toHaveLength(2);
		const item = j.items[0]!;
		expect(item.client_id).toBe(f.clients.C4);
		expect(item.days_since).toBe(80);
		expect(item.total_done_visits).toBe(2);
		expect(item.lifetime_sold_cents).toBe(20000);
		expect(item.next_appointment_at).toBeNull();
		const item2 = j.items[1]!;
		expect(item2.client_id).toBe(f.clients.C5);
		expect(item2.days_since).toBe(70);
		expect(item2.total_done_visits).toBe(2);
		expect(item2.lifetime_sold_cents).toBe(20000);
	});
});

describe("AC-08 — paginação e validação de params", () => {
	it("page_size=1 → total íntegro, items.length=1", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?page_size=1");
		expect(res.status).toBe(200);
		const j = (await res.json()) as { total: number; items: unknown[] };
		expect(j.total).toBe(4);
		expect(j.items).toHaveLength(1);
	});
	it("page=0 → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?page=0");
		expect(res.status).toBe(400);
	});
	it("page_size=101 → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?page_size=101");
		expect(res.status).toBe(400);
	});
	it("threshold=0.5 → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?threshold=0.5");
		expect(res.status).toBe(400);
	});
	it("days=10 (inactive) → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/inactive?days=10");
		expect(res.status).toBe(400);
	});
	it("lookback_days=10 → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?lookback_days=10");
		expect(res.status).toBe(400);
	});
	it("threshold não-numérico → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?threshold=abc");
		expect(res.status).toBe(400);
	});
	it("threshold acima do máximo (3.5) → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?threshold=3.5");
		expect(res.status).toBe(400);
	});
	it("days acima do máximo (400) → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/inactive?days=400");
		expect(res.status).toBe(400);
	});
	it("inactive page=0 → 400", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/inactive?page=0");
		expect(res.status).toBe(400);
	});
	it("threshold válido explícito (2.0) → 200 (C4 5.71 > 2.0 continua; C2 sai)", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "/crm/retention/at-risk?threshold=2.0");
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			total: number;
			items: Array<{ client_id: string }>;
		};
		// ciclo 14 × 2.0 = 28: C4 (80), C5 (70) e C6 (30) ficam; C2 (21) sai
		expect(j.total).toBe(3);
		expect(j.items.map((i) => i.client_id)).toEqual([
			f.clients.C4,
			f.clients.C5,
			f.clients.C6,
		]);
	});
	it("inactive: cliente antigo COM appointment futuro → excluído e contado", async () => {
		const f = await seedF06A();
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		await sqlx`INSERT INTO clients (business_id, name, phone_e164)
			VALUES (${f.businessId}, 'C8', '+551198760008') RETURNING id`;
		const [c8] = await sqlx<{ id: string }[]>`
			SELECT id FROM clients WHERE business_id = ${f.businessId} AND name = 'C8'`;
		const c8id = c8?.id ?? "";
		const [u] = await sqlx<{ id: string }[]>`
			SELECT id FROM users WHERE business_id = ${f.businessId} LIMIT 1`;
		const userId = u?.id ?? "";
		await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${f.businessId}, ${c8id}, ${f.services.Y ?? ""}, ${userId},
				${noonSP(addDays(today, -100))}, ${new Date(noonSP(addDays(today, -100)).getTime() + 3_600_000)},
				${new Date(noonSP(addDays(today, -100)).getTime() + 3_600_000)},
				'done', 'app', 10000, now())`;
		await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${f.businessId}, ${c8id}, ${f.services.Y ?? ""}, ${userId},
				${noonSP(addDays(today, 2))}, ${new Date(noonSP(addDays(today, 2)).getTime() + 3_600_000)},
				${new Date(noonSP(addDays(today, 2)).getTime() + 3_600_000)},
				'confirmed', 'app', 10000, now())`;
		const res = await get(f.token, "/crm/retention/inactive");
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			summary: {
				inactive_clients: number;
				with_future_appointment_excluded: number;
			};
			total: number;
			items: Array<{ client_id: string }>;
		};
		expect(j.total).toBe(2); // C4, C5 — C8 excluída por futuro
		expect(j.summary.with_future_appointment_excluded).toBe(1);
		expect(j.items.map((i) => i.client_id)).not.toContain(c8id);
	});
});

afterAll(async () => {
	const biz = sqlx`SELECT id FROM businesses WHERE name LIKE ${`${PREFIX} %`}`;
	await sqlx`DELETE FROM appointments WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM clients WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM services WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM users WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM businesses WHERE id IN (${biz})`;
	await sqlx.end();
});
