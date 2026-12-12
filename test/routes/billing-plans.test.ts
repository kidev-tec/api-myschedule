/**
 * Planos e preços (0040): painel, preços públicos, checkout anual,
 * pagamentos, conferência diária e avisos. Asaas sempre simulado.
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
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({
		verifyIdToken: verifyMock,
		deleteUser: vi.fn(async () => {}),
	}),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { createApp } from "../../src/app.js";

const DATABASE_URL = process.env.TEST_DATABASE_URL as string;
const sql = postgres(DATABASE_URL);
const app = createApp({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

verifyMock.mockImplementation(async (t: string) => ({
	uid: t,
	email: `${t}@t.com`,
	name: "Plano Teste",
}));

type Json = Record<string, unknown>;
type Asaas = (path: string, method: string, body: Json) => unknown;

/** Respostas do Asaas por caminho; null = 404, Error = fora do ar. */
let asaas: Asaas = () => new Error("chamada inesperada");
const calls: { path: string; method: string; body: Json }[] = [];
vi.stubGlobal(
	"fetch",
	vi.fn(async (url: string, init: RequestInit = {}) => {
		const path = String(url).replace("https://asaas.test/v3", "");
		const method = init.method ?? "GET";
		const body = init.body ? JSON.parse(init.body as string) : {};
		calls.push({ path, method, body });
		const out = asaas(path, method, body);
		if (out instanceof Error) return new Response("x", { status: 500 });
		return out === null
			? new Response("{}", { status: 404 })
			: new Response(JSON.stringify(out));
	}),
);

const RUN = `plano-${Date.now()}`;
let seq = 0;
const PROMO_SEED = "00000000-0000-4000-8000-000000000040";

function req(token: string, method: string, path: string, body?: unknown) {
	return app.request(path, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

/** Conta nova com os campos dados; devolve token (= uid), id e cliente Asaas. */
async function account(fields: Json = {}) {
	const token = `${RUN}-${seq++}`;
	const row = {
		name: token,
		slug: token,
		subscription_status: "incomplete",
		asaas_customer_id: `cus-${token}`,
		...fields,
	};
	const [biz] = await sql`INSERT INTO businesses ${sql(row)} RETURNING id`;
	const id = (biz as { id: string }).id;
	await sql`INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${id}, ${token}, ${`${token}@t.com`}, 'Ana & Cia', 'owner')`;
	return { token, id, customer: `cus-${token}` };
}

async function bizRow(id: string): Promise<Json> {
	const [row] = await sql`SELECT * FROM businesses WHERE id = ${id}`;
	return row as Json;
}
const day = (n: number) => new Date(Date.now() + n * 86_400_000);
const brDay = (at: unknown) =>
	new Date((at as Date).getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

async function hook(event: string, payload: Json) {
	const res = await app.request("/webhooks/asaas", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"asaas-access-token": "wh",
		},
		body: JSON.stringify({ event, ...payload }),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as Json;
}
const pay = (event: string, payment: Json) => hook(event, { payment });

const checkout = (token: string, body: Json = {}) =>
	req(token, "POST", "/v1/billing/checkout", {
		cpf_cnpj: "20447670824",
		...body,
	});
const daily = (key = "ik") =>
	app.request("/v1/internal/billing-daily", {
		method: "POST",
		headers: { "x-internal-key": key },
	});

let admin: Awaited<ReturnType<typeof account>>;

async function resetPrices() {
	await sql`DELETE FROM billing_promotions WHERE id <> ${PROMO_SEED}`;
	await sql`UPDATE billing_promotions SET enabled = true, ends_at = NULL WHERE id = ${PROMO_SEED}`;
	await sql`UPDATE billing_settings SET monthly_cents = 6499, annual_cents = 64990, installment_rates = '{}'::jsonb`;
}

beforeEach(async () => {
	vi.stubEnv("ASAAS_API_KEY", "k");
	vi.stubEnv("ASAAS_BASE_URL", "https://asaas.test");
	vi.stubEnv("ASAAS_WEBHOOK_TOKEN", "wh");
	vi.stubEnv("INTERNAL_KEY", "ik");
	vi.stubEnv("RESEND_API_KEY", "");
	calls.length = 0;
	asaas = () => new Error("chamada inesperada");
	await resetPrices();
	admin = await account({ is_platform_internal: true });
	await sql`UPDATE users SET role = 'platform_admin' WHERE firebase_uid = ${admin.token}`;
});

afterEach(async () => {
	vi.unstubAllEnvs();
	const mine = sql`SELECT id FROM businesses WHERE slug LIKE ${`${RUN}%`}`;
	await sql`DELETE FROM notifications WHERE business_id IN (${mine})`;
	await sql`DELETE FROM users WHERE firebase_uid LIKE ${`${RUN}%`}`;
	await sql`DELETE FROM businesses WHERE slug LIKE ${`${RUN}%`}`;
});

afterAll(async () => {
	await resetPrices();
	await sql.end();
});

const PROMO = {
	name: "Natal",
	message: "Oferta de Natal",
	monthly_cents: 4990,
	annual_cents: 49990,
	monthly_cycles: 3,
	starts_at: day(10).toISOString(),
	ends_at: day(20).toISOString(),
	enabled: true,
};
const promoOff = () =>
	sql`UPDATE billing_promotions SET enabled = false WHERE id = ${PROMO_SEED}`;

describe("GET /v1/plans", () => {
	it("público: começa com o preço de hoje e o site pode ler", async () => {
		const res = await app.request("/v1/plans", {
			headers: { Origin: "https://agenva.app.br" },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		expect(await res.json()).toMatchObject({
			monthly: { price_cents: 2990, regular_cents: 6499 },
			annual: { price_cents: 64990, installments: [] },
			promotion: {
				message: "Preço promocional de lançamento — por tempo limitado",
			},
		});
	});
});

describe("painel: planos e preços", () => {
	const patch = (body: unknown, path = "/settings") =>
		req(admin.token, "PATCH", `/v1/admin/billing${path}`, body);
	const post = (body: unknown) =>
		req(admin.token, "POST", "/v1/admin/billing/promotions", body);

	it("só o administrador acessa", async () => {
		const { token } = await account();
		expect((await req(token, "GET", "/v1/admin/billing")).status).toBe(403);
	});

	it("mostra preços, promoções e o que vale agora", async () => {
		const res = await req(admin.token, "GET", "/v1/admin/billing");
		expect(await res.json()).toMatchObject({
			settings: { monthly_cents: 6499, annual_cents: 64990 },
			promotions: [{ name: "Lançamento", status: "active", ends_at: null }],
			current: { monthly: { price_cents: 2990 } },
		});
	});

	it("muda os preços padrão e registra na auditoria", async () => {
		const res = await patch({
			monthly_cents: 7000,
			annual_cents: 70000,
			installment_rates: { "12": 1250 },
		});
		expect(res.status).toBe(200);
		const plans = (await (await app.request("/v1/plans")).json()) as Json;
		expect(plans).toMatchObject({
			monthly: { regular_cents: 7000 },
			annual: {
				price_cents: 70000,
				installments: [
					{ count: 12, installment_cents: 6563, total_cents: 78756 },
				],
			},
		});
		const [log] = await sql`SELECT what, metadata FROM admin_audit_log
			WHERE who_user_id = (SELECT id FROM users WHERE firebase_uid = ${admin.token})`;
		expect(log).toMatchObject({
			what: "billing.settings_changed",
			metadata: { previous: { monthly_cents: 6499 } },
		});
		// só um campo: os outros ficam
		expect((await patch({ annual_cents: 71000 })).status).toBe(200);
	});

	it.each([
		[null, /./],
		[{}, /Nada/],
		[{ monthly_cents: 100 }, /mínimo/],
		[{ monthly_cents: "x" }, /válido/],
		[{ installment_rates: { "13": 1 } }, /./],
		[{ installment_rates: { "2": -1 } }, /Juros/],
		[{ outro: 1 }, /Dados inválidos/],
		["texto", /Dados inválidos/],
	])("recusa preços inválidos %j", async (body, msg) => {
		const res = await patch(body);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(msg);
	});

	it("preço padrão não pode ficar menor que o da promoção ativa", async () => {
		const res = await patch({ monthly_cents: 2000 });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: expect.stringContaining("Lançamento"),
		});
	});

	it("corpo quebrado → 400", async () => {
		const res = await app.request("/v1/admin/billing/settings", {
			method: "PATCH",
			headers: { authorization: `Bearer ${admin.token}` },
			body: "{{{",
		});
		expect(res.status).toBe(400);
	});

	it("erro sem texto próprio sai em português", async () => {
		const res = await patch({ enabled: "true" }, `/promotions/${PROMO_SEED}`);
		expect(await res.json()).toEqual({
			error: "Dados inválidos. Confira os campos.",
		});
	});

	it("editar só a mensagem mantém o resto", async () => {
		const res = await patch(
			{ message: "Preço promocional de lançamento — por tempo limitado" },
			`/promotions/${PROMO_SEED}`,
		);
		expect(await res.json()).toMatchObject({
			monthly_cents: 2990,
			enabled: true,
		});
	});

	it("promoção só do anual também limita o preço padrão", async () => {
		await promoOff();
		await post({ ...PROMO, monthly_cents: null });
		expect((await patch({ annual_cents: 30000 })).status).toBe(409);
	});

	it("cria, edita e desliga uma promoção", async () => {
		await promoOff();
		const created = await post(PROMO);
		expect(created.status).toBe(201);
		const promo = (await created.json()) as { id: string };
		expect(promo).toMatchObject({ status: "scheduled", monthly_cents: 4990 });

		const edit = await patch(
			{ ...PROMO, starts_at: day(-1).toISOString(), ends_at: null },
			`/promotions/${promo.id}`,
		);
		expect(await edit.json()).toMatchObject({ status: "active" });
		const plans = await (await app.request("/v1/plans")).json();
		expect(plans).toMatchObject({
			monthly: { price_cents: 4990 },
			annual: { price_cents: 49990 },
			promotion: { message: "Oferta de Natal", monthly_cycles: 3 },
		});

		const off = await patch({ enabled: false }, `/promotions/${promo.id}`);
		expect(await off.json()).toMatchObject({ status: "off" });
	});

	it("não deixa duas promoções valerem ao mesmo tempo", async () => {
		expect((await post(PROMO)).status).toBe(409);
		const off = await post({ ...PROMO, enabled: false });
		expect(off.status).toBe(201);
		const { id } = (await off.json()) as { id: string };
		expect((await patch({ enabled: true }, `/promotions/${id}`)).status).toBe(
			409,
		);
	});

	it("promoção encerrada não atrapalha a próxima", async () => {
		await sql`UPDATE billing_promotions SET starts_at = now() - interval '9 days', ends_at = now() - interval '1 day' WHERE id = ${PROMO_SEED}`;
		expect((await post(PROMO)).status).toBe(201);
	});

	it.each([
		[
			{ ...PROMO, monthly_cents: null, annual_cents: null },
			/mensal ou o anual/,
		],
		[{ ...PROMO, ends_at: PROMO.starts_at }, /depois do início/],
		[{ ...PROMO, monthly_cents: 9900 }, /maior/],
		[{ ...PROMO, annual_cents: 99000 }, /maior/],
		[{ ...PROMO, monthly_cents: null, annual_cents: 99000 }, /maior/],
		[{ ...PROMO, annual_cents: null, monthly_cents: 9900 }, /maior/],
		[{ ...PROMO, name: "" }, /nome/],
		[{ ...PROMO, starts_at: "ontem" }, /Data/],
		[{ ...PROMO, monthly_cycles: 99 }, /36/],
	])("recusa promoção inválida %#", async (body, msg) => {
		const res = await post(body);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(msg);
	});

	it("edição: id inválido, inexistente e corpo inválido", async () => {
		expect((await patch(PROMO, "/promotions/x")).status).toBe(400);
		expect(
			(await patch(PROMO, `/promotions/${crypto.randomUUID()}`)).status,
		).toBe(404);
		expect((await patch({}, `/promotions/${PROMO_SEED}`)).status).toBe(400);
	});

	it("lista quem vence em breve e quem está atrasado", async () => {
		const soon = await account({
			subscription_status: "active",
			plan: "annual",
			paid_until: day(5),
			plan_price_cents: 64990,
		});
		const late = await account({ subscription_status: "past_due" });
		const gone = await account({
			subscription_status: "canceled",
			paid_until: day(2),
		});
		await account({ subscription_status: "active", paid_until: day(90) });
		const res = await req(admin.token, "GET", "/v1/admin/billing/overview");
		const { items } = (await res.json()) as { items: Json[] };
		const mine = items.filter((i) => String(i.owner_email).startsWith(RUN));
		expect(mine.map((i) => i.id)).toEqual([gone.id, soon.id, late.id]);
		expect(mine[0]).toMatchObject({ canceled: true, status: "active" });
		expect(mine[2]).toMatchObject({ status: "past_due", paid_until: null });
	});
});

describe("checkout", () => {
	const rates = () =>
		sql`UPDATE billing_settings SET installment_rates = '{"12": 1250}'::jsonb`;

	it("mensal: cobra o preço da promoção e guarda o contrato", async () => {
		await sql`UPDATE billing_promotions SET monthly_cycles = 3 WHERE id = ${PROMO_SEED}`;
		const a = await account();
		asaas = (path) =>
			path === "/subscriptions"
				? { id: "sub_a" }
				: path.startsWith("/payments")
					? { data: [{ invoiceUrl: "https://pay" }] }
					: {};
		const res = await checkout(a.token, {
			plan: "monthly",
			expected_cents: 2990,
		});
		expect(res.status).toBe(201);
		expect(await bizRow(a.id)).toMatchObject({
			asaas_subscription_id: "sub_a",
			plan_price_cents: 2990,
			plan_regular_cents: 6499,
			promo_cycles: 3,
		});
		await sql`UPDATE billing_promotions SET monthly_cycles = NULL WHERE id = ${PROMO_SEED}`;
	});

	it("anual à vista: a pessoa escolhe Pix, boleto ou cartão", async () => {
		await promoOff();
		const a = await account({ asaas_customer_id: null });
		asaas = (path) =>
			path === "/customers"
				? { id: "cus_n" }
				: { id: "pay_1", invoiceUrl: "https://anual" };
		const res = await checkout(a.token, { plan: "annual" });
		expect(res.status).toBe(201);
		expect(await res.json()).toEqual({ invoiceUrl: "https://anual" });
		expect(calls[1]).toMatchObject({
			path: "/payments",
			body: { billingType: "UNDEFINED", value: 649.9 },
		});
		expect(await bizRow(a.id)).toMatchObject({
			annual_ref: "pay_1",
			annual_installments: 1,
			asaas_customer_id: "cus_n",
			plan_price_cents: 64990,
			promo_cycles: null,
		});
	});

	it("anual em 12x: só cartão, total com juros", async () => {
		await rates();
		const a = await account();
		asaas = (path) =>
			path === "/payments" ? { id: "pay_1", installment: "ins_1" } : {};
		const res = await checkout(a.token, {
			plan: "annual",
			installments: 12,
			expected_cents: 73116,
		});
		expect(await res.json()).toEqual({ invoiceUrl: null });
		expect(calls[1]?.body).toMatchObject({
			billingType: "CREDIT_CARD",
			installmentCount: 12,
			totalValue: 731.16,
		});
		expect(await bizRow(a.id)).toMatchObject({ annual_ref: "ins_1" });
	});

	it.each([
		{ plan: "semanal" },
		{ plan: "annual", installments: "12" },
		{ plan: "monthly", installments: 2 },
		{ plan: "annual", installments: 5 },
	])("recusa %j", async (body) => {
		const a = await account();
		expect((await checkout(a.token, body)).status).toBe(400);
		expect(calls).toHaveLength(0);
	});

	it("preço mudou com a tela aberta → avisa, não cobra", async () => {
		const a = await account();
		const res = await checkout(a.token, { expected_cents: 1000 });
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: "price_changed" });
		expect(calls).toHaveLength(0);
	});

	it.each([
		["mensal", { asaas_subscription_id: "sub_p" }],
		["anual", { annual_ref: "pay_p", annual_installments: 1 }],
	])(
		"preço mudou com cobrança %s aberta → não apaga a cobrança",
		async (_l, f) => {
			const a = await account(f);
			const open = { status: "PENDING", invoiceUrl: "u", value: 19.9 };
			asaas = (path) =>
				path.startsWith("/payments?")
					? { data: [open] }
					: path === "/payments/pay_p"
						? open
						: { status: "ACTIVE" };
			const res = await checkout(a.token, { expected_cents: 1990 });
			expect(await res.json()).toMatchObject({ code: "price_changed" });
			expect(calls.every((c) => c.method === "GET")).toBe(true);
			expect(await bizRow(a.id)).toMatchObject(f);
		},
	);

	it("sem conta: 404 no checkout, na consulta e no cancelamento", async () => {
		const ghost = `${RUN}-ghost`;
		expect((await checkout(ghost)).status).toBe(404);
		expect((await req(ghost, "GET", "/v1/billing/subscription")).status).toBe(
			404,
		);
		expect((await req(ghost, "POST", "/v1/billing/cancel")).status).toBe(404);
	});

	it("cobrança mensal aberta: preço igual reabre; preço novo troca", async () => {
		const a = await account({ asaas_subscription_id: "sub_old" });
		let value = 29.9;
		asaas = (path, method) => {
			if (method === "DELETE") return {};
			if (path === "/subscriptions/sub_old") return { status: "ACTIVE" };
			if (path.startsWith("/payments"))
				return { data: [{ status: "PENDING", invoiceUrl: "u", value }] };
			return { id: "sub_new" };
		};
		expect((await checkout(a.token)).status).toBe(200);
		value = 19.9;
		expect((await checkout(a.token)).status).toBe(201);
		expect(calls.some((c) => c.method === "DELETE")).toBe(true);
		expect(await bizRow(a.id)).toMatchObject({
			asaas_subscription_id: "sub_new",
		});
	});

	it("assinante atrasado paga o preço que contratou", async () => {
		const a = await account({
			subscription_status: "past_due",
			asaas_subscription_id: "sub_old",
			paid_until: day(-1),
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status)
			VALUES (${`p-${a.token}`}, ${a.id}, 'monthly', 'sub_old', 'paid')`;
		asaas = (path) =>
			path.startsWith("/payments")
				? {
						data: [
							{
								status: "PENDING",
								invoiceUrl: "nova",
								value: 19.9,
								dueDate: "2026-12-10",
							},
							{
								status: "OVERDUE",
								invoiceUrl: "vencida",
								value: 19.9,
								dueDate: "2026-11-10",
							},
						],
					}
				: { status: "ACTIVE" };
		const res = await checkout(a.token);
		expect(await res.json()).toEqual({ invoiceUrl: "vencida" });
	});

	it("trocou mensal por anual: a mensal pendente é cancelada", async () => {
		const a = await account({ asaas_subscription_id: "sub_old" });
		asaas = (path, method) => {
			if (method === "DELETE") return {};
			if (path.startsWith("/payments?"))
				return { data: [{ status: "PENDING", invoiceUrl: "u" }] };
			return { id: "pay_9", status: "ACTIVE", invoiceUrl: "x" };
		};
		expect((await checkout(a.token, { plan: "annual" })).status).toBe(201);
		expect(
			calls.some(
				(c) => c.method === "DELETE" && c.path === "/subscriptions/sub_old",
			),
		).toBe(true);
		expect(await bizRow(a.id)).toMatchObject({
			asaas_subscription_id: null,
			annual_ref: "pay_9",
		});
	});

	describe("cobrança anual pendente", () => {
		const pending = () =>
			account({ annual_ref: "pay_old", annual_installments: 1 });

		it("igual → reabre", async () => {
			const a = await pending();
			asaas = () => ({
				id: "pay_old",
				status: "PENDING",
				invoiceUrl: "u",
				value: 649.9,
			});
			const res = await checkout(a.token, { plan: "annual" });
			expect(res.status).toBe(200);
		});

		it("mudou de ideia para o mensal → apaga a anual", async () => {
			const a = await pending();
			asaas = (path, method) => {
				if (method === "DELETE") return null; // já não existia
				if (path === "/payments/pay_old")
					return { status: "PENDING", invoiceUrl: "u", value: 649.9 };
				if (path.startsWith("/payments?"))
					return { data: [{ invoiceUrl: "m" }] };
				return { id: "sub_x" };
			};
			const res = await checkout(a.token);
			expect(res.status).toBe(201);
			expect(calls.some((c) => c.method === "DELETE")).toBe(true);
			expect(await bizRow(a.id)).toMatchObject({
				annual_ref: null,
				asaas_subscription_id: "sub_x",
			});
		});

		it("parcelamento: mesma parcela reabre", async () => {
			await rates();
			const a = await account({
				annual_ref: "ins_old",
				annual_installments: 12,
			});
			asaas = () => ({
				data: [
					{ status: "PENDING", invoiceUrl: "u", value: 60.93 },
					{ status: "PENDING", value: 60.93 },
				],
			});
			const res = await checkout(a.token, { plan: "annual", installments: 12 });
			expect(res.status).toBe(200);
			expect(calls[0]?.path).toContain("installment=ins_old");
		});

		it("parcelamento: mudou para à vista → apaga o parcelamento", async () => {
			const a = await account({
				annual_ref: "ins_old",
				annual_installments: 12,
			});
			asaas = (path, method) => {
				if (method === "DELETE") return {};
				return path.startsWith("/payments?")
					? { data: [{ status: "PENDING", invoiceUrl: "u", value: 60.93 }] }
					: { id: "pay_v" };
			};
			const res = await checkout(a.token, { plan: "annual" });
			expect(res.status).toBe(201);
			expect(calls.find((c) => c.method === "DELETE")?.path).toBe(
				"/installments/ins_old",
			);
		});

		it("pagamento em análise → pede para aguardar", async () => {
			const a = await pending();
			asaas = () => ({ status: "AWAITING_RISK_ANALYSIS" });
			expect((await checkout(a.token, { plan: "annual" })).status).toBe(409);
		});

		it.each([
			["apagada", { status: "PENDING", deleted: true }],
			["devolvida", { status: "REFUNDED" }],
			["inexistente", null],
		])("%s → cria outra", async (_l, body) => {
			const a = await pending();
			asaas = (path) =>
				path === "/payments/pay_old" ? body : { id: "pay_new" };
			expect((await checkout(a.token, { plan: "annual" })).status).toBe(201);
			expect(await bizRow(a.id)).toMatchObject({ annual_ref: "pay_new" });
		});

		it("Asaas fora do ar (consulta ou exclusão) → 503, nada muda", async () => {
			const a = await pending();
			expect((await checkout(a.token, { plan: "annual" })).status).toBe(503);
			asaas = (_p, method) =>
				method === "DELETE"
					? new Error("x")
					: { status: "PENDING", invoiceUrl: "u", value: 1 };
			expect((await checkout(a.token, { plan: "annual" })).status).toBe(503);
			expect(await bizRow(a.id)).toMatchObject({ annual_ref: "pay_old" });
		});
	});

	it("anual em dia: só renova nos últimos 30 dias, e a paga não é apagada", async () => {
		const a = await account({
			subscription_status: "active",
			plan: "annual",
			paid_until: day(60),
			annual_ref: "pay_old",
			annual_installments: 1,
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status)
			VALUES ('pay_old', ${a.id}, 'annual', 'pay_old', 'paid')`;
		expect((await checkout(a.token, { plan: "annual" })).status).toBe(409);
		await sql`UPDATE businesses SET paid_until = ${day(20)} WHERE id = ${a.id}`;
		asaas = (path) => (path === "/payments" ? { id: "pay_new" } : {});
		expect((await checkout(a.token, { plan: "annual" })).status).toBe(201);
		expect(calls.some((c) => c.method === "DELETE")).toBe(false);
	});

	it("cancelou e voltou: a nova mensal só vence no fim do pago", async () => {
		const a = await account({
			subscription_status: "canceled",
			paid_until: day(12),
		});
		asaas = (path) =>
			path === "/subscriptions"
				? { id: "sub_b" }
				: { data: [{ invoiceUrl: "u" }] };
		expect((await checkout(a.token)).status).toBe(201);
		const sub = calls.find((c) => c.path === "/subscriptions");
		expect(sub?.body.nextDueDate).toBe(brDay(day(12)));
	});
});

describe("minha assinatura", () => {
	const get = async (token: string) =>
		(await (
			await req(token, "GET", "/v1/billing/subscription")
		).json()) as Json;

	it("conta nova: nada contratado, pode pagar", async () => {
		const a = await account();
		expect(await get(a.token)).toMatchObject({
			status: "incomplete",
			plan: null,
			paid_until: null,
			overdue: false,
			can_pay: true,
			can_cancel: false,
			payments: [],
		});
	});

	it("atrasada: mostra até quando dá para usar", async () => {
		const until = day(-1);
		const a = await account({
			subscription_status: "past_due",
			paid_until: until,
			asaas_subscription_id: "s",
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, value_cents)
			VALUES (${`o-${a.token}`}, ${a.id}, 'monthly', 's', 'overdue', 2990)`;
		expect(await get(a.token)).toMatchObject({
			status: "active",
			overdue: true,
			grace_until: new Date(until.getTime() + 3 * 86_400_000).toISOString(),
			can_cancel: true,
			payments: [{ status: "overdue", value_cents: 2990 }],
		});
	});

	it("cancela: para de cobrar e usa até o fim do pago", async () => {
		const a = await account({
			subscription_status: "active",
			paid_until: day(10),
			asaas_subscription_id: "sub_c",
		});
		asaas = () => ({});
		const res = await req(a.token, "POST", "/v1/billing/cancel");
		expect(await res.json()).toMatchObject({ ok: true, status: "active" });
		expect(calls[0]).toMatchObject({
			method: "DELETE",
			path: "/subscriptions/sub_c",
		});
		expect(await get(a.token)).toMatchObject({
			canceled: true,
			status: "active",
			can_pay: true,
			can_cancel: false,
		});
	});

	it("cancela a pendente durante o teste: o teste continua", async () => {
		const a = await account({
			subscription_status: "pilot",
			trial_ends_at: day(3),
			asaas_subscription_id: "sub_d",
		});
		asaas = () => ({});
		const res = await req(a.token, "POST", "/v1/billing/cancel");
		expect(await res.json()).toMatchObject({
			status: "pilot",
			paid_until: null,
		});
	});

	it("sem mensal → 409; Asaas fora ou sem chave → 503 e nada muda", async () => {
		const none = await account();
		expect((await req(none.token, "POST", "/v1/billing/cancel")).status).toBe(
			409,
		);
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_e",
		});
		expect((await req(a.token, "POST", "/v1/billing/cancel")).status).toBe(503);
		vi.stubEnv("ASAAS_API_KEY", "");
		expect((await req(a.token, "POST", "/v1/billing/cancel")).status).toBe(503);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "active",
			asaas_subscription_id: "sub_e",
		});
	});
});

describe("pagamentos (aviso do Asaas)", () => {
	const monthly = (customer: string, id: string, dueDate: string) => ({
		id,
		customer,
		subscription: "sub_1",
		dueDate,
		value: 29.9,
	});

	it("mensal pago vale até o próximo vencimento; repetido não soma", async () => {
		const a = await account({ asaas_subscription_id: "sub_1" });
		const p = monthly(a.customer, `${a.token}-1`, "2027-01-31");
		for (const e of ["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED"]) await pay(e, p);
		const row = await bizRow(a.id);
		expect(row).toMatchObject({
			subscription_status: "active",
			plan: "monthly",
		});
		expect(brDay(row.paid_until)).toBe("2027-02-28");
	});

	it("'venceu' atrasado, depois de 'pagou', não bloqueia", async () => {
		const a = await account({ asaas_subscription_id: "sub_1" });
		const p = monthly(a.customer, `${a.token}-1`, "2027-01-10");
		await pay("PAYMENT_CONFIRMED", p);
		await pay("PAYMENT_OVERDUE", p);
		expect(await bizRow(a.id)).toMatchObject({ subscription_status: "active" });
	});

	it("venceu → atrasada; pagou → volta; pagar conta antiga não encurta", async () => {
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_1",
			paid_until: new Date("2027-06-10T12:00:00Z"),
		});
		const p = monthly(a.customer, `${a.token}-1`, "2027-01-10");
		await pay("PAYMENT_OVERDUE", p);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "past_due",
		});
		await pay("PAYMENT_CONFIRMED", p);
		const row = await bizRow(a.id);
		expect(row.subscription_status).toBe("active");
		expect(brDay(row.paid_until)).toBe("2027-06-10");
	});

	it("vencida de assinatura antiga ou de anual não mexe na conta", async () => {
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_nova",
		});
		await pay("PAYMENT_OVERDUE", monthly(a.customer, "x1", "2027-01-10"));
		await pay("PAYMENT_OVERDUE", {
			id: "x2",
			customer: a.customer,
			externalReference: "agenva-annual",
		});
		expect(await bizRow(a.id)).toMatchObject({ subscription_status: "active" });
	});

	it("cancelada com cobrança vencida continua cancelada", async () => {
		const a = await account({
			subscription_status: "canceled",
			asaas_subscription_id: "sub_1",
		});
		await pay(
			"PAYMENT_OVERDUE",
			monthly(a.customer, `${a.token}-z`, "2027-01-10"),
		);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "canceled",
		});
	});

	it("anual parcelado: 12 avisos somam um ano só, sem perder o teste", async () => {
		const a = await account({
			subscription_status: "pilot",
			trial_ends_at: day(5),
		});
		for (let i = 1; i <= 3; i++) {
			await pay("PAYMENT_CONFIRMED", {
				id: `${a.token}-${i}`,
				customer: a.customer,
				installment: `${a.token}-ins`,
			});
		}
		const row = await bizRow(a.id);
		expect(row).toMatchObject({
			subscription_status: "active",
			plan: "annual",
		});
		const days = ((row.paid_until as Date).getTime() - Date.now()) / 86_400_000;
		expect(days).toBeGreaterThan(369);
		expect(days).toBeLessThan(372.1);
	});

	it.each([
		["nenhuma outra parcela vista", 1],
		["outras parcelas já pagas", 2],
	])(
		"anual devolvido (%s): parcela confirmada depois não libera",
		async (_l, paid) => {
			const a = await account();
			const parcel = (i: number) => ({
				id: `${a.token}-${i}`,
				customer: a.customer,
				installment: `${a.token}-ins`,
			});
			for (let i = 1; i <= paid; i++) await pay("PAYMENT_CONFIRMED", parcel(i));
			await pay("PAYMENT_CHARGEBACK_REQUESTED", parcel(1));
			expect(await pay("PAYMENT_CONFIRMED", parcel(9))).toMatchObject({
				ignored: true,
			});
			expect(await bizRow(a.id)).toMatchObject({
				subscription_status: "canceled",
				paid_until: null,
			});
		},
		60_000,
	);

	it("devolução da última bloqueia; da antiga, não", async () => {
		const a = await account({ asaas_subscription_id: "sub_1" });
		const jan = monthly(a.customer, `${a.token}-1`, "2027-01-10");
		const feb = monthly(a.customer, `${a.token}-2`, "2027-02-10");
		await pay("PAYMENT_CONFIRMED", jan);
		await pay("PAYMENT_CONFIRMED", feb);
		await pay("PAYMENT_REFUNDED", jan);
		expect(await bizRow(a.id)).toMatchObject({ subscription_status: "active" });
		await pay("PAYMENT_REFUNDED", feb);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "canceled",
			paid_until: null,
		});
		// "pagou" que chega depois da devolução não libera
		await pay("PAYMENT_RECEIVED", feb);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "canceled",
		});
	});

	it("contestação do anual bloqueia e avisa o painel", {
		timeout: 60_000,
	}, async () => {
		const a = await account();
		const p = {
			id: `${a.token}-1`,
			customer: a.customer,
			externalReference: "agenva-annual",
		};
		await pay("PAYMENT_CONFIRMED", p);
		await pay("PAYMENT_CHARGEBACK_REQUESTED", p);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "canceled",
		});
		const [n] =
			await sql`SELECT title, body FROM notifications WHERE business_id = ${admin.id}`;
		expect(n).toMatchObject({ title: "Pagamento contestado" });
	});

	it("devolver a renovação anual mantém os dias que já estavam pagos", async () => {
		const until = day(20);
		const a = await account({
			subscription_status: "active",
			plan: "annual",
			paid_until: until,
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
			VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-01-01')`;
		const renewal = {
			id: `${a.token}-n`,
			customer: a.customer,
			externalReference: "agenva-annual",
			dueDate: "2027-01-01",
		};
		await pay("PAYMENT_CONFIRMED", renewal);
		await pay("PAYMENT_REFUNDED", renewal);
		const row = await bizRow(a.id);
		expect(row.subscription_status).toBe("canceled");
		expect(brDay(row.paid_until)).toBe(brDay(until));
	});

	it("anual parcelado devolvido parcela a parcela tira o ano uma vez só", async () => {
		const until = day(20);
		const a = await account({
			subscription_status: "active",
			plan: "annual",
			paid_until: until,
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
			VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-01-01')`;
		const parcel = (i: number) => ({
			id: `${a.token}-${i}`,
			customer: a.customer,
			installment: `${a.token}-ins`,
			dueDate: "2027-01-01",
		});
		await pay("PAYMENT_CONFIRMED", parcel(1));
		await pay("PAYMENT_CONFIRMED", parcel(2));
		await pay("PAYMENT_REFUNDED", parcel(1));
		await pay("PAYMENT_REFUNDED", parcel(2));
		expect(brDay((await bizRow(a.id)).paid_until)).toBe(brDay(until));
	});

	it("devolver a mensalidade de fim de mês volta ao dia pago antes", async () => {
		const a = await account({ asaas_subscription_id: "sub_1" });
		await pay(
			"PAYMENT_CONFIRMED",
			monthly(a.customer, `${a.token}-1`, "2026-12-31"),
		);
		const next = monthly(a.customer, `${a.token}-2`, "2027-01-31");
		await pay("PAYMENT_CONFIRMED", next);
		expect(brDay((await bizRow(a.id)).paid_until)).toBe("2027-02-28");
		await pay("PAYMENT_REFUNDED", next);
		expect(brDay((await bizRow(a.id)).paid_until)).toBe("2027-01-31");
	});

	it("devolver a mensalidade que passou do fim do anual volta ao fim do anual", async () => {
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_1",
			paid_until: day(10),
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
			VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-11-01')`;
		const p = monthly(a.customer, `${a.token}-1`, brDay(day(5)));
		await pay("PAYMENT_CONFIRMED", p);
		await pay("PAYMENT_REFUNDED", p);
		const left = (await bizRow(a.id)).paid_until as Date;
		const days = (left.getTime() - Date.now()) / 86_400_000;
		expect(days).toBeGreaterThan(9);
		expect(days).toBeLessThan(11);
	});

	it("devolver mensalidade que vencia dentro do anual não tira dias", async () => {
		const until = day(60);
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_1",
			paid_until: until,
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
			VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-11-01')`;
		const p = monthly(a.customer, `${a.token}-1`, brDay(day(0)));
		await pay("PAYMENT_CONFIRMED", p);
		await pay("PAYMENT_REFUNDED", p);
		expect(brDay((await bizRow(a.id)).paid_until)).toBe(brDay(until));
	});

	it("devolução sem data de vencimento tira um mês de quem tem anual", async () => {
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_1",
			paid_until: day(60),
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
			VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-11-01')`;
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status)
			VALUES (${`${a.token}-1`}, ${a.id}, 'monthly', 'sub_1', 'paid')`;
		await pay("PAYMENT_REFUNDED", {
			id: `${a.token}-1`,
			customer: a.customer,
			subscription: "sub_1",
		});
		const days =
			(((await bizRow(a.id)).paid_until as Date).getTime() - Date.now()) /
			86_400_000;
		expect(days).toBeGreaterThan(25);
		expect(days).toBeLessThan(35);
	});

	it("mensal paga antes do anual: devolver a mensal tira só o mês dela", async () => {
		const a = await account({ asaas_subscription_id: "sub_1" });
		const m = monthly(a.customer, `${a.token}-1`, brDay(day(2)));
		await pay("PAYMENT_CONFIRMED", m);
		await pay("PAYMENT_CONFIRMED", {
			id: `${a.token}-y`,
			customer: a.customer,
			externalReference: "agenva-annual",
			dueDate: brDay(day(1)),
		});
		const full = (await bizRow(a.id)).paid_until as Date;
		await pay("PAYMENT_REFUNDED", m);
		const left = (await bizRow(a.id)).paid_until as Date;
		const days = (full.getTime() - left.getTime()) / 86_400_000;
		expect(days).toBeGreaterThan(30);
		expect(days).toBeLessThan(35);
	});

	it.each([
		["mensal antiga dentro do anual: mantém", "monthly", 0, 60, [59, 61]],
		["mensal antiga além do anual: tira um mês", "monthly", 5, 35, [3, 8]],
		["anual antigo: tira um ano", "annual", 0, 400, [33, 37]],
	] as const)(
		"pagamento de antes da coluna nova (%s)",
		async (_l, plan, due, until, [min, max]) => {
			const a = await account({
				subscription_status: "active",
				asaas_subscription_id: "sub_1",
				paid_until: day(until),
			});
			const ref = plan === "annual" ? `${a.token}-n` : "sub_1";
			await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
				VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-11-01'),
				       (${`${a.token}-n`}, ${a.id}, ${plan}, ${ref}, 'paid', ${brDay(day(due))})`;
			await pay("PAYMENT_REFUNDED", {
				id: `${a.token}-n`,
				customer: a.customer,
				dueDate: brDay(day(due)),
				...(plan === "annual"
					? { externalReference: "agenva-annual" }
					: { subscription: "sub_1" }),
			});
			const left = (await bizRow(a.id)).paid_until as Date;
			const days = (left.getTime() - Date.now()) / 86_400_000;
			expect(days).toBeGreaterThan(min);
			expect(days).toBeLessThan(max);
		},
	);

	it("anual parcelado com 1ª parcela de antes da 0043: estima e tira o ano", async () => {
		const a = await account({
			subscription_status: "active",
			plan: "annual",
			paid_until: day(400),
		});
		const ins = `${a.token}-ins`;
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date, added_secs)
			VALUES (${`${a.token}-v`}, ${a.id}, 'annual', ${`${a.token}-v`}, 'paid', '2026-11-01', NULL),
			       (${`${a.token}-1`}, ${a.id}, 'annual', ${ins}, 'paid', '2026-12-01', NULL),
			       (${`${a.token}-2`}, ${a.id}, 'annual', ${ins}, 'paid', '2027-01-01', 0)`;
		await pay("PAYMENT_REFUNDED", {
			id: `${a.token}-2`,
			customer: a.customer,
			installment: ins,
		});
		const left = (await bizRow(a.id)).paid_until as Date;
		const days = (left.getTime() - Date.now()) / 86_400_000;
		expect(days).toBeGreaterThan(33);
		expect(days).toBeLessThan(37);
	});

	it("pagamento antigo, de antes de uma pausa, não segura a devolvida", async () => {
		const a = await account({ asaas_subscription_id: "sub_1" });
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status, due_date)
			VALUES (${`${a.token}-old`}, ${a.id}, 'monthly', 'sub_0', 'paid', '2026-01-10')`;
		const p = monthly(a.customer, `${a.token}-1`, brDay(day(0)));
		await pay("PAYMENT_CONFIRMED", p);
		await pay("PAYMENT_REFUNDED", p);
		expect(await bizRow(a.id)).toMatchObject({
			subscription_status: "canceled",
			paid_until: null,
		});
	});

	it("devolver a mensalidade nova mantém a anterior; contestar bloqueia na hora", async () => {
		for (const [event, kept] of [
			["PAYMENT_REFUNDED", true],
			["PAYMENT_CHARGEBACK_REQUESTED", false],
		] as const) {
			const a = await account({ asaas_subscription_id: "sub_1" });
			const due = (n: number) => brDay(day(n));
			await pay(
				"PAYMENT_CONFIRMED",
				monthly(a.customer, `${a.token}-1`, due(0)),
			);
			const before = (await bizRow(a.id)).paid_until;
			const next = monthly(a.customer, `${a.token}-2`, brDay(before));
			await pay("PAYMENT_CONFIRMED", next);
			await pay(event, next);
			const row = await bizRow(a.id);
			expect(row.subscription_status).toBe("canceled");
			expect(row.paid_until === null).toBe(!kept);
		}
	}, 60_000);

	it("devolver o primeiro pagamento durante o teste devolve só o teste", async () => {
		const a = await account({
			subscription_status: "pilot",
			trial_ends_at: day(5),
			asaas_subscription_id: "sub_1",
		});
		const p = monthly(a.customer, `${a.token}-1`, brDay(day(5)));
		await pay("PAYMENT_CONFIRMED", p);
		await pay("PAYMENT_REFUNDED", p);
		expect(brDay((await bizRow(a.id)).paid_until)).toBe(brDay(day(5)));
	});

	it("devolução de quem nunca pagou é ignorada", async () => {
		const a = await account();
		expect(
			await pay("PAYMENT_REFUNDED", { id: "r1", customer: a.customer }),
		).toEqual({ ok: true, ignored: true });
	});

	it("assinatura encerrada: usa até o fim do pago; outra assinatura não mexe", async () => {
		const a = await account({
			subscription_status: "active",
			asaas_subscription_id: "sub_1",
			paid_until: day(5),
		});
		const end = (id: string, customer = a.customer) =>
			hook("SUBSCRIPTION_DELETED", { subscription: { id, customer } });
		expect(await end("sub_outra")).toMatchObject({ ignored: true });
		expect(await end("sub_1", "cus_desconhecido")).toMatchObject({
			ignored: true,
		});
		expect(await end("sub_1")).toMatchObject({ status: "canceled" });
		const res = await req(a.token, "GET", "/v1/billing/subscription");
		expect(await res.json()).toMatchObject({
			status: "active",
			canceled: true,
		});
	});
});

describe("exclusão da conta com plano anual", () => {
	it.each([
		["pendente", "PENDING", true],
		["já pago", "CONFIRMED", false],
	])("%s", async (_l, status, deletes) => {
		const a = await account({ annual_ref: "pay_z", annual_installments: 1 });
		asaas = () => ({ status, invoiceUrl: "u", value: 1 });
		const res = await req(a.token, "DELETE", "/v1/auth/account");
		expect(res.status).toBe(200);
		expect(calls.some((c) => c.method === "DELETE")).toBe(deletes);
	});
});

describe("POST /v1/internal/billing-daily", () => {
	// só as contas deste teste: outras do banco local ficam de fora
	beforeEach(
		() =>
			sql`UPDATE businesses SET asaas_subscription_id = NULL, annual_ref = NULL, paid_until = NULL
				WHERE slug NOT LIKE ${`${RUN}%`}`,
	);

	it("exige a chave", async () => {
		expect((await daily("errada")).status).toBe(401);
		vi.stubEnv("INTERNAL_KEY", "");
		expect((await daily()).status).toBe(503);
	});

	it("aviso perdido: libera quem pagou (mensal e anual)", async () => {
		const m = await account({ asaas_subscription_id: "sub_m" });
		const y = await account({ annual_ref: "pay_y", annual_installments: 1 });
		const bad = await account({ asaas_subscription_id: "sub_bad" });
		asaas = (path) => {
			if (path.includes("sub_bad")) return new Error("x");
			if (path === "/payments/pay_y")
				return {
					id: "pay_y",
					status: "RECEIVED",
					externalReference: "agenva-annual",
				};
			return {
				data: [
					{
						id: "m2",
						subscription: "sub_m",
						status: "PENDING",
						dueDate: "2027-02-10",
					},
					{
						id: "m1",
						subscription: "sub_m",
						status: "CONFIRMED",
						dueDate: "2027-01-10",
					},
					{ id: "m0" },
				],
			};
		};
		expect(await (await daily()).json()).toMatchObject({
			checked: 2,
			failed: 1,
		});
		expect(await bizRow(m.id)).toMatchObject({ subscription_status: "active" });
		expect(await bizRow(y.id)).toMatchObject({ plan: "annual" });
		expect(await bizRow(bad.id)).toMatchObject({
			subscription_status: "incomplete",
		});
	});

	it("fim da promoção: volta ao preço normal depois dos meses combinados", async () => {
		const base = {
			subscription_status: "active",
			plan_price_cents: 2990,
			plan_regular_cents: 6499,
			promo_cycles: 1,
		};
		const done = await account({ ...base, asaas_subscription_id: "sub_done" });
		const still = await account({
			...base,
			asaas_subscription_id: "sub_still",
		});
		await account({ ...base, promo_cycles: null, asaas_subscription_id: "s3" });
		await account({
			...base,
			plan_regular_cents: null,
			asaas_subscription_id: "s4",
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status)
			VALUES (${`d-${done.token}`}, ${done.id}, 'monthly', 'sub_done', 'paid')`;
		asaas = () => ({ data: [] });
		await daily();
		expect(calls.filter((c) => c.method === "PUT")).toEqual([
			{
				path: "/subscriptions/sub_done",
				method: "PUT",
				body: { value: 64.99, updatePendingPayments: true },
			},
		]);
		expect(await bizRow(done.id)).toMatchObject({
			plan_price_cents: 6499,
			promo_cycles: null,
		});
		expect(await bizRow(still.id)).toMatchObject({ plan_price_cents: 2990 });
	});

	it("avisa uma vez por etapa, mesmo rodando duas vezes", async () => {
		vi.stubEnv("ASAAS_API_KEY", "");
		const paid = { subscription_status: "active" };
		const m = await account({ ...paid, plan: "monthly", paid_until: day(3) });
		const y = await account({ ...paid, plan: "annual", paid_until: day(15) });
		await account({ ...paid, plan: "monthly", paid_until: day(20) });
		const orphan = await account({
			...paid,
			plan: "monthly",
			paid_until: day(0),
		});
		await sql`DELETE FROM users WHERE firebase_uid = ${orphan.token}`;
		const canceled = await account({
			subscription_status: "canceled",
			plan: "monthly",
			paid_until: day(3),
		});
		expect(await (await daily()).json()).toEqual({
			checked: 0,
			failed: 0,
			notices: 2,
			retention: { trial: 0, inactive: 0, churn: 0 },
		});
		expect(await (await daily()).json()).toMatchObject({ notices: 0 });
		const rows = await sql`SELECT business_id, title FROM notifications
			WHERE business_id IN ${sql([m.id, y.id, canceled.id])} ORDER BY title`;
		expect(rows.map((r) => r.title)).toEqual([
			"Seu plano anual vence em 15 dias",
			"Sua assinatura vence em 3 dias",
		]);
	});
});
