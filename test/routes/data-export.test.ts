/**
 * RF-S3-API (SPEC-seguranca-lgpd v1.0.0, ADR-5) — exportação de dados
 * (LGPD art. 18, II).
 *
 * GET /v1/me/export   (Bearer Firebase — titular)
 * GET /v1/admin/tenants/:id/export (platform_admin — painel)
 *
 * Integração REAL contra Postgres docker. Firebase mockado (verifyIdToken).
 */

import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());

vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { getDb } from "../../src/db/connection.js";
import { exportBusinessData } from "../../src/domain/data-export.js";
import { resetRateLimit } from "../../src/routes/public-booking.js";
import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:***@localhost:5433/minha_agenda_dev";

const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

let seq = 0;
const uid = () => `test-uid-exp-${Date.now()}-${seq++}`;
function authed(u: string) {
	verifyMock.mockImplementation(async (t: string) => {
		if (t !== u) throw new Error("invalid token");
		return { uid: u, email: `${u}@t.com`, name: "Pro Export" };
	});
	return { Authorization: `Bearer ${u}` };
}

async function bizIdOf(u: string): Promise<string> {
	const rows =
		await sql`SELECT business_id FROM users WHERE firebase_uid = ${u}`;
	return (rows[0] as { business_id: string } | undefined)?.business_id ?? "";
}

beforeEach(() => {
	resetRateLimit();
});

afterAll(async () => {
	const bizIds =
		await sql`SELECT id FROM businesses WHERE name LIKE 'Pro Export%' OR name LIKE 'Biz Exp%'`;
	for (const b of bizIds as unknown as { id: string }[]) {
		await sql`DELETE FROM support_ticket_messages WHERE ticket_id IN (
			SELECT id FROM support_tickets WHERE business_id = ${b.id})`;
		await sql`DELETE FROM support_tickets WHERE business_id = ${b.id}`;
		await sql`DELETE FROM transactions WHERE business_id = ${b.id}`;
		await sql`DELETE FROM charges WHERE business_id = ${b.id}`;
		await sql`DELETE FROM appointments WHERE business_id = ${b.id}`;
		await sql`DELETE FROM services WHERE business_id = ${b.id}`;
		await sql`DELETE FROM clients WHERE business_id = ${b.id}`;
	}
	await sql`DELETE FROM admin_audit_log WHERE who_user_id IN (
		SELECT id FROM users WHERE email LIKE 'admin-exp-%')`;
	await sql`DELETE FROM users WHERE email LIKE 'test-uid-exp-%' OR email LIKE 'admin-exp-%'`;
	await sql`DELETE FROM businesses WHERE name LIKE 'Pro Export%' OR name LIKE 'Biz Exp%'`;
	await sql.end();
});

describe("exportBusinessData (unitário)", () => {
	it("business inexistente → {} (sem vazar estrutura)", async () => {
		const db = getDb(DATABASE_URL);
		const out = await exportBusinessData(
			db,
			"00000000-0000-0000-0000-000000000000",
		);
		expect(out).toEqual({});
	});
});

describe("GET /v1/me/export", () => {
	it("401 sem token", async () => {
		const res = await app.request("/v1/me/export");
		expect(res.status).toBe(401);
	});

	it("404 se user não existe no Postgres", async () => {
		const h = authed(uid());
		const res = await app.request("/v1/me/export", { headers: h });
		expect(res.status).toBe(404);
	});

	it("200 com TODAS as seções do cascade; 429 na 2ª (rate limit 1/h)", async () => {
		const u = uid();
		const h = authed(u);
		const sync = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro Export Salao" }),
		});
		expect(sync.status).toBe(201);
		const bizId = await bizIdOf(u);
		expect(bizId).not.toBe("");

		// dados reais nas principais tabelas do cascade
		const svc = (await (
			await app.request("/v1/services", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({
					name: "Corte",
					duration_min: 30,
					price_cents: 5000,
				}),
			})
		).json()) as { id: string };
		const cli = await sql`
      INSERT INTO clients (business_id, name, phone_e164) VALUES (${bizId}, 'Ana', '+551****0111') RETURNING id`;
		const cliId = (cli[0] as { id: string }).id;
		await sql`
      INSERT INTO appointments (business_id, client_id, service_id, user_id, starts_at, ends_at)
      VALUES (${bizId}, ${cliId}, ${svc.id}, (SELECT id FROM users WHERE firebase_uid = ${u}), now() + interval '10 days', now() + interval '10 days 30 minutes')`;
		await sql`
      INSERT INTO transactions (business_id, type, amount_cents, category) VALUES (${bizId}, 'income', 5000, 'serviço')`;
		// ticket + mensagem: cobre a query de support_ticket_messages (RF-S3)
		const tk = await sql`
      INSERT INTO support_tickets (business_id, protocol_number, subject, created_by_user_id)
      VALUES (${bizId}, ${`T-EXP-${Date.now()}`}, 'Export LGPD', (SELECT id FROM users WHERE firebase_uid = ${u})) RETURNING id`;
		const tkId = (tk[0] as { id: string }).id;
		await sql`
      INSERT INTO support_ticket_messages (ticket_id, author_role, body)
      VALUES (${tkId}, 'subscriber', 'quero meu dump')`;

		const res = await app.request("/v1/me/export", { headers: h });
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.exported_at).toBeTruthy();
		// espelho do cascade do DELETE /auth/account
		expect(Object.keys(body)).toEqual(
			expect.arrayContaining([
				"business",
				"users",
				"clients",
				"appointments",
				"services",
				"service_kit_items",
				"transactions",
				"charges",
				"financial_goals",
				"cash_sessions",
				"loyalty_programs",
				"loyalty_cards",
				"notifications",
				"devices",
				"waitlist",
				"professional_links",
				"support_tickets",
				"support_ticket_messages",
				"working_hours",
				"promo_link_uses",
				"billing_payments",
				"billing_notices",
				"subscriptions",
				"message_templates",
				"time_offs",
			]),
		);
		const clients = body.clients as { name?: string }[];
		expect(clients.some((c) => c.name === "Ana")).toBe(true);

		// 2ª chamada dentro da mesma hora → 429 (dump é pesado)
		const again = await app.request("/v1/me/export", { headers: h });
		expect(again.status).toBe(429);
		const err = (await again.json()) as { error: string };
		expect(err.error).toContain("1 vez por hora");

		// limpeza (cascade manual — a rota de DELETE testaria de novo)
		await sql`DELETE FROM appointments WHERE business_id = ${bizId}`;
		await sql`DELETE FROM support_tickets WHERE business_id = ${bizId}`;
		await sql`DELETE FROM transactions WHERE business_id = ${bizId}`;
		await sql`DELETE FROM clients WHERE business_id = ${bizId}`;
		await sql`DELETE FROM services WHERE business_id = ${bizId}`;
	});
});

describe("GET /v1/admin/tenants/:id/export", () => {
	it("400 id inválido / 404 tenant inexistente / 403 sem platform_admin / 200 admin", async () => {
		const stamp = Date.now();
		// platform_admin + tenant "alheio" com user mas sem clients/services
		const internalId = (
			await sql`INSERT INTO businesses (name, slug, is_platform_internal, subscription_status)
				VALUES ('Biz Exp Internal', ${`exp-int-${stamp}`}, true, 'active') RETURNING id`
		)[0] as { id: string };
		const tenantId = (
			await sql`INSERT INTO businesses (name, slug, subscription_status)
				VALUES ('Biz Exp Tenant', ${`exp-ten-${stamp}`}, 'trial') RETURNING id`
		)[0] as { id: string };
		// tenant SEM nenhum user: cobre os ramos userIds.length === 0
		const emptyId = (
			await sql`INSERT INTO businesses (name, slug, subscription_status)
				VALUES ('Biz Exp Empty', ${`exp-emp-${stamp}`}, 'trial') RETURNING id`
		)[0] as { id: string };
		const adminToken = `admin-exp-${stamp}`;
		const ownerToken = `test-uid-exp-${stamp}`;
		await sql`INSERT INTO users (business_id, firebase_uid, email, name, role)
			VALUES (${internalId.id}, ${adminToken}, ${adminToken + "@t.com"}, 'Admin', 'platform_admin')`;
		await sql`INSERT INTO users (business_id, firebase_uid, email, name, role)
			VALUES (${tenantId.id}, ${ownerToken}, ${ownerToken + "@t.com"}, 'Dono', 'owner')`;

		const bad = await app.request("/v1/admin/tenants/nao-uuid/export", {
			headers: authed(adminToken),
		});
		expect(bad.status).toBe(400);

		const missing = await app.request(
			"/v1/admin/tenants/00000000-0000-0000-0000-000000000000/export",
			{ headers: authed(adminToken) },
		);
		expect(missing.status).toBe(404);

		// internal não tem titular → 404 mesmo para admin
		const internal = await app.request(
			`/v1/admin/tenants/${internalId.id}/export`,
			{
				headers: authed(adminToken),
			},
		);
		expect(internal.status).toBe(404);

		// owner comum NÃO exporta tenant alheio (guard platform_admin)
		const forbidden = await app.request(
			`/v1/admin/tenants/${tenantId.id}/export`,
			{
				headers: authed(ownerToken),
			},
		);
		expect(forbidden.status).toBe(403);

		// platform_admin exporta tenant "alheio" — OK (art.18 II via painel)
		const ok = await app.request(`/v1/admin/tenants/${tenantId.id}/export`, {
			headers: authed(adminToken),
		});
		expect(ok.status).toBe(200);
		const body = (await ok.json()) as Record<string, unknown>;
		expect(Array.isArray(body.business)).toBe(true);
		expect(Array.isArray(body.users)).toBe(true);
		// sem clients/services/tickets: ramos vazios do export
		expect(body.clients).toEqual([]);
		expect(body.services).toEqual([]);

		// tenant SEM users: devices/working_hours vazios
		const empty = await app.request(`/v1/admin/tenants/${emptyId.id}/export`, {
			headers: authed(adminToken),
		});
		expect(empty.status).toBe(200);
		const emptyBody = (await empty.json()) as Record<string, unknown>;
		expect(emptyBody.users).toEqual([]);
		expect(emptyBody.devices).toEqual([]);
		expect(emptyBody.working_hours).toEqual([]);

		// auditoria: ip gravado como HASH (16 hex), nunca plaintext
		const audit = await sql`SELECT ip FROM admin_audit_log
			WHERE what = 'tenant.export' AND target_id = ${tenantId.id} ORDER BY occurred_at DESC LIMIT 1`;
		expect(audit[0]?.ip).toMatch(/^[0-9a-f]{16}$/);

		await sql`DELETE FROM users WHERE business_id IN (${internalId.id}, ${tenantId.id})`;
		await sql`DELETE FROM businesses WHERE id IN (${internalId.id}, ${tenantId.id}, ${emptyId.id})`;
	});
});
