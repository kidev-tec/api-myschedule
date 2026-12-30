/**
 * TDD RED — SPEC-f05-f06 v2.0.0 (RF-01/RF-02/RF-06, ACs §9 AC-01..AC-04).
 * GET /v1/professional/metrics — bundle executivo por negócio.
 *
 * Sandbox DB próprio (minha_agenda_profmetrics) no Postgres de teste,
 * padrão admin-metrics.test.ts. Fixtures determinísticas §6 (offsets de
 * today local — ADR-P9), 2 tenants p/ isolamento (AC-04).
 * Firebase mockado; auth por users.firebase_uid.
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

import { createAppActive } from "../setup/active-sync.js";

/** Sandbox: asserts absolutos exigem banco exclusivo (padrão admin-metrics). */
const BASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:postgres@localhost:5433/minha_agenda_dev";
const ADMIN_URL = BASE_URL.replace(/\/[^/]+$/, "/postgres");
const SANDBOX_URL = BASE_URL.replace(/\/[^/]+$/, "/minha_agenda_profmetrics");

const admin = postgres(ADMIN_URL, { max: 1 });
const found =
	await admin`SELECT 1 FROM pg_database WHERE datname = 'minha_agenda_profmetrics'`;
if (found.length === 0) {
	await admin.unsafe("CREATE DATABASE minha_agenda_profmetrics");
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

/** Fuso do fixture: America/Sao_Paulo (UTC-3 fixo, sem DST desde 2019). */
const TZ = "America/Sao_Paulo";
const localMidnight = (date: string) => Date.parse(`${date}T00:00:00Z`);
const spDay = (d: Date) =>
	new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const today = spDay(new Date());
const addDays = (iso: string, n: number) => {
	const t = localMidnight(iso) + n * 86_400_000;
	return new Date(t).toISOString().slice(0, 10);
};
/** Date em hora LOCAL SP (UTC-3): h:min local → UTC h+3. */
const localAt = (iso: string, h: number, m = 0) =>
	new Date(localMidnight(iso) + (h + 3) * 3_600_000 + m * 60_000);
/** 00:00 local do dia (início de time off de dia inteiro). */
const dayStart = (iso: string) => localAt(iso, 0);
const weekday = (iso: string) => new Date(localMidnight(iso)).getUTCDay();

let seq = 0;
const uid = () => `pm-${Date.now()}-${seq++}`;
const PREFIX = "ProfMetrics";

type Fixture = {
	token: string;
	businessId: string;
	u1: string;
	u2: string;
	clients: Record<string, string>;
	services: Record<string, string>;
	ids: { clients: string[]; users: string[]; services: string[] };
};

async function seed(prefix: string): Promise<Fixture> {
	const token = uid();
	const [biz] = await sqlx<{ id: string }[]>`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES (${`${PREFIX} ${prefix} ${token}`}, ${`pm-${prefix}-${token}`}, 'active')
		RETURNING id`;
	const businessId = biz!.id;
	const mkUser = async (name: string, role: string, fb: string) => {
		const [u] = await sqlx<{ id: string }[]>`
			INSERT INTO users (business_id, firebase_uid, email, name, role)
			VALUES (${businessId}, ${fb}, ${`${fb}@t.com`}, ${name}, ${role})
			RETURNING id`;
		return u!.id;
	};
	const u1 = await mkUser("U1", "owner", token);
	const u2 = await mkUser("U2", "pro", uid());
	const mkClient = async (name: string) => {
		const [c] = await sqlx<{ id: string }[]>`
			INSERT INTO clients (business_id, name, phone_e164)
			VALUES (${businessId}, ${name}, ${`+5511${Math.floor(1e8 + Math.random() * 9e8)}`})
			RETURNING id`;
		return c!.id;
	};
	const clients = {
		C1: await mkClient("C1"),
		C2: await mkClient("C2"),
		C3: await mkClient("C3"),
	};
	const mkService = async (name: string) => {
		const [s] = await sqlx<{ id: string }[]>`
			INSERT INTO services (business_id, name, duration_min, price_cents)
			VALUES (${businessId}, ${name}, 60, 5000) RETURNING id`;
		return s!.id;
	};
	const services = {
		S1: await mkService("S1"),
		S2: await mkService("S2"),
	};

	// Expedientes (§6): U1 seg–sáb 09:00–18:00; U2 seg/qua/sex 08:00–12:00.
	for (let wd = 1; wd <= 6; wd++) {
		await sqlx`INSERT INTO working_hours (user_id, weekday, start_time, end_time)
			VALUES (${u1}, ${wd}, '09:00', '18:00')`;
	}
	for (const wd of [1, 3, 5]) {
		await sqlx`INSERT INTO working_hours (user_id, weekday, start_time, end_time)
			VALUES (${u2}, ${wd}, '08:00', '12:00')`;
	}

	// Datas base (offsets de today — ADR-P9)
	const D = (n: number) => addDays(today, n);

	// Time off U1: D-3 dia inteiro
	await sqlx`INSERT INTO time_offs (user_id, business_id, starts_at, ends_at)
		VALUES (${u1}, ${businessId}, ${dayStart(D(-3))}, ${dayStart(D(-2))})`;

	// Appointments A1..A8 (§6); occupied_until = ends_at (trigger ausente em insert direto)
	type Appt = {
		user: string;
		day: string;
		h1: number;
		h2: number;
		status: string;
		source?: string;
		price: number;
		client: string;
	};
	const appt = async (a: Appt) => {
		const s = a.h1 * 60;
		const e = a.h2 * 60;
		const [row] = await sqlx<{ id: string }[]>`
			INSERT INTO appointments (business_id, client_id, service_id, user_id,
				starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${businessId}, ${a.client}, ${services.S1}, ${a.user},
				${localAt(a.day, Math.floor(s / 60), s % 60)},
				${localAt(a.day, Math.floor(e / 60), e % 60)},
				${localAt(a.day, Math.floor(e / 60), e % 60)},
				${a.status}, ${a.source ?? "app"}, ${a.price}, now())
			RETURNING id`;
		return row!.id;
	};
	const a1 = await appt({
		user: u1,
		day: D(-6),
		h1: 9,
		h2: 10,
		status: "done",
		price: 5000,
		client: clients.C1,
	});
	const a2 = await appt({
		user: u1,
		day: D(-6),
		h1: 10,
		h2: 11,
		status: "confirmed",
		price: 8000,
		client: clients.C1,
	});
	const a3 = await appt({
		user: u1,
		day: D(-2),
		h1: 9,
		h2: 10.5,
		status: "done",
		price: 6000,
		client: clients.C2,
	});
	await appt({
		user: u2,
		day: D(-5),
		h1: 8,
		h2: 9.5,
		status: "done",
		price: 3000,
		client: clients.C3,
	});
	await appt({
		user: u2,
		day: D(-1),
		h1: 8,
		h2: 10,
		status: "confirmed",
		source: "block",
		price: 0,
		client: clients.C3,
	});
	await appt({
		user: u1,
		day: D(-4),
		h1: 9,
		h2: 10,
		status: "canceled",
		price: 4000,
		client: clients.C1,
	});
	await appt({
		user: u2,
		day: D(-2),
		h1: 8,
		h2: 9,
		status: "noshow",
		price: 3000,
		client: clients.C3,
	});
	const a8 = await appt({
		user: u1,
		day: D(2),
		h1: 10,
		h2: 11,
		status: "confirmed",
		price: 8000,
		client: clients.C2,
	});
	void a8;

	// Transactions T1..T6 (§6)
	const tx = (
		day: string,
		o: {
			amount: number;
			type?: "income" | "expense";
			kind?: string;
			appt?: string | null;
			client?: string | null;
			voided?: boolean;
			paid?: boolean;
		},
	) =>
		sqlx`INSERT INTO transactions (business_id, type, amount_cents, category,
			appointment_id, client_id, occurred_at, payment_method, kind, voided_at, paid)
		VALUES (${businessId}, ${o.type ?? "income"}, ${o.amount}, 'Serviço',
			${o.appt ?? null}, ${o.client ?? null}, ${localAt(day, 12)}, 'pix',
			${o.kind ?? "payment"}, ${o.voided ? localAt(day, 13) : null}, ${o.paid ?? true})`;
	await tx(D(-6), { amount: 5000, appt: a1, client: clients.C1 });
	await tx(D(-6), { amount: 8000, appt: a2, client: clients.C1 });
	await tx(D(-2), { amount: 6000, appt: a3, client: clients.C2 });
	await tx(D(-3), { amount: 5000, kind: "deposit" });
	await tx(D(-2), { amount: 9999, voided: true });
	await tx(D(-1), { amount: 3000, type: "expense", kind: "expense" });

	return {
		token,
		businessId,
		u1,
		u2,
		clients,
		services,
		ids: {
			clients: Object.values(clients),
			users: [u1, u2],
			services: Object.values(services),
		},
	};
}

/** available_minutes esperado (§6): Σ expediente por dia − interseção time_off. */
function expectedAvailable(from: string, to: string): number {
	let total = 0;
	for (let d = localMidnight(from); d <= localMidnight(to); d += 86_400_000) {
		const iso = new Date(d).toISOString().slice(0, 10);
		const wd = weekday(iso);
		if (wd >= 1 && wd <= 6) total += 540; // U1
		if (wd === 1 || wd === 3 || wd === 5) total += 240; // U2
	}
	// time off U1 D-3 dia inteiro: interseção com expediente U1 (seg–sáb 540)
	const off = addDays(today, -3);
	if (weekday(off) >= 1 && weekday(off) <= 6) total -= 540;
	return total;
}

const get = (token: string, qs: string) =>
	app.request(`/v1/professional/metrics${qs}`, {
		headers: { Authorization: `Bearer ${token}` },
	});

describe("GET /v1/professional/metrics — AC-01 (auth/validação)", () => {
	it("sem token → 401", async () => {
		const res = await app.request("/v1/professional/metrics");
		expect(res.status).toBe(401);
	});
	it("token válido sem espelho users → 403 'usuário não sincronizado'", async () => {
		const unknown = uid();
		verifyMock.mockImplementationOnce(async (t: string) => ({ uid: t }));
		const res = await get(unknown, "");
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toBe(
			"usuário não sincronizado",
		);
	});
	it("from inválida → 400", async () => {
		const f = await seed("v1");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, "?from=abc&to=2026-01-01");
		expect(res.status).toBe(400);
	});
	it("período > 366 dias → 400", async () => {
		const f = await seed("v2");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, `?from=${addDays(today, -400)}&to=${today}`);
		expect(res.status).toBe(400);
	});
});

describe("GET /v1/professional/metrics — §6 caso 1 (janela D-6..D-0)", () => {
	it("números exatos do bundle + série", async () => {
		const f = await seed("c1");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const from = addDays(today, -6);
		const res = await get(f.token, `?from=${from}&to=${today}`);
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			from: string;
			to: string;
			timezone: string;
			revenue: {
				realized_cents: number;
				open_cents: number;
				projected_cents: number;
			};
			services: {
				done_count: number;
				sold_cents: number;
				avg_ticket_cents: number;
				avg_per_client_cents: number;
			};
			occupancy: {
				available_minutes: number;
				occupied_minutes: number;
				blocked_minutes: number;
				occupancy_pct: number;
			};
			clients: {
				active: number;
				new: number;
				returning: number;
				recurrence_pct: number;
			};
			series: {
				date: string;
				revenue_cents: number;
				sold_cents: number;
				done_count: number;
				occupied_minutes: number;
				available_minutes: number;
			}[];
		};
		expect(j.from).toBe(from);
		expect(j.to).toBe(today);
		expect(j.timezone).toBe(TZ);
		expect(j.revenue.realized_cents).toBe(24000);
		expect(j.revenue.open_cents).toBe(11000);
		expect(j.revenue.projected_cents).toBe(0);
		expect(j.services.done_count).toBe(3);
		expect(j.services.sold_cents).toBe(14000);
		expect(j.services.avg_ticket_cents).toBe(4667);
		expect(j.services.avg_per_client_cents).toBe(4667);
		expect(j.occupancy.occupied_minutes).toBe(300);
		expect(j.occupancy.blocked_minutes).toBe(120);
		expect(j.occupancy.available_minutes).toBe(expectedAvailable(from, today));
		expect(j.occupancy.occupancy_pct).toBe(
			Math.round((300 / expectedAvailable(from, today)) * 1000) / 10,
		);
		expect(j.clients.active).toBe(3);
		expect(j.clients.new).toBe(3);
		expect(j.clients.returning).toBe(0);
		expect(j.clients.recurrence_pct).toBe(0);
		expect(j.series).toHaveLength(7);
		expect(j.series[0]!.date).toBe(from);
		expect(j.series[6]!.date).toBe(today);
	});
});

describe("caso 2 (janela D-6..D+2): projected e ocupação futura", () => {
	it("projected=8000, occupied=360, open inalterado", async () => {
		const f = await seed("c2");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const from = addDays(today, -6);
		const to = addDays(today, 2);
		const res = await get(f.token, `?from=${from}&to=${to}`);
		const j = (await res.json()) as {
			revenue: { open_cents: number; projected_cents: number };
			occupancy: { occupied_minutes: number };
			services: { done_count: number };
		};
		expect(j.revenue.projected_cents).toBe(8000);
		expect(j.revenue.open_cents).toBe(11000);
		expect(j.occupancy.occupied_minutes).toBe(360);
		expect(j.services.done_count).toBe(3);
	});
});

describe("AC-02 — validação cruzada com /finance/reports/summary", () => {
	it("mesmo fixture/período → D1/D10/open/done idênticos", async () => {
		const f = await seed("x1");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const from = addDays(today, -6);
		const qs = `?from=${from}&to=${today}`;
		const pm = (await (await get(f.token, qs)).json()) as {
			revenue: { realized_cents: number; open_cents: number };
			services: {
				done_count: number;
				sold_cents: number;
				avg_ticket_cents: number;
			};
		};
		const fin = (await (
			await app.request(`/v1/finance/reports/summary${qs}`, {
				headers: { Authorization: `Bearer ${f.token}` },
			})
		).json()) as {
			revenue_cents: number;
			open_cents: number;
			done_count: number;
			sold_cents: number;
			avg_ticket_cents: number;
		};
		expect(pm.revenue.realized_cents).toBe(fin.revenue_cents);
		expect(pm.revenue.open_cents).toBe(fin.open_cents);
		expect(pm.services.done_count).toBe(fin.done_count);
		expect(pm.services.sold_cents).toBe(fin.sold_cents);
		expect(pm.services.avg_ticket_cents).toBe(fin.avg_ticket_cents);
	});
});

describe("AC-03 — ocupação: sem expediente e dedução de time_off", () => {
	it("negócio sem working_hours → available 0, pct 0.0", async () => {
		const token = uid();
		const [biz] = await sqlx<{ id: string }[]>`
			INSERT INTO businesses (name, slug, subscription_status)
			VALUES (${`${PREFIX} nohours`}, ${`pm-noh-${uid()}`}, 'active') RETURNING id`;
		await sqlx`INSERT INTO users (business_id, firebase_uid, email, name, role)
			VALUES (${biz!.id}, ${token}, ${`${token}@t.com`}, 'U', 'owner')`;
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(token, `?from=${addDays(today, -6)}&to=${today}`);
		const j = (await res.json()) as {
			occupancy: { available_minutes: number; occupancy_pct: number };
		};
		expect(j.occupancy.available_minutes).toBe(0);
		expect(j.occupancy.occupancy_pct).toBe(0);
	});

	it("expediente 7 dias uniformes + time_off dia inteiro → available cai exatamente 540", async () => {
		const token = uid();
		const [biz] = await sqlx<{ id: string }[]>`
			INSERT INTO businesses (name, slug, subscription_status)
			VALUES (${`${PREFIX} unif`}, ${`pm-unif-${uid()}`}, 'active') RETURNING id`;
		const [u] = await sqlx<{ id: string }[]>`
			INSERT INTO users (business_id, firebase_uid, email, name, role)
			VALUES (${biz!.id}, ${token}, ${`${token}@t.com`}, 'U', 'owner')
			RETURNING id`;
		const D = (n: number) => addDays(today, n);
		for (let wd = 0; wd <= 6; wd++) {
			await sqlx`INSERT INTO working_hours (user_id, weekday, start_time, end_time)
				VALUES (${u!.id}, ${wd}, '09:00', '18:00')`;
		}
		// time off de dia inteiro D-3
		await sqlx`INSERT INTO time_offs (user_id, business_id, starts_at, ends_at)
			VALUES (${u!.id}, ${biz!.id}, ${dayStart(D(-3))}, ${dayStart(D(-2))})`;
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(token, `?from=${D(-3)}&to=${D(3)}`);
		const j = (await res.json()) as {
			occupancy: { available_minutes: number; occupancy_pct: number };
		};
		// 7 dias × 540 − 540 (time off inteiro) = 3240
		expect(j.occupancy.available_minutes).toBe(3240);
		expect(j.occupancy.occupancy_pct).toBe(0);
	});
});

describe("AC-03 — time_offs sobrepostos do mesmo profissional", () => {
	it("minutos em comum são descontados uma vez só, sem misturar profissionais", async () => {
		const f = await seed("ovl");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const day = addDays(today, -5);
		await sqlx`DELETE FROM time_offs WHERE business_id = ${f.businessId}`;
		await sqlx`DELETE FROM working_hours WHERE user_id IN (${f.u1}, ${f.u2})`;
		for (const u of [f.u1, f.u2]) {
			await sqlx`INSERT INTO working_hours (user_id, weekday, start_time, end_time)
				VALUES (${u}, ${weekday(day)}, '09:00', '17:00')`;
		}
		const off = (user: string, h1: number, h2: number) =>
			sqlx`INSERT INTO time_offs (user_id, business_id, starts_at, ends_at)
				VALUES (${user}, ${f.businessId}, ${localAt(day, h1)}, ${localAt(day, h2)})`;
		// U1: 09–13 + 12–16 → 09–16 (sobram 60); U2: 12–16 (sobram 240)
		await off(f.u1, 9, 13);
		await off(f.u1, 12, 16);
		await off(f.u2, 12, 16);
		const res = await get(f.token, `?from=${day}&to=${day}`);
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			occupancy: { available_minutes: number };
		};
		expect(j.occupancy.available_minutes).toBe(300);
	});
});

describe("AC-04 — isolamento multi-tenant (fixture B)", () => {
	it("respostas idênticas, zero IDs cruzados, mutation em B não muda A", async () => {
		const A = await seed("A");
		const B = await seed("B");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const qs = `?from=${addDays(today, -6)}&to=${today}`;
		const ra = (await get(A.token, qs)).json() as Promise<
			Record<string, unknown>
		>;
		const rb = (await get(B.token, qs)).json() as Promise<
			Record<string, unknown>
		>;
		const [ja, jb] = await Promise.all([ra, rb]);
		const strip = (o: { generated_at?: string }) => {
			const { generated_at, ...rest } = o;
			void generated_at;
			return rest;
		};
		expect(strip(ja)).toEqual(strip(jb));

		// IDs de A não podem aparecer na resposta de B (stringify sweep)
		const sb = JSON.stringify(jb);
		for (const id of A.ids.clients) expect(sb).not.toContain(id);
		for (const id of A.ids.users) expect(sb).not.toContain(id);
		for (const id of A.ids.services) expect(sb).not.toContain(id);

		// mutation em B: +1 income 1000 → B muda, A não
		await sqlx`INSERT INTO transactions (business_id, type, amount_cents, category, occurred_at, payment_method, kind)
			VALUES (${B.businessId}, 'income', 1000, 'Extra', ${localAt(today, 12)}, 'pix', 'payment')`;
		const jb2 = (await (await get(B.token, qs)).json()) as {
			revenue: { realized_cents: number };
		};
		const ja2 = (await (await get(A.token, qs)).json()) as {
			revenue: { realized_cents: number };
		};
		expect(jb2.revenue.realized_cents).toBe(25000);
		expect(ja2.revenue.realized_cents).toBe(24000);
	});
});

describe("cobertura adicional F05 (ramos vivos)", () => {
	it("from > to → 400", async () => {
		const f = await seed("v3");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, `?from=${today}&to=${addDays(today, -1)}`);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe(
			"A data inicial deve ser antes da final",
		);
	});
	it("janela D-2..D-0: receita fora da janela excluída, 1 cliente ativo", async () => {
		const f = await seed("w1");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		const res = await get(f.token, `?from=${addDays(today, -2)}&to=${today}`);
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			revenue: { realized_cents: number };
			services: { done_count: number; sold_cents: number };
			occupancy: { occupied_minutes: number; blocked_minutes: number };
			clients: {
				active: number;
				new: number;
				returning: number;
				recurrence_pct: number;
			};
		};
		expect(j.revenue.realized_cents).toBe(6000); // só T3 (D-2); T1/T2/T4 fora
		expect(j.services.done_count).toBe(1); // A3
		expect(j.services.sold_cents).toBe(6000);
		expect(j.occupancy.occupied_minutes).toBe(90); // A3
		expect(j.occupancy.blocked_minutes).toBe(120); // A5 (D-1)
		expect(j.clients.active).toBe(1); // C2
		expect(j.clients.new).toBe(1);
		expect(j.clients.returning).toBe(0);
		expect(j.clients.recurrence_pct).toBe(0);
	});
	it("cliente com 2 done na janela → returning=1, pct 33.3", async () => {
		const f = await seed("w2");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${f.businessId}, ${f.clients.C1 ?? ""}, ${f.services.S1 ?? ""}, ${f.u1},
				${localAt(addDays(today, -1), 13)}, ${localAt(addDays(today, -1), 14)},
				${localAt(addDays(today, -1), 14)}, 'done', 'app', 1000, now())`;
		const res = await get(f.token, `?from=${addDays(today, -6)}&to=${today}`);
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			services: { done_count: number; sold_cents: number };
			clients: { active: number; returning: number; recurrence_pct: number };
		};
		expect(j.services.done_count).toBe(4);
		expect(j.services.sold_cents).toBe(15000);
		expect(j.clients.active).toBe(3);
		expect(j.clients.returning).toBe(1);
		expect(j.clients.recurrence_pct).toBe(33.3);
	});
});

describe("AC-02 — cliente soft-deleted (achado F1 QA t_8f5973f3)", () => {
	it("done/sold/ticket/avg_per_client espelham finance-reports; clientes F05.8 excluem deletado", async () => {
		const f = await seed("sd1");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		// soft-delete de C3 (tem done A4 D-5 na janela) — estado alcançável via DELETE /clients
		await sqlx`UPDATE clients SET deleted_at = now() WHERE id = ${f.clients.C3 ?? ""}`;
		const from = addDays(today, -6);
		const qs = `?from=${from}&to=${today}`;
		const pm = (await (await get(f.token, qs)).json()) as {
			services: {
				done_count: number;
				sold_cents: number;
				avg_ticket_cents: number;
				avg_per_client_cents: number;
			};
			clients: { active: number };
		};
		const fin = (await (
			await app.request(`/v1/finance/reports/summary${qs}`, {
				headers: { Authorization: `Bearer ${f.token}` },
			})
		).json()) as {
			done_count: number;
			sold_cents: number;
			avg_ticket_cents: number;
			avg_per_client_cents: number;
		};
		// AC-02: espelho exato da fonte canônica D10
		expect(pm.services.done_count).toBe(fin.done_count);
		expect(pm.services.sold_cents).toBe(fin.sold_cents);
		expect(pm.services.avg_ticket_cents).toBe(fin.avg_ticket_cents);
		expect(pm.services.avg_per_client_cents).toBe(fin.avg_per_client_cents);
		// valores absolutos (A1+A3+A4 = 3 done, 14000, ticket 4667, 3 clientes distintos)
		expect(pm.services.done_count).toBe(3);
		expect(pm.services.sold_cents).toBe(14000);
		expect(pm.services.avg_ticket_cents).toBe(4667);
		expect(pm.services.avg_per_client_cents).toBe(4667);
		// F05.8: métricas de CLIENTES continuam excluindo soft-deleted
		expect(pm.clients.active).toBe(2);
	});
});

describe("F2 — blocked_minutes só conta block pending/confirmed (achado QA t_8f5973f3)", () => {
	it("block com status done NÃO soma em blocked_minutes", async () => {
		const f = await seed("f2b");
		verifyMock.mockImplementation(async (t: string) => ({ uid: t }));
		// block done D-2 120min: não pode somar (SPEC §4 F05.7 — só pending/confirmed)
		await sqlx`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, status, source, price_cents, created_at)
			VALUES (${f.businessId}, ${f.clients.C1 ?? ""}, ${f.services.S1 ?? ""}, ${f.u1},
				${localAt(addDays(today, -2), 13)}, ${localAt(addDays(today, -2), 15)},
				${localAt(addDays(today, -2), 15)}, 'done', 'block', 0, now())`;
		const res = await get(f.token, `?from=${addDays(today, -6)}&to=${today}`);
		expect(res.status).toBe(200);
		const j = (await res.json()) as {
			occupancy: { blocked_minutes: number };
		};
		// só A5 (block confirmed D-1, 120min) conta; block done de 120min fica fora
		expect(j.occupancy.blocked_minutes).toBe(120);
	});
});

afterAll(async () => {
	const biz = sqlx`SELECT id FROM businesses WHERE name LIKE ${`${PREFIX} %`}`;
	await sqlx`DELETE FROM transactions WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM time_offs WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM appointments WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE business_id IN (${biz}))`;
	await sqlx`DELETE FROM clients WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM users WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM services WHERE business_id IN (${biz})`;
	await sqlx`DELETE FROM businesses WHERE id IN (${biz})`;
	await sqlx.end();
});
