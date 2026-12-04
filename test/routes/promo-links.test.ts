/** Links de promoção avulsa (0041): painel, uso e contagem. */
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

const RUN = `link-${Date.now()}`;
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
	await sql`DELETE FROM promo_links WHERE name = ${RUN}`;
});

afterAll(async () => {
	await resetPrices();
	await sql.end();
});

const LINK = {
	name: RUN,
	message: "Só para você",
	plan: "monthly",
	price_cents: 1990,
	monthly_cycles: 6,
	allow_installments: true,
	max_installments: 6 as number | null,
	interest_free: true,
	emails: [] as string[],
	max_paid: null as number | null,
	starts_at: day(-1).toISOString(),
	ends_at: null as string | null,
	enabled: true,
};
type Link = { id: string; code: string } & Json;

const post = (body: unknown) =>
	req(admin.token, "POST", "/v1/admin/billing/links", body);
const patch = (id: string, body: unknown) =>
	req(admin.token, "PATCH", `/v1/admin/billing/links/${id}`, body);
async function make(over: Json = {}): Promise<Link> {
	const res = await post({ ...LINK, ...over });
	expect(res.status).toBe(201);
	return (await res.json()) as Link;
}
async function listed(id: string) {
	const res = await req(admin.token, "GET", "/v1/admin/billing/links");
	const { items } = (await res.json()) as { items: Link[] };
	return items.find((l) => l.id === id);
}
const open = (token: string, code: string) =>
	req(token, "GET", `/v1/billing/promo-links/${code}`);
const ANNUAL = {
	plan: "annual",
	price_cents: 30000,
	monthly_cycles: 6,
	allow_installments: true,
	max_installments: null as number | null,
	interest_free: false,
};
/** Asaas normal: cria o que pedirem; `pays` = cobranças já abertas. */
const okAsaas =
	(pays: Json[] = []): Asaas =>
	(path, method) => {
		if (method === "DELETE") return {};
		if (path === "/subscriptions") return { id: `sub-${calls.length}` };
		if (path === "/payments")
			return { id: `pay-${calls.length}`, invoiceUrl: "https://novo" };
		if (path.startsWith("/payments?"))
			return { data: pays.length ? pays : [{ invoiceUrl: "https://novo" }] };
		return { id: "x", status: "ACTIVE" };
	};

describe("painel: links de promoção", () => {
	it("só o administrador acessa", async () => {
		const { token } = await account();
		expect((await req(token, "GET", "/v1/admin/billing/links")).status).toBe(
			403,
		);
	});

	it("cria com código próprio; opções do outro plano são descartadas", async () => {
		const m = await make();
		expect(m).toMatchObject({
			status: "active",
			price_cents: 1990,
			monthly_cycles: 6,
			allow_installments: false,
			max_installments: null,
			interest_free: false,
			opened: 0,
		});
		const y = await make({
			...ANNUAL,
			emails: ["A@b.com", "a@B.com"],
			ends_at: day(3).toISOString(),
		});
		expect(y).toMatchObject({
			monthly_cycles: null,
			allow_installments: true,
			emails: ["a@b.com"],
		});
		expect(y.code).not.toBe(m.code);
		const logs =
			await sql`SELECT what, metadata FROM admin_audit_log WHERE target_id = ${y.id}`;
		expect(logs[0]).toMatchObject({
			what: "billing.link_created",
			metadata: { new: { code: y.code, emails: 1 } },
		});
	});

	it.each([
		[{ price_cents: 100 }, /mínimo/],
		[{ price_cents: 9900 }, /maior/],
		[{ ...ANNUAL, price_cents: 99000 }, /maior/],
		[{ plan: "semanal" }, /plano/],
		[{ emails: ["x"] }, /e-mail/],
		[{ max_paid: 0 }, /limite/i],
		[{ ...ANNUAL, max_installments: 1 }, /2 a 12/],
		[{ ...ANNUAL, max_installments: 13 }, /2 a 12/],
		[{ monthly_cycles: 99 }, /36/],
		[{ ends_at: day(-2).toISOString() }, /depois do início/],
		[{ name: " " }, /nome/],
	])("recusa %j", async (over, msg) => {
		const res = await post({ ...LINK, ...over });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(msg);
	});

	it("desliga e liga; edição inválida ou inexistente é recusada", async () => {
		const l = await make();
		const off = await patch(l.id, { enabled: false });
		expect(await off.json()).toMatchObject({ status: "off", code: l.code });
		expect(await (await patch(l.id, { enabled: true })).json()).toMatchObject({
			status: "active",
		});
		expect((await patch("x", { enabled: true })).status).toBe(400);
		expect((await patch(l.id, {})).status).toBe(400);
		expect((await patch(l.id, { price_cents: 9900 })).status).toBe(400);
		expect((await patch(crypto.randomUUID(), { enabled: true })).status).toBe(
			404,
		);
	});

	it("preço padrão baixou: ainda dá para desligar", async () => {
		const l = await make();
		await sql`UPDATE billing_settings SET monthly_cents = 1000`;
		expect((await patch(l.id, { enabled: false })).status).toBe(200);
		expect((await patch(l.id, { enabled: true })).status).toBe(400);
	});

	it("datas invertidas são recusadas mesmo com o link desligado", async () => {
		const l = await make({ enabled: false });
		const res = await patch(l.id, { ends_at: day(-5).toISOString() });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: "O fim precisa ser depois do início",
		});
	});

	it("limite não fica menor que o já pago", async () => {
		const l = await make({ max_paid: 5 });
		for (const a of [await account(), await account()]) {
			await sql`INSERT INTO promo_link_uses (link_id, business_id, paid_at) VALUES (${l.id}, ${a.id}, now())`;
		}
		expect((await patch(l.id, { max_paid: 1 })).status).toBe(400);
		expect(await (await patch(l.id, { max_paid: 2 })).json()).toMatchObject({
			status: "sold_out",
			paid: 2,
		});
	});
});

describe("abrir o link", () => {
	it("mostra só o plano e o preço do link e conta uma abertura por conta", async () => {
		const l = await make();
		const a = await account();
		for (const code of [l.code, l.code.toLowerCase()]) {
			const res = await open(a.token, code);
			expect(await res.json()).toEqual({
				code: l.code,
				message: "Só para você",
				plan: "monthly",
				price_cents: 1990,
				regular_cents: 6499,
				monthly_cycles: 6,
				installments: [],
				ends_at: null,
			});
		}
		expect(await listed(l.id)).toMatchObject({
			opened: 1,
			checkout: 0,
			paid: 0,
		});
	});

	it("anual com parcelas usa os juros do painel sobre o preço do link", async () => {
		await sql`UPDATE billing_settings SET installment_rates = '{"2": 0}'::jsonb`;
		const a = await account();
		const yes = await make({ ...ANNUAL, ends_at: day(3).toISOString() });
		expect(await (await open(a.token, yes.code)).json()).toMatchObject({
			plan: "annual",
			regular_cents: 64990,
			monthly_cycles: null,
			installments: [
				{ count: 2, installment_cents: 15000, total_cents: 30000 },
			],
		});
		const no = await make({ ...ANNUAL, allow_installments: false });
		expect(await (await open(a.token, no.code)).json()).toMatchObject({
			installments: [],
		});
	});

	it.each([
		["desligado", { enabled: false }, 410],
		["agendado", { starts_at: day(1).toISOString() }, 410],
		["para outro e-mail", { emails: ["outra@x.com"] }, 403],
	])("%s → recusa no app e no pagamento", async (_l, over, status) => {
		const l = await make(over);
		const a = await account();
		expect((await open(a.token, l.code)).status).toBe(status);
		expect((await checkout(a.token, { promo_code: l.code })).status).toBe(
			status,
		);
		expect(calls).toHaveLength(0);
	});

	it("encerrado, inexistente e conta sem cadastro", async () => {
		const l = await make();
		await sql`UPDATE promo_links SET ends_at = now() WHERE id = ${l.id}`;
		const a = await account();
		expect((await open(a.token, l.code)).status).toBe(410);
		expect((await open(a.token, "ZZZZZZZZ")).status).toBe(404);
		expect((await open(`${RUN}-ghost`, l.code)).status).toBe(404);
	});

	it.each([
		["em dia", { subscription_status: "active", paid_until: day(5) }],
		["piloto antigo", { subscription_status: "pilot" }],
	])("conta %s não usa", async (_l, f) => {
		const l = await make();
		const a = await account(f);
		expect((await open(a.token, l.code)).status).toBe(409);
	});

	it.each([
		["cancelada", { subscription_status: "canceled", paid_until: day(5) }],
		["atrasada", { subscription_status: "past_due", paid_until: day(-1) }],
		["em teste", { subscription_status: "pilot", trial_ends_at: day(5) }],
	])("conta %s pode usar", async (_l, f) => {
		const l = await make();
		const a = await account(f);
		expect((await open(a.token, l.code)).status).toBe(200);
	});
});

describe("pagar pelo link", () => {
	const paid = (a: { customer: string }, over: Json) =>
		pay("PAYMENT_CONFIRMED", {
			id: crypto.randomUUID(),
			customer: a.customer,
			dueDate: "2027-01-10",
			...over,
		});

	it("mensal: o link dita plano e preço, mesmo se o app pedir outro", async () => {
		const l = await make({ max_paid: 1 });
		const a = await account();
		asaas = okAsaas();
		const res = await checkout(a.token, {
			promo_code: l.code,
			plan: "annual",
			expected_cents: 1990,
		});
		expect(res.status).toBe(201);
		const sub = calls.find((c) => c.path === "/subscriptions");
		expect(sub?.body.value).toBe(19.9);
		const row = await bizRow(a.id);
		expect(row).toMatchObject({
			promo_link_id: l.id,
			promo_cycles: 6,
			plan_price_cents: 1990,
			plan_regular_cents: 6499,
		});
		expect(await listed(l.id)).toMatchObject({ checkout: 1, paid: 0 });

		// só o pagamento conta; as mensalidades seguintes não contam de novo
		for (let i = 0; i < 2; i++) {
			await paid(a, { subscription: row.asaas_subscription_id });
		}
		expect(await listed(l.id)).toMatchObject({ paid: 1, status: "sold_out" });

		// esgotado para os outros; quem usou não usa de novo
		const b = await account();
		expect((await open(b.token, l.code)).status).toBe(410);
		await sql`UPDATE businesses SET subscription_status = 'canceled' WHERE id = ${a.id}`;
		expect((await open(a.token, l.code)).status).toBe(409);
	});

	it("anual parcelado", async () => {
		await sql`UPDATE billing_settings SET installment_rates = '{"2": 0}'::jsonb`;
		const l = await make(ANNUAL);
		const a = await account();
		asaas = okAsaas();
		const res = await checkout(a.token, {
			promo_code: l.code,
			installments: 2,
		});
		expect(res.status).toBe(201);
		expect(calls.at(-1)?.body).toMatchObject({
			installmentCount: 2,
			totalValue: 300,
		});
		const row = await bizRow(a.id);
		await paid(a, { installment: row.annual_ref });
		expect(await listed(l.id)).toMatchObject({ paid: 1 });
	});

	it("sem juros até 3x: cobra só as parcelas do link; desligar não apaga", async () => {
		const l = await make({
			...ANNUAL,
			max_installments: 3,
			interest_free: true,
		});
		const a = await account();
		expect(await (await open(a.token, l.code)).json()).toMatchObject({
			installments: [
				{ count: 2, total_cents: 30000 },
				{ count: 3, total_cents: 30000 },
			],
		});
		asaas = okAsaas();
		const pay3 = await checkout(a.token, {
			promo_code: l.code,
			installments: 3,
			expected_cents: 30000,
		});
		expect(pay3.status).toBe(201);
		expect(calls.at(-1)?.body).toMatchObject({
			installmentCount: 3,
			totalValue: 300,
		});
		const b = await account();
		expect(
			(await checkout(b.token, { promo_code: l.code, installments: 4 })).status,
		).toBe(400);

		const off = await patch(l.id, { enabled: false });
		expect(await off.json()).toMatchObject({
			max_installments: 3,
			interest_free: true,
		});
	});

	it("preço do link mudou com a tela aberta → avisa", async () => {
		const l = await make();
		const a = await account();
		const res = await checkout(a.token, {
			promo_code: l.code,
			expected_cents: 1500,
		});
		expect(await res.json()).toMatchObject({ code: "price_changed" });
	});

	it("voltou pelo mesmo link: reabre a mesma cobrança", async () => {
		const l = await make();
		const a = await account({
			asaas_subscription_id: "sub_x",
			promo_link_id: l.id,
		});
		asaas = okAsaas([{ status: "PENDING", invoiceUrl: "u", value: 19.9 }]);
		expect((await checkout(a.token, { promo_code: l.code })).status).toBe(200);
		expect(await bizRow(a.id)).toMatchObject({ promo_cycles: 6 });

		// mudou os meses no painel antes de a pessoa pagar: vale o novo
		await patch(l.id, { monthly_cycles: null });
		expect((await checkout(a.token, { promo_code: l.code })).status).toBe(200);
		expect(await bizRow(a.id)).toMatchObject({ promo_cycles: null });

		// já pagou: as condições dela não mudam mais
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status)
			VALUES (${`c-${a.token}`}, ${a.id}, 'monthly', 'sub_x', 'paid')`;
		await patch(l.id, { monthly_cycles: 2 });
		expect((await checkout(a.token)).status).toBe(200);
		expect(await bizRow(a.id)).toMatchObject({ promo_cycles: null });
	});

	it.each([
		["mensal", { asaas_subscription_id: "sub_x" }, 29.9, {}],
		[
			"anual",
			{ annual_ref: "pay_x", annual_installments: 1 },
			649.9,
			{ plan: "annual" },
		],
	])(
		"link desligado: compra comum %s não reabre a cobrança dele",
		async (_l, f, value, body) => {
			const l = await make();
			await patch(l.id, { enabled: false });
			const a = await account({ ...f, promo_link_id: l.id });
			const pending = { status: "PENDING", invoiceUrl: "u", value };
			const base = okAsaas([pending]);
			asaas = (p, m, b) =>
				p === "/payments/pay_x" && m === "GET" ? pending : base(p, m, b);
			expect((await checkout(a.token, body)).status).toBe(201);
			expect(calls.some((c) => c.method === "DELETE")).toBe(true);
			expect(await bizRow(a.id)).toMatchObject({ promo_link_id: null });
		},
	);

	it("assinante atrasado troca a cobrança pelo preço do link", async () => {
		const l = await make();
		const a = await account({
			subscription_status: "past_due",
			paid_until: day(-1),
			asaas_subscription_id: "sub_x",
		});
		await sql`INSERT INTO billing_payments (asaas_payment_id, business_id, plan, ref, status)
			VALUES (${`p-${a.token}`}, ${a.id}, 'monthly', 'sub_x', 'paid')`;
		asaas = okAsaas([{ status: "OVERDUE", invoiceUrl: "u", value: 29.9 }]);
		expect((await checkout(a.token, { promo_code: l.code })).status).toBe(201);
		expect(await bizRow(a.id)).toMatchObject({ plan_price_cents: 1990 });
	});

	it("pagamento de outra cobrança não conta para o link", async () => {
		const l = await make();
		const a = await account({
			promo_link_id: l.id,
			asaas_subscription_id: "sub_x",
		});
		await paid(a, { subscription: "sub_antiga" });
		expect(await listed(l.id)).toMatchObject({ paid: 0 });
	});
});
