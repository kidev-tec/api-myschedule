/**
 * 0044 — retenção via POST /v1/internal/billing-daily (RF-R3):
 * triggers trial/inactive/churn, idempotência, opt-in, ref novo.
 * Asaas desligado (roda mesmo sem ASAAS_API_KEY).
 */
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
const sendEmailMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({
		verifyIdToken: verifyMock,
		deleteUser: vi.fn(async () => {}),
	}),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));
vi.mock("../../src/services/email.js", () => ({
	sendEmail: sendEmailMock,
}));

import { createApp } from "../../src/app.js";
import { sendRetentionNotices } from "../../src/services/retention.js";

const DATABASE_URL = process.env.TEST_DATABASE_URL as string;
const sql = postgres(DATABASE_URL);
const app = createApp({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

vi.stubEnv("INTERNAL_KEY", "kret");
vi.stubEnv("RESEND_API_KEY", "");
vi.stubEnv("ASAAS_API_KEY", "");

const RUN = `retencao-${Date.now()}`;
let seq = 0;
const day = (n: number) => new Date(Date.now() + n * 86_400_000);

type Biz = { id: string; owner: string };

/** Conta direto no banco (sem /auth/sync: seed minimalista). */
async function account(
	fields: Record<string, unknown> = {},
	userName = "Pro Ret",
): Promise<Biz> {
	const token = `${RUN}-${seq++}`;
	const row = {
		name: token,
		slug: token,
		subscription_status: "incomplete",
		...fields,
	};
	const [biz] = await sql`INSERT INTO businesses ${sql(row)} RETURNING id`;
	const id = (biz as { id: string }).id;
	const [u] =
		await sql`INSERT INTO users (business_id, firebase_uid, email, name)
		VALUES (${id}, ${token}, ${`${token}@t.com`}, ${userName}) RETURNING id`;
	return { id, owner: (u as { id: string }).id };
}

/** Appt com created_at explícito (churn conta por created_at, source≠block). */
async function appt(bizId: string, createdAt: Date) {
	const [svc] =
		await sql`INSERT INTO services (business_id, name, duration_min, price_cents)
		VALUES (${bizId}, 'Corte', 30, 5000) RETURNING id`;
	const [cli] = await sql`INSERT INTO clients (business_id, name, phone_e164)
		VALUES (${bizId}, 'Cliente', '+5511999999999') RETURNING id`;
	const [usr] =
		await sql`SELECT id FROM users WHERE business_id = ${bizId} LIMIT 1`;
	await sql`INSERT INTO appointments (business_id, client_id, service_id, user_id,
		starts_at, ends_at, occupied_until, created_at, source)
		VALUES (${bizId}, ${(cli as { id: string }).id}, ${(svc as { id: string }).id},
		${(usr as { id: string }).id}, ${createdAt}, ${new Date(createdAt.getTime() + 30 * 60_000)},
		${new Date(createdAt.getTime() + 30 * 60_000)}, ${createdAt}, 'app')`;
}

async function daily(): Promise<{
	checked: number;
	retention: { trial: number; inactive: number; churn: number };
}> {
	return (
		await app.request("/v1/internal/billing-daily", {
			method: "POST",
			headers: { "x-internal-key": "kret" },
		})
	).json() as never;
}

// isola: o job varre TODOS os businesses — fora deste teste ninguém é alvo
beforeEach(async () => {
	await sql`UPDATE businesses SET subscription_status = 'incomplete',
		trial_ends_at = NULL, paid_until = NULL
		WHERE slug NOT LIKE ${`${RUN}%`}`;
	await sql`UPDATE users SET retention_opt_in = false
		WHERE business_id NOT IN (SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`})`;
});

afterAll(async () => {
	const ids = await sql`SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`}`;
	if (ids.length > 0) {
		await sql`DELETE FROM appointments WHERE business_id IN (SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`})`;
		await sql`DELETE FROM services WHERE business_id IN (SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`})`;
		await sql`DELETE FROM clients WHERE business_id IN (SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`})`;
	}
	await sql`DELETE FROM users WHERE firebase_uid LIKE ${`${RUN}%`}`;
	await sql`DELETE FROM businesses WHERE slug LIKE ${`${RUN}%`}`;
	await sql.end();
});

describe("POST /v1/internal/billing-daily — bloco retention", () => {
	it("retorna o bloco retention {trial, inactive, churn}", async () => {
		await account();
		const body = await daily();
		expect(body).toMatchObject({
			checked: 0,
			retention: { trial: 0, inactive: 0, churn: 0 },
		});
	});
});

describe("trial D-3/D-1/D+1 (AC3)", () => {
	it("hoje+3 → step 3; hoje+1 → step 1; hoje−1 → step −1; sem trial_ends_at → 0", async () => {
		await account(
			{ subscription_status: "pilot", trial_ends_at: day(3) },
			"Dona & Cia <Me>",
		);
		await account({ subscription_status: "pilot", trial_ends_at: day(1) });
		await account({ subscription_status: "pilot", trial_ends_at: day(-1) });
		await account({ subscription_status: "pilot", trial_ends_at: day(5) }); // fora da janela
		const noTrial = await account({ subscription_status: "pilot" });
		const first = await daily();
		expect(first.retention).toMatchObject({ trial: 3 });
		const rows = await sql`SELECT kind, ref, step FROM retention_notices
			WHERE business_id IN (SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`})
			AND business_id <> ${noTrial.id} ORDER BY step`;
		expect(rows.map((r) => r.step)).toEqual([-1, 1, 3]);
		expect(rows.every((r) => (r as { kind: string }).kind === "trial")).toBe(
			true,
		);
		// 2ª execução imediata → 0 (insert-before-send)
		const second = await daily();
		expect(second.retention).toMatchObject({ trial: 0 });
	});

	it("grava notify type 'retention' na central in-app", async () => {
		const biz = await account({
			subscription_status: "pilot",
			trial_ends_at: day(3),
		});
		await daily();
		const [n] = await sql`SELECT type, title FROM notifications
			WHERE user_id = ${biz.owner}`;
		expect((n as { type: string }).type).toBe("retention");
		expect((n as { title: string }).title).toBe(
			"sua degustação acaba em 3 dias",
		);
	});

	it("business sem usuário → nada é enviado nem carimbado", async () => {
		const [biz] =
			await sql`INSERT INTO businesses (name, slug, subscription_status, trial_ends_at)
			VALUES (${`${RUN}-orphan`}, ${`${RUN}-orphan`}, 'pilot', ${day(3)}) RETURNING id`;
		const body = await daily();
		expect(body.retention).toMatchObject({ trial: 0 });
		expect(
			(
				await sql`SELECT 1 FROM retention_notices WHERE business_id = ${(biz as { id: string }).id}`
			).length,
		).toBe(0);
	});
});

describe("inactive 7/14/30d (AC4)", () => {
	it("opt_in=true e 7 dias sem appt → step 7; opt_in=false → nada", async () => {
		const on = await account({ subscription_status: "active" });
		await sql`UPDATE businesses SET created_at = ${day(-7)} WHERE id = ${on.id}`;
		await sql`UPDATE users SET retention_opt_in = true WHERE id = ${on.owner}`;
		await account({ subscription_status: "active" }); // opt_in default false
		const body = await daily();
		expect(body.retention).toMatchObject({ inactive: 1 });
		const [row] = await sql`SELECT kind, ref, step FROM retention_notices
			WHERE business_id = ${on.id}`;
		expect((row as { step: number }).step).toBe(7);
	});

	it("35 dias → steps 7, 14 e 30 na mesma run", async () => {
		const biz = await account({ subscription_status: "active" });
		await sql`UPDATE businesses SET created_at = ${day(-35)} WHERE id = ${biz.id}`;
		await sql`UPDATE users SET retention_opt_in = true WHERE id = ${biz.owner}`;
		const body = await daily();
		expect(body.retention).toMatchObject({ inactive: 3 });
	});

	it("ref novo reinicia a série (novo appt muda o ref)", async () => {
		const biz = await account({ subscription_status: "active" });
		await sql`UPDATE businesses SET created_at = ${day(-9)} WHERE id = ${biz.id}`;
		await sql`UPDATE users SET retention_opt_in = true WHERE id = ${biz.owner}`;
		await sql`UPDATE users SET created_at = ${day(-9)} WHERE id = ${biz.owner}`;
		// 1ª: last_activity = businesses.created_at (9d) → step 7
		await daily();
		// usuário volta a usar 7 dias atrás → ref muda → step 7 de novo
		await appt(biz.id, day(-7));
		const body = await daily();
		expect(body.retention).toMatchObject({ inactive: 1 });
		const rows = await sql`SELECT ref, step FROM retention_notices
			WHERE business_id = ${biz.id} AND kind = 'inactive'`;
		expect(rows).toHaveLength(2);
	});

	it("appt com source='block' não conta como atividade", async () => {
		const biz = await account({ subscription_status: "active" });
		await sql`UPDATE businesses SET created_at = ${day(-8)} WHERE id = ${biz.id}`;
		await sql`UPDATE users SET retention_opt_in = true WHERE id = ${biz.owner}`;
		// appt ontem, mas block
		const [svc] =
			await sql`INSERT INTO services (business_id, name, duration_min, price_cents)
			VALUES (${biz.id}, 'Corte', 30, 5000) RETURNING id`;
		const [cli] = await sql`INSERT INTO clients (business_id, name, phone_e164)
			VALUES (${biz.id}, 'Cliente', '+5511999999999') RETURNING id`;
		const [usr] =
			await sql`SELECT id FROM users WHERE business_id = ${biz.id} LIMIT 1`;
		await sql`INSERT INTO appointments (business_id, client_id, service_id, user_id,
			starts_at, ends_at, occupied_until, created_at, source)
			VALUES (${biz.id}, ${(cli as { id: string }).id}, ${(svc as { id: string }).id},
			${(usr as { id: string }).id}, ${day(-1)}, ${new Date(day(-1).getTime() + 30 * 60_000)},
			${new Date(day(-1).getTime() + 30 * 60_000)}, ${day(-1)}, 'block')`;

		const body = await daily();
		// last_activity cai no created_at (8d) → só step 7
		expect(body.retention).toMatchObject({ inactive: 1 });
	});

	it("pilot com trial vencido não recebe inactive (sem acesso)", async () => {
		const biz = await account({
			subscription_status: "pilot",
			trial_ends_at: day(-2),
		});
		await sql`UPDATE businesses SET created_at = ${day(-9)} WHERE id = ${biz.id}`;
		await sql`UPDATE users SET retention_opt_in = true WHERE id = ${biz.owner}`;
		const body = await daily();
		expect(body.retention).toMatchObject({ inactive: 0 });
	});
});

describe("churn 1×/mês (AC5)", () => {
	it("active com prev_14d=4, last_14d=1 → 1; 2ª run no mês → 0; piso prev=1 → 0", async () => {
		const down = await account({ subscription_status: "active" });
		for (const d of [-20, -19, -18, -17]) await appt(down.id, day(d));
		await appt(down.id, day(-5)); // last_14d = 1
		const floor = await account({ subscription_status: "active" });
		await appt(floor.id, day(-20)); // prev_14d = 1 (abaixo do piso)
		const first = await daily();
		expect(first.retention).toMatchObject({ churn: 1 });
		const second = await daily();
		expect(second.retention).toMatchObject({ churn: 0 });
		const [row] = await sql`SELECT kind, ref, step FROM retention_notices
			WHERE business_id = ${down.id}`;
		const month = new Date(Date.now() - 3 * 3_600_000)
			.toISOString()
			.slice(0, 7);
		expect(row).toMatchObject({ kind: "churn", ref: month, step: 0 });
		expect(
			await sql`SELECT 1 FROM retention_notices WHERE business_id = ${floor.id}`,
		).toHaveLength(0);
	});
});

describe("fail-close RF-R6/AC6: INTERNAL_KEY ausente + RESEND presente", () => {
	beforeEach(() => {
		sendEmailMock.mockClear();
		delete process.env.INTERNAL_KEY; // nullish: cobre o ramo ?? "" do fonte
		vi.stubEnv("RESEND_API_KEY", "re_test");
	});
	afterEach(() => {
		vi.stubEnv("INTERNAL_KEY", "kret");
		vi.stubEnv("RESEND_API_KEY", "");
	});

	it("inactive: notify gravado, e-mail NÃO enviado (unsubscribe 1-click impossível)", async () => {
		const biz = await account({ subscription_status: "active" });
		await sql`UPDATE businesses SET created_at = ${day(-8)} WHERE id = ${biz.id}`;
		await sql`UPDATE users SET retention_opt_in = true WHERE id = ${biz.owner}`;
		// service direto: com INTERNAL_KEY vazio a rota /internal nem autentica
		const counts = await sendRetentionNotices(DATABASE_URL);
		expect(counts.inactive).toBe(1);
		expect(sendEmailMock).not.toHaveBeenCalled();
		const [n] =
			await sql`SELECT 1 FROM notifications WHERE user_id = ${biz.owner}`;
		expect(n).toBeTruthy();
	});

	it("churn idem: sem e-mail, notice carimbado e notify gravado", async () => {
		const biz = await account({ subscription_status: "active" });
		for (const d of [-20, -19, -18, -17]) await appt(biz.id, day(d));
		await appt(biz.id, day(-5));
		const counts = await sendRetentionNotices(DATABASE_URL);
		expect(counts.churn).toBe(1);
		expect(sendEmailMock).not.toHaveBeenCalled();
		const [n] =
			await sql`SELECT 1 FROM notifications WHERE user_id = ${biz.owner}`;
		expect(n).toBeTruthy();
	});

	it("trial (transacional, sem unsubscribe) continua saindo por e-mail", async () => {
		await account({
			subscription_status: "pilot",
			trial_ends_at: day(3),
		});
		const counts = await sendRetentionNotices(DATABASE_URL);
		expect(counts.trial).toBe(1);
		expect(sendEmailMock).toHaveBeenCalledTimes(1);
		const payload = sendEmailMock.mock.calls[0]?.[0] as { html: string };
		expect(payload.html).not.toContain("email-pref");
	});
});
