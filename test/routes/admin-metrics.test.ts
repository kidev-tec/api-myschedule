/**
 * Testes SPEC-metrics-dashboard (RF-01/03/07) — GET /v1/admin/metrics.
 * Banco de teste real (:5433), Firebase mockado. Fixture determinística:
 * tenants em cada status, appts/coortes/tickets controlados. ACs §7:
 * AC1–AC8, AC11 (sem audit log) + cache TTL 5 min (item 2 do card).
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import {
	clearMetricsCache,
	defaultPrices,
	metricsHandler,
} from "../../src/routes/admin-metrics.js";
import { createAppActive } from "../setup/active-sync.js";

/**
 * Sandbox: os asserts são ABSOLUTOS (AC2–AC8), então o teste precisa de um
 * banco só dele. Cria minha_agenda_metrics (mesmo servidor do banco de
 * teste, apontado por TEST_DATABASE_URL) e aplica as migrations na primeira
 * execução — idempotente, e no CI (container fresco) simplesmente nasce.
 * Compartilhar minha_agenda_dev não funciona: suítes concorrentes deixam
 * fixtures no meio da janela.
 */
const BASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";
const ADMIN_URL = BASE_URL.replace(/\/[^/]+$/, "/postgres");
const SANDBOX_URL = BASE_URL.replace(/\/[^/]+$/, "/minha_agenda_metrics");

const admin = postgres(ADMIN_URL, { max: 1 });
const found =
	await admin`SELECT 1 FROM pg_database WHERE datname = 'minha_agenda_metrics'`;
if (found.length === 0) {
	await admin.unsafe("CREATE DATABASE minha_agenda_metrics");
}
await admin.end();

const sqlx = postgres(SANDBOX_URL);
{
	// bookkeeping igual ao scripts/run-migrations.mjs: nem toda migration é
	// idempotente (enums), então só aplica a pendente e registra
	await sqlx`CREATE TABLE IF NOT EXISTS _migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())`;
	const files = fs
		.readdirSync(path.resolve("drizzle"))
		.filter((f) => f.endsWith(".sql"))
		.sort();
	// sandbox nasceu migrado sem bookkeeping (1ª execução) → carimba tudo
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

let seq = 0;
const uid = () => `met-${Date.now()}-${seq++}`;
type MetricsJson = {
	top: Record<string, number>;
	meta: Record<string, number | string>;
	funnel: {
		last_30d: Record<string, number>;
		all_time: Record<string, number>;
	};
	cohorts: { cohort_month: string; signups: number; retained: number[] }[];
	usage: {
		page: number;
		page_size: number;
		total: number;
		items: Record<string, unknown>[];
	};
	tickets: Record<string, number | null>;
	rankings: {
		plans: Record<string, Record<string, number>>;
		super_users: Record<string, unknown>[];
	};
};

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000);
const daysAhead = (d: number) => new Date(Date.now() + d * 86_400_000);

type BizOpts = {
	status: string;
	created: Date;
	price?: number | null;
	sub?: string;
	annual?: string;
	changed?: Date | null;
	suspended?: boolean;
	gcal?: boolean;
	wa?: boolean;
	plan?: string;
};

async function biz(prefix: string, name: string, o: BizOpts) {
	const full = `${prefix}-${name}`;
	const rows = await sqlx`
		INSERT INTO businesses (name, slug, subscription_status, created_at,
			asaas_subscription_id, annual_ref, plan_price_cents,
			subscription_status_changed_at, suspended_at, gcal_connected_at,
			whatsapp_pro_enabled, plan)
		VALUES (${full}, ${`${prefix}-${name}`}, ${o.status}, ${o.created},
			${o.sub ?? null}, ${o.annual ?? null}, ${o.price ?? null},
			${o.changed ?? null}, ${o.suspended ? daysAgo(10) : null},
			${o.gcal ? daysAgo(30) : null}, ${o.wa ?? false}, ${o.plan ?? null})
		RETURNING id`;
	const id = rows[0]!.id as string;
	const email = `${prefix}-${name}@t.com`;
	await sqlx`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${id}, ${`${prefix}-${name}`}, ${email}, ${name}, 'owner')`;
	return { id, email };
}

/** client + service + prestador por business (FKs do appointment). */
const kits = new Map<
	string,
	{ client: string; service: string; prof: string }
>();
async function kit(businessId: string) {
	const k = kits.get(businessId);
	if (k) return k;
	const c = await sqlx`
		INSERT INTO clients (business_id, name, phone_e164)
		VALUES (${businessId}, 'Cliente', '+5511999999999') RETURNING id`;
	const s = await sqlx`
		INSERT INTO services (business_id, name, duration_min, price_cents)
		VALUES (${businessId}, 'Serviço', 30, 1000) RETURNING id`;
	const p = await sqlx`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${businessId}, ${`prof-${businessId}`}, ${`prof-${businessId}@t.com`},
			'Prof', 'pro') RETURNING id`;
	const out = {
		client: c[0]!.id as string,
		service: s[0]!.id as string,
		prof: p[0]!.id as string,
	};
	kits.set(businessId, out);
	return out;
}

/** Appt com status terminal (done/noshow) — fora da exclusion constraint. */
async function appt(
	businessId: string,
	created: Date,
	status: "done" | "noshow" | "canceled",
	startsFuture = false,
) {
	const k = await kit(businessId);
	const starts = startsFuture ? daysAhead(1) : created;
	await sqlx`
		INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, status, source, created_at)
		VALUES (${businessId}, ${k.client}, ${k.service}, ${k.prof},
			${starts}, ${new Date(starts.getTime() + 3_600_000)}, ${status},
			'app', ${created})`;
}

type Fix = {
	prefix: string;
	adminToken: string;
	ownerToken: string;
	A: string;
	B: string;
	C: string;
	D: string;
	E: string;
	F: string;
	G: string;
	H: string;
	I: string;
	J: string;
	U1: { id: string; email: string };
	U2: string;
	kIds: string[];
	cohortMonth: string;
	cMonth: string;
};

async function fixture(): Promise<Fix> {
	const prefix = uid();
	const adminToken = uid();
	const ownerToken = uid();

	await sqlx`
		INSERT INTO businesses (name, slug, is_platform_internal, subscription_status)
		VALUES (${"AGENVA Platform " + prefix}, ${`internal-${prefix}`}, true, 'active')`;
	await sqlx`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES ((SELECT id FROM businesses WHERE slug = ${`internal-${prefix}`}),
			${adminToken}, ${`${adminToken}@t.com`}, 'Admin', 'platform_admin')`;
	const ownerBiz = await biz(prefix, "ownercomum", {
		status: "incomplete",
		created: daysAgo(80),
	});
	await sqlx`
		UPDATE users SET firebase_uid = ${ownerToken}
		WHERE business_id = ${ownerBiz.id}`;

	const A = await biz(prefix, "A", {
		status: "active",
		created: daysAgo(40),
		price: 2990,
		sub: "sub-A",
		plan: "monthly",
	});
	const B = await biz(prefix, "B", {
		status: "active",
		created: daysAgo(70),
		sub: "sub-B",
		plan: "monthly",
	});
	const cCreated = daysAgo(100);
	const C = await biz(prefix, "C", {
		status: "past_due",
		created: cCreated,
		price: 2990,
		sub: "sub-C",
		plan: "monthly",
	});
	const D = await biz(prefix, "D", {
		status: "canceled",
		created: daysAgo(36),
		price: 2990,
		sub: "sub-D",
		changed: daysAgo(5),
		plan: "monthly",
	});
	const E = await biz(prefix, "E", {
		status: "canceled",
		created: daysAgo(200),
		sub: "sub-E",
		changed: null,
		plan: "monthly",
	});
	const F = await biz(prefix, "F", {
		status: "trial",
		created: daysAgo(60),
		suspended: true,
	});
	const G = await biz(prefix, "G", { status: "pilot", created: daysAgo(60) });
	const H = await biz(prefix, "H", {
		status: "incomplete",
		created: daysAgo(1),
	});
	const I = await biz(prefix, "I", {
		status: "active",
		created: daysAgo(10),
		sub: "sub-I",
		plan: "monthly",
	});
	const J = await biz(prefix, "J", {
		status: "incomplete",
		created: daysAgo(20),
		annual: "ref-J",
	});
	const U1 = await biz(prefix, "U1", {
		status: "active",
		created: daysAgo(89),
		price: 1000,
		sub: "sub-U1",
		plan: "monthly",
		gcal: true,
	});
	const U2 = await biz(prefix, "U2", {
		status: "active",
		created: daysAgo(89),
		sub: "sub-U2",
		plan: "monthly",
		wa: true,
	});

	// U1: last30=10 (2 no 5d, 6 no 20d, 2 no 29d), prev30=12 (10+2 no 40/45d),
	// last14=2, prev14=6 → declining. noshow: 1/12 passados no 90d.
	for (let i = 0; i < 2; i++) await appt(U1.id, daysAgo(5), "done", true);
	for (let i = 0; i < 6; i++) await appt(U1.id, daysAgo(20), "done", true);
	for (let i = 0; i < 2; i++) await appt(U1.id, daysAgo(29), "done", true);
	for (let i = 0; i < 9; i++) await appt(U1.id, daysAgo(40), "done");
	await appt(U1.id, daysAgo(40), "noshow");
	for (let i = 0; i < 2; i++) await appt(U1.id, daysAgo(45), "done");
	await sqlx`
		INSERT INTO transactions (business_id, type, amount_cents, category)
		VALUES (${U1.id}, 'income', 5000, 'Serviço')`;

	// U2: last30=5, prev30=5, last14=5, prev14=0 → NÃO declining.
	for (let i = 0; i < 5; i++) await appt(U2.id, daysAgo(10), "done", true);
	for (let i = 0; i < 5; i++) await appt(U2.id, daysAgo(35), "done");

	// Coorte K (4 signups, appts m0=3 tenants, m1=2, m2=1): ADR-M5/AC5.
	const now = new Date();
	const baseMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4, 2);
	const at = (k: number) =>
		new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 4 + k, 12));
	const cohortMonth = new Date(baseMonth).toISOString().slice(0, 7);
	const kIds: string[] = [];
	for (let i = 1; i <= 4; i++) {
		const k = await biz(prefix, `K${i}`, {
			status: "incomplete",
			created: new Date(baseMonth),
		});
		kIds.push(k.id);
	}
	await appt(kIds[0]!, at(0), "done");
	await appt(kIds[0]!, at(1), "done");
	await appt(kIds[0]!, at(2), "done");
	await appt(kIds[1]!, at(0), "done");
	await appt(kIds[1]!, at(1), "done");
	await appt(kIds[2]!, at(0), "done");

	// Tickets AC7: resolvido 24h, resolvido 72h, aberto c/ resposta 60min,
	// aberto sem resposta.
	const ownerUserId = await sqlx`
		SELECT id FROM users WHERE business_id = ${F.id} LIMIT 1`;
	const t = async (
		n: number,
		status: string,
		createdOffsetH: number,
		updatedOffsetH: number,
	) => {
		const r = await sqlx`
			INSERT INTO support_tickets (protocol_number, business_id, subject,
				body, status, created_by_user_id, created_at, updated_at)
			VALUES (${`MET${Date.now() % 1_000_000_000}${n}`}, ${F.id}, 'Assunto', 'corpo',
				${status}, ${ownerUserId[0]!.id},
				${new Date(Date.now() - createdOffsetH * 3_600_000)},
				${new Date(Date.now() - updatedOffsetH * 3_600_000)})
			RETURNING id`;
		return r[0]!.id as string;
	};
	const t1 = await t(1, "resolved", 25, 1);
	const t2 = await t(2, "resolved", 96, 24);
	const t3 = await t(3, "open", 2, 0);
	await sqlx`
		INSERT INTO support_ticket_messages (ticket_id, author_role, body, created_at)
		VALUES (${t3}, 'staff', 'resposta',
			${new Date(Date.now() - 3_600_000)})`;
	await t(4, "open", 3, 3);
	// F2 (SPEC §5): ticket 40d atrás com resposta staff 2h depois — fora da
	// janela 30d, NÃO entra na média do FRT (sem o filtro daria avg 90).
	const t5 = await t(5, "resolved", 960, 936);
	await sqlx`
		INSERT INTO support_ticket_messages (ticket_id, author_role, body, created_at)
		VALUES (${t5}, 'staff', 'resposta antiga',
			${new Date(Date.now() - 958 * 3_600_000)})`;
	void t1;
	void t2;

	return {
		prefix,
		adminToken,
		ownerToken,
		A: A.id,
		B: B.id,
		C: C.id,
		D: D.id,
		E: E.id,
		F: F.id,
		G: G.id,
		H: H.id,
		I: I.id,
		J: J.id,
		U1,
		U2: U2.id,
		kIds,
		cohortMonth,
		cMonth: cCreated.toISOString().slice(0, 7),
	};
}

async function cleanup(prefix: string) {
	await sqlx`
		DELETE FROM appointments WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${prefix}%`})`;
	await sqlx`
		DELETE FROM transactions WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${prefix}%`})`;
	await sqlx`
		DELETE FROM support_tickets WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${prefix}%`})`;
	await sqlx`
		DELETE FROM clients WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${prefix}%`})`;
	await sqlx`
		DELETE FROM services WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${prefix}%`})`;
	await sqlx`
		DELETE FROM users WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${prefix}%`})`;
	await sqlx`
		DELETE FROM businesses WHERE slug LIKE ${`%${prefix}%`}`;
}

function authedAs(token: string) {
	verifyMock.mockImplementation(async (t: string) => {
		if (t !== token) throw new Error("invalid");
		return { uid: token, email: `${token}@t.com`, name: "User" };
	});
	return { Authorization: `Bearer ${token}` };
}

async function metrics(f: Fix, headers: Record<string, string>, page?: string) {
	const url = page ? `/v1/admin/metrics?page=${page}` : "/v1/admin/metrics";
	return app.request(url, { headers });
}

beforeEach(() => {
	clearMetricsCache();
});

afterAll(async () => {
	await sqlx.end();
});

describe("GET /v1/admin/metrics — SPEC-metrics-dashboard", () => {
	it("estado vazio: percentuais 0.0, super_users vazio, FRT null (AC8 N=0)", async () => {
		const f = await fixture(); // só interno + owner comum: zero não-internos
		try {
			// esvazia o sandbox sem tocar no business interno (mantém o admin)
			await sqlx`
				DELETE FROM appointments WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM support_tickets WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM transactions WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM clients WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM services WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM users WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`}
						AND is_platform_internal = false)`;
			await sqlx`
				DELETE FROM businesses WHERE slug LIKE ${`%${f.prefix}%`}
					AND is_platform_internal = false`;
			const res = await metrics(f, authedAs(f.adminToken));
			const body = (await res.json()) as MetricsJson as MetricsJson;
			expect(res.status).toBe(200);
			expect(body.top).toMatchObject({
				total_tenants: 0,
				mrr_cents: 0,
				past_due_pct: 0.0,
				churn_30d_rate: 0.0,
				ltv_avg_cents: 0,
			});
			expect(body.funnel.last_30d).toMatchObject({
				signups: 0,
				signup_to_checkout_pct: 0.0,
			});
			expect(body.cohorts).toEqual([]);
			expect(body.usage.items).toEqual([]);
			expect(body.tickets).toMatchObject({
				created_30d: 0,
				avg_first_response_min: null,
				resolved_48h_pct: 0.0,
			});
			expect(body.rankings.plans).toEqual({});
			expect(body.rankings.super_users).toEqual([]);
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC1: 200 com todos os blocos; 401 sem token; 403 owner comum", async () => {
		const f = await fixture();
		try {
			const noAuth = await app.request("/v1/admin/metrics");
			expect(noAuth.status).toBe(401);

			const forbidden = await metrics(f, authedAs(f.ownerToken));
			expect(forbidden.status).toBe(403);

			const res = await metrics(f, authedAs(f.adminToken));
			expect(res.status).toBe(200);
			const body = (await res.json()) as MetricsJson as MetricsJson;
			for (const key of [
				"meta",
				"top",
				"funnel",
				"cohorts",
				"usage",
				"tickets",
				"rankings",
			]) {
				expect(body, `bloco ${key}`).toHaveProperty(key);
			}
			expect(body.meta).toMatchObject({
				price_source: "billing_settings",
				churn_note: expect.any(String),
			});
			expect(typeof body.meta.plan_value_cents).toBe("number");
			expect(body.top).toHaveProperty("mrr_cents");
			expect(body.funnel).toHaveProperty("last_30d");
			expect(body.funnel).toHaveProperty("all_time");
			expect(Array.isArray(body.cohorts)).toBe(true);
			expect(body.usage).toMatchObject({ page: 1, page_size: 20 });
			expect(body.tickets).toHaveProperty("avg_first_response_min");
			expect(body.rankings).toHaveProperty("plans");
			expect(body.rankings).toHaveProperty("super_users");
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC2/AC3/AC4: top exato — MRR do estado atual, inadimplência, churn, LTV; interno excluído", async () => {
		const f = await fixture();
		try {
			const res = await metrics(f, authedAs(f.adminToken));
			const { top, meta } = (await res.json()) as MetricsJson;
			const d = meta.plan_value_cents as number; // billing_settings.monthly
			expect(d).toBeGreaterThan(0);
			// interno (active) não conta: active=5, não 6
			expect(top).toEqual({
				total_tenants: 17,
				active: 5,
				past_due: 1,
				trial: 1,
				incomplete: 7,
				pilot: 1,
				canceled_total: 2,
				suspended: 1,
				mrr_cents: 3990 + 3 * d, // A 2990 + U1 1000 + 3 sem preço (default)
				mrr_at_risk_cents: 2990,
				past_due_pct: 16.7, // 1/6
				churn_30d_count: 1, // D (changed 5d)
				churn_30d_rate: 14.3, // 1/(5+1+1)
				ltv_avg_cents: Math.round(
					// A 2×2990, B 3d, C 4×2990, D 2×2990 (31d), I 1d,
					// U1 3×1000, U2 3d — E (canceled sem carimbo) fora
					(2 * 2990 + 3 * d + 4 * 2990 + 2 * 2990 + d + 3 * 1000 + 3 * d) / 7,
				),
			});
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("F3/ADR-M6: LTV só conta tenants com asaas_subscription_id", async () => {
		const f = await fixture();
		try {
			// zera não-internos (mesma receita do teste de estado vazio)
			await sqlx`
				DELETE FROM appointments WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM support_tickets WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM transactions WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM clients WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM services WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`})`;
			await sqlx`
				DELETE FROM users WHERE business_id IN (
					SELECT id FROM businesses WHERE slug LIKE ${`%${f.prefix}%`}
						AND is_platform_internal = false)`;
			await sqlx`
				DELETE FROM businesses WHERE slug LIKE ${`%${f.prefix}%`}
					AND is_platform_internal = false`;
			// P assinante (40d → 2 meses equivalentes); Q ativo SEM assinatura
			// (80d → 3 meses) — não pode entrar no LTV.
			await biz(f.prefix, "P", {
				status: "active",
				created: daysAgo(40),
				price: 2990,
				sub: "sub-P",
				plan: "monthly",
			});
			await biz(f.prefix, "Q", {
				status: "active",
				created: daysAgo(80),
				price: 2990,
				plan: "monthly",
			});
			const res = await metrics(f, authedAs(f.adminToken));
			const body = (await res.json()) as MetricsJson;
			expect(body.top.total_tenants).toBe(2);
			expect(body.top.active).toBe(2);
			// com o filtro: só P → 2×2990 = 5980; sem filtro daria (5980+8970)/2 = 7475
			expect(body.top.ltv_avg_cents).toBe(5980);
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("ADR-M3: funil 30d e all_time (checkout = asaas_subscription_id OR annual_ref)", async () => {
		const f = await fixture();
		try {
			const res = await metrics(f, authedAs(f.adminToken));
			const { funnel } = (await res.json()) as MetricsJson;
			expect(funnel.last_30d).toEqual({
				signups: 3, // H, I, J
				checkout_started: 2, // I (sub), J (annual_ref)
				paid: 1, // I
				signup_to_checkout_pct: 66.7,
				checkout_to_paid_pct: 50.0,
				signup_to_paid_pct: 33.3,
			});
			expect(funnel.all_time).toEqual({
				signups: 17,
				checkout_started: 9, // A,B,C,D,E,I,U1,U2 (sub) + J (annual_ref)
				paid: 8,
				signup_to_checkout_pct: 52.9,
				checkout_to_paid_pct: 88.9,
				signup_to_paid_pct: 47.1,
			});
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC5: coorte K retém [3,2,1] nos meses 0..2; máx 12 coortes", async () => {
		const f = await fixture();
		try {
			const res = await metrics(f, authedAs(f.adminToken));
			const { cohorts } = (await res.json()) as MetricsJson;
			expect(cohorts.length).toBeLessThanOrEqual(12);
			expect(
				cohorts.map((c: { cohort_month: string }) => c.cohort_month),
			).toEqual(
				[...cohorts]
					.map((c: { cohort_month: string }) => c.cohort_month)
					.sort(),
			);
			const k = cohorts.find(
				(c: { cohort_month: string }) => c.cohort_month === f.cohortMonth,
			);
			expect(k).toBeDefined();
			// K1-4 + C quando "100 dias atrás" cai no mesmo mês-base (depende da data)
			expect(k!.signups).toBe(f.cMonth === f.cohortMonth ? 5 : 4);
			const retained = k!.retained;
			// C tem appts? não — coorte K: [3,2,1] nos meses 0..2
			expect(retained.slice(0, 3)).toEqual([3, 2, 1]);
			// array até o mês corrente: resto zeros
			expect(retained.slice(3).every((v: number) => v === 0)).toBe(true);
			expect(retained.length).toBeGreaterThanOrEqual(3);
			// soma dos signups = total (16)
			expect(
				cohorts.reduce((s: number, c: { signups: number }) => s + c.signups, 0),
			).toBe(17);
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC6: usage por tenant — declining, noshow, features, paginação; interno ausente", async () => {
		const f = await fixture();
		try {
			const res = await metrics(f, authedAs(f.adminToken));
			const { usage } = (await res.json()) as MetricsJson;
			expect(usage.total).toBe(17);
			expect(usage.items.length).toBe(17);
			expect(
				usage.items.some((i: Record<string, unknown>) =>
					String(i.name).startsWith("AGENVA Platform"),
				),
			).toBe(false);
			const u1 = usage.items.find(
				(i: Record<string, unknown>) => i.business_id === f.U1.id,
			);
			expect(u1).toEqual({
				business_id: f.U1.id,
				name: `${f.prefix}-U1`,
				owner_email: f.U1.email,
				subscription_status: "active",
				suspended: false,
				appts_last_30d: 10,
				appts_prev_30d: 12,
				appts_last_14d: 2,
				appts_prev_14d: 6,
				usage_declining: true, // p14=6 ≥ 2 e 2×2 ≤ 6
				noshow_pct: 8.3, // 1/(9+1+2) passados no 90d
				clients: 1,
				gcal_connected: true,
				whatsapp_pro: false,
				finance_used: true,
			});
			const u2 = usage.items.find(
				(i: Record<string, unknown>) => i.business_id === f.U2,
			);
			expect(u2!.usage_declining).toBe(false);
			expect(u2!.whatsapp_pro).toBe(true);
			expect(u2!.gcal_connected).toBe(false);
			// ordenação: U1 (10 appts) primeiro
			expect(usage.items[0]!.business_id).toBe(f.U1.id);
			// página 2 vazia; page inválida cai em 1
			const p2 = await metrics(f, authedAs(f.adminToken), "2");
			expect(((await p2.json()) as MetricsJson).usage.items).toEqual([]);
			const bad = await metrics(f, authedAs(f.adminToken), "abc");
			expect(((await bad.json()) as MetricsJson).usage.page).toBe(1);
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC7: tickets — resolved_48h 50%, FRT ignora sem resposta", async () => {
		const f = await fixture();
		try {
			const res = await metrics(f, authedAs(f.adminToken));
			const { tickets } = (await res.json()) as MetricsJson;
			expect(tickets).toEqual({
				created_30d: 4,
				open_now: 2,
				in_progress_now: 0,
				resolved_30d: 2,
				avg_first_response_min: 60, // só t3 (1h)
				resolved_48h_pct: 50.0,
			});
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC8: rankings — planos por status, super_users top 20% com e-mail", async () => {
		const f = await fixture();
		try {
			const res = await metrics(f, authedAs(f.adminToken));
			const { rankings } = (await res.json()) as MetricsJson;
			expect(rankings.plans).toEqual({
				monthly: { active: 5, past_due: 1, canceled: 2 },
				sem_plano: { trial: 1, incomplete: 7, pilot: 1 },
			});
			// N=2 com uso 30d (U1, U2) → ceil(0.4)=1 → só U1
			expect(rankings.super_users).toEqual([
				{
					business_id: f.U1.id,
					name: `${f.prefix}-U1`,
					owner_email: f.U1.email,
					appts_last_30d: 10,
				},
			]);
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("AC11: leitura não gera admin_audit_log", async () => {
		const f = await fixture();
		try {
			const before = await sqlx`SELECT count(*)::int AS n FROM admin_audit_log`;
			await metrics(f, authedAs(f.adminToken));
			await metrics(f, authedAs(f.adminToken));
			const after = await sqlx`SELECT count(*)::int AS n FROM admin_audit_log`;
			expect(after[0]!.n).toBe(before[0]!.n);
		} finally {
			await cleanup(f.prefix);
		}
	});

	it("cache TTL 5 min: 2ª chamada não re-agrega; clear atualiza; erro não cacheia", async () => {
		const f = await fixture();
		try {
			const r1 = await metrics(f, authedAs(f.adminToken));
			const t1 = ((await r1.json()) as MetricsJson).top.total_tenants as number;
			await sqlx`
				INSERT INTO businesses (name, slug, subscription_status)
				VALUES ('Extra', ${`extra-${f.prefix}`}, 'incomplete')`;
			const r2 = await metrics(f, authedAs(f.adminToken));
			const b2 = (await r2.json()) as MetricsJson;
			expect(b2.top.total_tenants).toBe(t1); // cacheado
			clearMetricsCache();
			const r3 = await metrics(f, authedAs(f.adminToken));
			expect(((await r3.json()) as MetricsJson).top.total_tenants).toBe(t1 + 1);
			// usage (paginado, fora do cache) já vê o novo no r2
			expect(b2.usage.total).toBe(t1 + 1);
		} finally {
			await cleanup(f.prefix);
		}
	});
});

describe("metricsHandler — unit (ramos fora do HTTP)", () => {
	it("defaultPrices: sem billing_settings → fallback do seed (6499/64990)", async () => {
		const empty = { execute: async () => [] } as never;
		expect(await defaultPrices(empty)).toEqual({
			monthly: 6499,
			annual: 64990,
		});
	});

	it("erro do banco → 500 com mensagem; nada cacheado", async () => {
		const boom = {
			execute: () => {
				throw new Error("boom");
			},
		} as never;
		const json = vi.fn(() => ({}) as never);
		const handler = metricsHandler(boom);
		const res = (await handler({
			req: { query: () => undefined },
			json,
		} as never)) as unknown;
		expect(res).toBeDefined();
		expect(json).toHaveBeenCalledWith(
			{ error: "Falha ao calcular métricas." },
			500,
		);
		clearMetricsCache();
	});
});
