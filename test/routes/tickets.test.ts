/**
 * SPEC-tickets-mvp: rotas de chamados (assinante) + admin. Banco real (:5433),
 * Firebase mockado. Cobertura: dono do business, rate limit 5/dia, thread seed,
 * transições de status, in_progress automático, 400 em resolved/closed,
 * reabertura, 403 cross-business, audit_log.
 */
import postgres from "postgres";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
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
const uid = () => `tk-${Date.now()}-${seq++}`;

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
	otherToken: string;
	ownerUserId: string;
	tenantId: string;
	otherTenantId: string;
	otherUserId: string;
	ticketId?: string;
};

let f: Fix | null = null;

async function fixture(): Promise<Fix> {
	const adminToken = uid();
	const ownerToken = uid();
	const otherToken = uid();

	const tenantRows = await sqlx`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES ('Studio Chamados', ${`tkt-${adminToken}`}, 'active')
		RETURNING id`;
	const tenantId = tenantRows[0]?.id as string;
	const otherRows = await sqlx`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES ('Barbearia X', ${`tkt-other-${adminToken}`}, 'active')
		RETURNING id`;
	const otherTenantId = otherRows[0]?.id as string;

	const ownerUser = await sqlx`
		INSERT INTO users (firebase_uid, name, email, business_id, role)
		VALUES (${ownerToken}, 'Owner', ${ownerToken}@t.com, ${tenantId}, 'owner')
		RETURNING id`;
	const otherUser = await sqlx`
		INSERT INTO users (firebase_uid, name, email, business_id, role)
		VALUES (${otherToken}, 'Other', ${otherToken}@t.com, ${otherTenantId}, 'owner')
		RETURNING id`;
	// admin platform_admin (business interno)
	await sqlx`
		INSERT INTO businesses (name, slug, is_platform_internal, subscription_status)
		VALUES ('AGENVA Platform', ${`int-${adminToken}`}, true, 'active')`;

	await sqlx`
		UPDATE users SET role = 'platform_admin'
		WHERE firebase_uid = ${adminToken}
		OR id NOT IN (
			SELECT id FROM users WHERE firebase_uid IN (${ownerToken}, ${otherToken})
		) AND email IS NULL`;

	const adminUser = await sqlx`
		INSERT INTO users (firebase_uid, name, email, business_id, role)
		VALUES (${adminToken}, 'Admin', ${adminToken}@t.com, ${tenantId}, 'platform_admin')
		RETURNING id`;

	return {
		adminToken,
		ownerToken,
		otherToken,
		ownerUserId: ownerUser[0]?.id as string,
		tenantId,
		otherTenantId,
		otherUserId: otherUser[0]?.id as string,
	};
}

function fx(): Fix {
	if (!f) throw new Error("fixture não criada");
	return f;
}

beforeAll(async () => {
	await sqlx`SELECT 1`;
});
afterEach(async () => {
	f = null;
});
afterAll(async () => {
	await sqlx.end({ timeout: 3 });
});

beforeEach(async () => {
	f = await fixture();
});

describe("POST /v1/tickets — assinante abre chamado", () => {
	it("201 com thread seed e audit", async () => {
		const fix = fx();
		const res = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Dúvida de agendamento", body: "Não consigo ver horários livres." }),
		});
		expect(res.status).toBe(201);
		const json = (await res.json()) as { id: string; status: string; thread: unknown[] };
		expect(json.status).toBe("open");
		expect(json.thread).toHaveLength(1);
		const thread = json.thread as { author_role: string; body: string }[];
		expect(thread[0]?.author_role).toBe("subscriber");
		expect(thread[0]?.body).toContain("Não consigo ver horários");

		const audit = await sqlx`
			SELECT count(*)::int AS n FROM admin_audit_log
			WHERE target_id = ${json.id} AND what = 'ticket.create'`;
		expect(audit[0]?.n).toBe(1);
	});

	it("valida assunto 3–140 e body 5–2000", async () => {
		const fix = fx();
		const bad1 = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "ok", body: "abc" }),
		});
		expect(bad1.status).toBe(400);
		const bad2 = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "a".repeat(141), body: "mensagem valida aqui" }),
		});
		expect(bad2.status).toBe(400);
		const bad3 = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "ab", body: "mensagem valida aqui" }),
		});
		expect(bad3.status).toBe(400);
	});

	it("rate limit: 6º ticket no mesmo dia → 429", async () => {
		const fix = fx();
		const create = () =>
			app.request("/v1/tickets", {
				method: "POST",
				headers: authedAs(fix.ownerToken),
				body: JSON.stringify({ subject: "Chamado X", body: "mensagem válida do teste" }),
			});
		for (let i = 0; i < 5; i++) {
			const r = await create();
			expect(r.status).toBe(201);
		}
		const sixth = await create();
		expect(sixth.status).toBe(429);
	});
});

describe("GET /v1/tickets — lista do próprio business", () => {
	it("retorna só tickets do próprio business", async () => {
		const fix = fx();
		// ticket de outro business direto no banco (não via API)
		await sqlx`
			INSERT INTO support_tickets (business_id, subject, created_by_user_id)
			VALUES (${fix.otherTenantId}, 'Segredo do outro', ${fix.otherUserId})`;
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Meu chamado", body: "mensagem válida de teste" }),
		});
		const res = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		expect(res.status).toBe(200);
		const json = (await res.json()) as { items: { subject: string }[] };
		expect(json.items).toHaveLength(1);
		expect(json.items[0]?.subject).toBe("Meu chamado");
	});
});

describe("GET /v1/tickets/:id — thread", () => {
	it("vista do dono e 404 de outro business", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Thread test", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		const ok = await app.request(`/v1/tickets/${id}`, { headers: authedAs(fix.ownerToken) });
		expect(ok.status).toBe(200);
		const seen = await app.request(`/v1/tickets/${id}`, { headers: authedAs(fix.otherToken) });
		expect(seen.status).toBe(404);
	});
});

describe("POST /v1/tickets/:id/messages — reabre se resolved/closed", () => {
	it("assinante responde em resolved → reabre para open", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Reaberta", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		// staff resolve
		await app.request(`/v1/admin/tickets/${id}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ status: "resolved" }),
		});
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "Ainda não funcionou, por favor verificar." }),
		});
		expect(res.status).toBe(201);
		const after = (await app.request(`/v1/tickets/${id}`, {
			headers: authedAs(fix.ownerToken),
		})) as Response;
		expect(after.status).toBe(200);
		expect(((await after.json()) as { status: string }).status).toBe("open");
	});

	it("assinante não vê ticket de outro business (404)", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Dono test", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.otherToken),
			body: JSON.stringify({ body: "intruso" }),
		});
		expect(res.status).toBe(404);
	});
});

describe("GET /v1/admin/tickets — painel", () => {
	it("403 para usuário comum; lista com filtro por status", async () => {
		const fix = fx();
		const forbidden = await app.request("/v1/admin/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		expect(forbidden.status).toBe(403);

		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Listar me", body: "mensagem válida de teste" }),
		});
		const res = await app.request("/v1/admin/tickets?status=open", {
			headers: authedAs(fix.adminToken),
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			items: { business_name: string; subject: string; last_message: string }[];
			total: number;
		};
		expect(json.total).toBe(1);
		expect(json.items[0]?.business_name).toBe("Studio Chamados");
		expect(json.items[0]?.last_message).toContain("mensagem válida de teste");

		const none = await app.request("/v1/admin/tickets?status=closed", {
			headers: authedAs(fix.adminToken),
		});
		expect(((await none.json()) as { total: number }).total).toBe(0);
	});

	it("valida query", async () => {
		const fix = fx();
		const bad = await app.request("/v1/admin/tickets?page=0", {
			headers: authedAs(fix.adminToken),
		});
		expect(bad.status).toBe(400);
		const bad2 = await app.request(`/v1/admin/tickets?q=${"a".repeat(121)}`, {
			headers: authedAs(fix.adminToken),
		});
		expect(bad2.status).toBe(400);
		const bad3 = await app.request(`/v1/admin/tickets?status=${"a".repeat(21)}`, {
			headers: authedAs(fix.adminToken),
		});
		expect(bad3.status).toBe(400);
	});
});

describe("PATCH /v1/admin/tickets/:id — transições", () => {
	it("open→in_progress→resolved→closed→open; audit em cada", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Transicoes", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;

		const patch = (status: string) =>
			app.request(`/v1/admin/tickets/${id}`, {
				method: "PATCH",
				headers: authedAs(fix.adminToken),
				body: JSON.stringify({ status }),
			});

		expect((await patch("in_progress")).status).toBe(200);
		expect((await patch("resolved")).status).toBe(200);
		expect((await patch("closed")).status).toBe(200);
		expect((await patch("open")).status).toBe(200);
		// transição inválida → 400
		const bad = await patch("canceled");
		expect(bad.status).toBe(400);

		const audits = await sqlx`
			SELECT what FROM admin_audit_log WHERE target_id = ${id} ORDER BY occurred_at`;
		const whats = audits.map((r) => r.what);
		expect(whats.filter((w) => w === "ticket.status").length).toBe(4);
	});

	it("400 em PATCH com status inválido", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Invalid patch", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const res = await app.request(`/v1/admin/tickets/${json.items[0]!.id}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ status: "banana" }),
		});
		expect(res.status).toBe(400);
	});

	it("404 para inexistente", async () => {
		const fix = fx();
		const res = await app.request(`/v1/admin/tickets/${"00000000-0000-4000-8000-000000000000"}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ status: "open" }),
		});
		expect(res.status).toBe(404);
	});
});

describe("POST /v1/admin/tickets/:id/messages — staff responde", () => {
	it("vira in_progress automático e audit", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Responder", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;

		const res = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "Olá! Já estamos verificando." }),
		});
		expect(res.status).toBe(201);
		const detailRes = await app.request(`/v1/admin/tickets/${id}`, {
			headers: authedAs(fix.adminToken),
		});
		expect(detailRes.status).toBe(200);
		const detail = (await detailRes.json()) as {
			status: string;
			thread: { author_role: string }[];
		};
		expect(detail.status).toBe("in_progress");
		expect(detail.thread.some((m) => m.author_role === "staff")).toBe(true);
		const audits = await sqlx`
			SELECT what FROM admin_audit_log WHERE target_id = ${id}`;
		expect(audits.some((r) => r.what === "ticket.create")).toBe(true);
	});

	it("400 em resolved/closed — assinante não responde", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Fechado", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		await app.request(`/v1/admin/tickets/${id}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ status: "closed" }),
		});
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "Quero reabrir isso!" }),
		});
		expect(res.status).toBe(400);
	});

	it("staff responde em closed → 400 (transição explícita primeiro)", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Staff closed", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		await app.request(`/v1/admin/tickets/${id}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ status: "closed" }),
		});
		const res = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "Resposta pós-encerramento" }),
		});
		expect(res.status).toBe(400);
	});

	it("valida body 5–2000", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Validar msg", body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", { headers: authedAs(fix.ownerToken) });
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		const short = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "abc" }),
		});
		expect(short.status).toBe(400);
		const long = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "a".repeat(2001) }),
		});
		expect(long.status).toBe(400);
	});
});
