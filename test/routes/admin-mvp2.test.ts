/**
 * Testes SPEC-admin-mvp2 (RF-01/02/04): listas de usuários, assinantes e
 * vínculos de profissionais. Banco de teste real (:5433), Firebase mockado.
 * Cobertura: guard 403 owner comum, listagem exclui business interno, busca,
 * filtro de status, paginação, validação de query.
 */
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:***@localhost:5433/minha_agenda_dev";

const sqlx = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

let seq = 0;
const uid = () => `mvp2-${Date.now()}-${seq++}`;

function authedAs(token: string) {
	verifyMock.mockImplementation(async (t: string) => {
		if (t !== token) throw new Error("invalid");
		return { uid: token, email: `${token}@t.com`, name: "User" };
	});
	return { Authorization: `Bearer ${token}` };
}

type Fix = {
	adminToken: string;
	ownerToken: string;
	internalId: string;
	tenantId: string;
	secondId: string;
	adminUserId: string;
	ownerUserId: string;
	secondUserId: string;
	subscriptionId: string;
	linkId: string;
};

async function fixture(): Promise<Fix> {
	const adminToken = uid();
	const ownerToken = uid();

	const internalRows = await sqlx`
		INSERT INTO businesses (name, slug, is_platform_internal, subscription_status)
		VALUES ('AGENVA Platform', ${`internal-${adminToken}`}, true, 'active')
		RETURNING id`;
	const internalId = internalRows[0]?.id as string;
	const tenantRows = await sqlx`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES ('Studio MVP2', ${`studio-${adminToken}`}, 'trial')
		RETURNING id`;
	const tenantId = tenantRows[0]?.id as string;
	const secondRows = await sqlx`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES ('Barber MVP2', ${`barber-${adminToken}`}, 'active')
		RETURNING id`;
	const secondId = secondRows[0]?.id as string;

	const adminRows = await sqlx`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${internalId}, ${adminToken}, ${`${adminToken}@t.com`}, 'Admin', 'platform_admin')
		RETURNING id`;
	const adminUserId = adminRows[0]?.id as string;
	const ownerRows = await sqlx`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${tenantId}, ${ownerToken}, ${`${ownerToken}@t.com`}, 'Dono Studio', 'owner')
		RETURNING id`;
	const ownerUserId = ownerRows[0]?.id as string;
	const secondUserRows = await sqlx`
		INSERT INTO users (business_id, firebase_uid, email, name, role)
		VALUES (${secondId}, ${`${ownerToken}-b`}, ${`${ownerToken}-b@t.com`}, 'Dono Barber', 'owner')
		RETURNING id`;
	const secondUserId = secondUserRows[0]?.id as string;

	const subRows = await sqlx`
		INSERT INTO subscriptions (business_id, platform, external_id, status)
		VALUES (${secondId}, 'asaas', ${`sub-${adminToken}`}, 'active')
		RETURNING id`;
	const subscriptionId = subRows[0]?.id as string;
	// cobrança nova: fica no próprio estabelecimento
	await sqlx`UPDATE businesses SET plan = 'monthly', asaas_subscription_id = ${`sub-${adminToken}`},
		plan_price_cents = 2990 WHERE id = ${secondId}`;

	const linkRows = await sqlx`
		INSERT INTO professional_links (aggregator_business_id, professional_user_id, status, requested_by)
		VALUES (${secondId}, ${ownerUserId}, 'active', 'aggregator')
		RETURNING id`;
	const linkId = linkRows[0]?.id as string;

	return {
		adminToken,
		ownerToken,
		internalId,
		tenantId,
		secondId,
		adminUserId,
		ownerUserId,
		secondUserId,
		subscriptionId,
		linkId,
	};
}

async function cleanup(f: Fix) {
	await sqlx`
		DELETE FROM professional_links WHERE aggregator_business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${f.adminToken}%`})`;
	await sqlx`
		DELETE FROM subscriptions WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${f.adminToken}%`})`;
	await sqlx`
		DELETE FROM users WHERE business_id IN (
			SELECT id FROM businesses WHERE slug LIKE ${`%${f.adminToken}%`})`;
	await sqlx`DELETE FROM businesses WHERE slug LIKE ${`%${f.adminToken}%`}`;
}

let f: Fix | undefined;

function fx(): Fix {
	if (!f) throw new Error("fixture não criada");
	return f;
}
afterEach(async () => {
	if (f) await cleanup(f);
	f = undefined;
});
beforeAll(async () => {
	await sqlx`SELECT 1`;
});
afterAll(async () => {
	await sqlx.end();
});

describe("GET /v1/admin/users (RF-01)", () => {
	it("owner comum → 403 Acesso restrito", async () => {
		f = await fixture();
		const fix = fx();
		const res = await app.request("/v1/admin/users", {
			headers: authedAs(fix.ownerToken),
		});
		expect(res.status).toBe(403);
	});

	it("admin: lista usuários, exclui business interno, traz estabelecimento", async () => {
		f = await fixture();
		const fix = fx();
		const res = await app.request("/v1/admin/users?page=1&page_size=50", {
			headers: authedAs(fix.adminToken),
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			items: { email: string; business_name: string; role: string }[];
			total: number;
		};
		const emails = json.items.map((i) => i.email);
		// usuários do tenant criados pelo fixture aparecem, admin interno não
		expect(emails).toContain(`${fix.ownerToken}@t.com`);
		expect(emails).toContain(`${fix.ownerToken}-b@t.com`);
		expect(emails).not.toContain(`${fix.adminToken}@t.com`);
		const owner = json.items.find((i) => i.email === `${fix.ownerToken}@t.com`);
		expect(owner?.business_name).toBe("Studio MVP2");
		expect(owner?.role).toBe("owner");
	});

	it("busca por nome encontra; paginação inválida → 400", async () => {
		f = await fixture();
		const fix = fx();
		const h = authedAs(fix.adminToken);
		const found = await app.request(
			`/v1/admin/users?q=${encodeURIComponent("Dono Studio")}`,
			{ headers: h },
		);
		const json = (await found.json()) as { items: { name: string }[] };
		expect(json.items.length).toBe(1);
		expect(json.items[0]!.name).toBe("Dono Studio");

		const bad = await app.request("/v1/admin/users?page=0", { headers: h });
		expect(bad.status).toBe(400);
	});
});

describe("GET /v1/admin/subscribers (RF-02)", () => {
	it("owner comum → 403", async () => {
		f = await fixture();
		const fix = fx();
		const res = await app.request("/v1/admin/subscribers", {
			headers: authedAs(fix.ownerToken),
		});
		expect(res.status).toBe(403);
	});

	it("admin: lista assinaturas com business, filtro por status", async () => {
		f = await fixture();
		const fix = fx();
		const res = await app.request(
			`/v1/admin/subscribers?status=active&q=sub-${fix.adminToken}`,
			{ headers: authedAs(fix.adminToken) },
		);
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			items: {
				business_name: string;
				external_id: string;
				status: string;
				platform: string;
			}[];
			total: number;
		};
		expect(json.items.length).toBe(1);
		expect(json.items[0]!.business_name).toBe("Barber MVP2");
		expect(json.items[0]!.external_id).toBe(`sub-${fix.adminToken}`);
		expect(json.items[0]!.status).toBe("active");
		expect(json.items[0]!.platform).toBe("asaas");
	});

	it("situação que vale agora: em dia, 3 dias de tolerância, vencida e cancelada", async () => {
		f = await fixture();
		const fix = fx();
		const h = authedAs(fix.adminToken);
		const q = `sub-${fix.adminToken}`;
		const list = async (status = "") => {
			const res = await app.request(
				`/v1/admin/subscribers?q=${q}${status ? `&status=${status}` : ""}`,
				{ headers: h },
			);
			return (await res.json()) as {
				items: {
					status: string;
					canceled: boolean;
					plan: string;
					price_cents: number;
				}[];
				total: number;
			};
		};
		const set = (status: string, days: number) =>
			sqlx`UPDATE businesses SET subscription_status = ${status},
				paid_until = now() + ${`${days} days`}::interval WHERE id = ${fix.secondId}`;

		await set("active", -1); // venceu ontem: ainda na tolerância
		expect((await list("active")).total).toBe(1);
		expect((await list()).items[0]).toMatchObject({
			status: "active",
			plan: "monthly",
			price_cents: 2990,
			canceled: false,
		});
		await set("active", -5);
		expect((await list("active")).total).toBe(0);
		expect((await list("past_due")).items[0]?.status).toBe("past_due");
		await set("canceled", 10);
		expect((await list("canceled")).items[0]).toMatchObject({
			status: "active",
			canceled: true,
		});
		await sqlx`UPDATE businesses SET subscription_status = 'past_due', paid_until = NULL
			WHERE id = ${fix.secondId}`;
		expect((await list("past_due")).total).toBe(1);
		expect((await list("nada")).total).toBeUndefined();
	});

	it("sem busca lista todos; anual mostra o id da compra anual", async () => {
		f = await fixture();
		const fix = fx();
		await sqlx`UPDATE businesses SET plan = 'annual', asaas_subscription_id = NULL,
			annual_ref = ${`ins-${fix.adminToken}`}, annual_installments = 12 WHERE id = ${fix.secondId}`;
		const h = authedAs(fix.adminToken);
		const all = await app.request("/v1/admin/subscribers?page_size=1", {
			headers: h,
		});
		expect(all.status).toBe(200);
		expect(((await all.json()) as { total: number }).total).toBeGreaterThan(0);
		const res = await app.request(
			`/v1/admin/subscribers?q=ins-${fix.adminToken}`,
			{ headers: h },
		);
		const json = (await res.json()) as {
			items: { external_id: string; plan: string; installments: number }[];
		};
		expect(json.items[0]).toMatchObject({
			external_id: `ins-${fix.adminToken}`,
			plan: "annual",
			installments: 12,
		});
	});

	it("quem nunca pagou não aparece; busca pelo e-mail do dono", async () => {
		f = await fixture();
		const fix = fx();
		const h = authedAs(fix.adminToken);
		const res = await app.request(
			`/v1/admin/subscribers?q=${encodeURIComponent(`${fix.ownerToken}`)}`,
			{ headers: h },
		);
		const json = (await res.json()) as { items: { business_name: string }[] };
		// Studio (dono = ownerToken) está em teste e nunca pagou; Barber (dono
		// ownerToken-b) pagou
		expect(json.items.map((i) => i.business_name)).toEqual(["Barber MVP2"]);
	});
});

describe("GET /v1/admin/professional-links (RF-04)", () => {
	it("owner comum → 403", async () => {
		f = await fixture();
		const fix = fx();
		const res = await app.request("/v1/admin/professional-links", {
			headers: authedAs(fix.ownerToken),
		});
		expect(res.status).toBe(403);
	});

	it("admin: lista vínculo com profissional e estabelecimento; business_id inválido → 400", async () => {
		f = await fixture();
		const fix = fx();
		const h = authedAs(fix.adminToken);
		const res = await app.request(
			`/v1/admin/professional-links?business_id=${fix.secondId}`,
			{ headers: h },
		);
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			items: {
				business_name: string;
				professional_name: string;
				status: string;
			}[];
			total: number;
		};
		expect(json.items.length).toBe(1);
		expect(json.items[0]!.business_name).toBe("Barber MVP2");
		expect(json.items[0]!.professional_name).toBe("Dono Studio");
		expect(json.items[0]!.status).toBe("active");

		const bad = await app.request(
			"/v1/admin/professional-links?business_id=xyz",
			{
				headers: h,
			},
		);
		expect(bad.status).toBe(400);
	});
});

describe("validação e filtros das listas administrativas", () => {
	it.each([
		"/users?page=0",
		`/users?q=${"a".repeat(121)}`,
		"/subscribers?page=0",
		`/subscribers?q=${"a".repeat(121)}`,
		`/subscribers?status=${"a".repeat(21)}`,
		"/professional-links?page=0",
		`/professional-links?status=${"a".repeat(21)}`,
	])("rejeita query inválida em %s", async (path) => {
		f = await fixture();
		const res = await app.request(`/v1/admin${path}`, {
			headers: authedAs(fx().adminToken),
		});
		expect(res.status).toBe(400);
	});

	it("busca assinantes por estabelecimento e id externo e informa expiração", async () => {
		f = await fixture();
		const fix = fx();
		const h = authedAs(fix.adminToken);
		for (const q of ["Barber MVP2", `sub-${fix.adminToken}`]) {
			const res = await app.request(
				`/v1/admin/subscribers?q=${encodeURIComponent(q)}`,
				{ headers: h },
			);
			const json = (await res.json()) as {
				items: { id: string; expires_at: string | null }[];
				total: number;
			};
			expect(res.status).toBe(200);
			expect(json.total).toBe(1);
			expect(json.items[0]?.expires_at).toBeNull();
		}
		await sqlx`UPDATE businesses SET paid_until = '2030-01-01T00:00:00Z' WHERE id = ${fix.secondId}`;
		const res = await app.request(
			`/v1/admin/subscribers?q=${encodeURIComponent(`sub-${fix.adminToken}`)}`,
			{ headers: h },
		);
		const json = (await res.json()) as { items: { expires_at: string }[] };
		expect(json.items[0]?.expires_at).toBe("2030-01-01T00:00:00.000Z");
	});

	it("lista vínculos sem filtros e aplica status", async () => {
		f = await fixture();
		const fix = fx();
		const h = authedAs(fix.adminToken);
		for (const query of [
			"",
			"?status=active",
			`?business_id=${fix.secondId}&status=active`,
		]) {
			const res = await app.request(`/v1/admin/professional-links${query}`, {
				headers: h,
			});
			const json = (await res.json()) as {
				items: { id: string }[];
				total: number;
			};
			expect(res.status).toBe(200);
			expect(json.items.some((item) => item.id === fix.linkId)).toBe(true);
			expect(json.total).toBeGreaterThan(0);
		}
		const res = await app.request(
			`/v1/admin/professional-links?business_id=${fix.secondId}&status=pending`,
			{ headers: h },
		);
		const json = (await res.json()) as { items: unknown[]; total: number };
		expect(json).toMatchObject({ items: [], total: 0 });
	});
});
