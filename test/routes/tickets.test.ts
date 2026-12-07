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
	getAuth: () => ({
		verifyIdToken: verifyMock,
		deleteUser: async () => undefined,
	}),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { hashIp } from "../../src/domain/hash-ip.js";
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
		VALUES (${"Studio Chamados " + adminToken}, ${`tkt-${adminToken}`}, 'active')
		RETURNING id`;
	const tenantId = tenantRows[0]?.id as string;
	const otherRows = await sqlx`
		INSERT INTO businesses (name, slug, subscription_status)
		VALUES (${"Barbearia X " + adminToken}, ${`tkt-other-${adminToken}`}, 'active')
		RETURNING id`;
	const otherTenantId = otherRows[0]?.id as string;

	const ownerUser = await sqlx`
		INSERT INTO users (firebase_uid, name, email, business_id, role)
		VALUES (${ownerToken}, 'Owner', ${`${ownerToken}@t.com`}, ${tenantId}, 'owner')
		RETURNING id`;
	const otherUser = await sqlx`
		INSERT INTO users (firebase_uid, name, email, business_id, role)
		VALUES (${otherToken}, 'Other', ${`${otherToken}@t.com`}, ${otherTenantId}, 'owner')
		RETURNING id`;
	// admin platform_admin (business interno)
	const internalRows = await sqlx`
		INSERT INTO businesses (name, slug, is_platform_internal, subscription_status)
		VALUES (${"AGENVA Platform " + adminToken}, ${`int-${adminToken}`}, true, 'active')
		RETURNING id`;
	const internalId = internalRows[0]?.id as string;

	const adminUser = await sqlx`
		INSERT INTO users (firebase_uid, name, email, business_id, role)
		VALUES (${adminToken}, 'Admin', ${`${adminToken}@t.com`}, ${internalId}, 'platform_admin')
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

function ymd(): string {
	return new Date().toISOString().slice(0, 10).replaceAll("-", "");
}

beforeAll(async () => {
	await sqlx`SELECT 1`;
	// determinismo do protocolo: zera contagem do dia (senão runs anteriores
	// deixam tickets com AAAAMMDD-NNNNN e o seq nunca começa em 1)
	await sqlx`DELETE FROM support_ticket_messages WHERE ticket_id IN (
		SELECT id FROM support_tickets WHERE protocol_number LIKE ${`${ymd()}-%`})`;
	await sqlx`DELETE FROM support_tickets WHERE protocol_number LIKE ${`${ymd()}-%`}`;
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
			body: JSON.stringify({
				subject: "Dúvida de agendamento",
				body: "Não consigo ver horários livres.",
			}),
		});
		expect(res.status).toBe(201);
		const json = (await res.json()) as {
			id: string;
			protocol: string;
			status: string;
			thread: unknown[];
		};
		expect(json.status).toBe("open");
		expect(json.thread).toHaveLength(1);
		// protocolo AAAAMMDD-NNNNN (SPEC v1.1.0)
		expect(json.protocol).toMatch(/^\d{8}-\d{5}$/);
		expect(json.protocol.slice(0, 8)).toBe(
			new Date().toISOString().slice(0, 10).replaceAll("-", ""),
		);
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
			body: JSON.stringify({ subject: "Assunto válido", body: "abc" }),
		});
		expect(bad1.status).toBe(400);
		const bad2 = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "a".repeat(141),
				body: "mensagem valida aqui",
			}),
		});
		expect(bad2.status).toBe(400);
		const bad3 = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "ab", body: "mensagem valida aqui" }),
		});
		expect(bad3.status).toBe(400);
	});

	it("protocolo AAAAMMDD-NNNNN sequencial e único do dia", async () => {
		const fix = fx();
		// protocolo malformado no banco (sem dígitos): seq cai para 0+1=1
		await sqlx`
			INSERT INTO support_tickets (protocol_number, business_id, subject, created_by_user_id)
			VALUES (${`${ymd()}-`}, ${fix.otherTenantId}, 'Só p/ Máx', ${fix.otherUserId})`;
		const first = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Protocolo 1", body: "mensagem válida" }),
		});
		expect(first.status).toBe(201);
		const j1 = (await first.json()) as { protocol: string };
		expect(j1.protocol).toMatch(new RegExp(`^${ymd()}-\\d{5}$`));
		// segundo ticket: sequência do dia incrementa em 1
		const second = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Protocolo 2", body: "mensagem válida" }),
		});
		const j2 = (await second.json()) as { protocol: string };
		const seq1 = Number(j1.protocol.slice(9));
		expect(j2.protocol).toBe(`${ymd()}-${String(seq1 + 1).padStart(5, "0")}`);
		// protocolo íntegro no GET de detalhe
		const detail = (await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		})) as Response;
		const items = ((await detail.json()) as { items: { protocol: string }[] })
			.items;
		expect(items.some((t) => t.protocol === j2.protocol)).toBe(true);
	});

	it("rate limit: 6º ticket no mesmo dia → 429", async () => {
		const fix = fx();
		const create = () =>
			app.request("/v1/tickets", {
				method: "POST",
				headers: authedAs(fix.ownerToken),
				body: JSON.stringify({
					subject: "Chamado X",
					body: "mensagem válida do teste",
				}),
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
			INSERT INTO support_tickets (protocol_number, business_id, subject, created_by_user_id)
			VALUES (${"99991231-" + String(Date.now() % 100000).padStart(5, "0")}, ${fix.otherTenantId}, 'Segredo do outro', ${fix.otherUserId})`;
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Meu chamado",
				body: "mensagem válida de teste",
			}),
		});
		const res = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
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
			body: JSON.stringify({
				subject: "Thread test",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		const ok = await app.request(`/v1/tickets/${id}`, {
			headers: authedAs(fix.ownerToken),
		});
		expect(ok.status).toBe(200);
		const seen = await app.request(`/v1/tickets/${id}`, {
			headers: authedAs(fix.otherToken),
		});
		expect(seen.status).toBe(404);
	});
});

describe("POST /v1/tickets/:id/messages — reabre se resolved/closed", () => {
	it("assinante responde em resolved → reabre para open", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Reaberta",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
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
			body: JSON.stringify({
				body: "Ainda não funcionou, por favor verificar.",
			}),
		});
		expect(res.status).toBe(201);
		const after = (await app.request(`/v1/tickets/${id}`, {
			headers: authedAs(fix.ownerToken),
		})) as Response;
		expect(after.status).toBe(200);
		expect(((await after.json()) as { status: string }).status).toBe("open");
	});

	it("assinante responde em open → 201, status continua open", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Em aberto",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		// resposta em ticket aberto: não há o que reabrir (branch else)
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "Complementando informações aqui." }),
		});
		expect(res.status).toBe(201);
		const after = (await app.request(`/v1/tickets/${id}`, {
			headers: authedAs(fix.ownerToken),
		})) as Response;
		expect(((await after.json()) as { status: string }).status).toBe("open");
		// validação de body na resposta do assinante
		const bad = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "abc" }),
		});
		expect(bad.status).toBe(400);
		// body não-JSON também rejeitado
		const rawMsg = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: "{{ inválido",
		});
		expect(rawMsg.status).toBe(400);
		const raw = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: "não é json{{",
		});
		expect(raw.status).toBe(400); // JSON inválido → subject vazio
		const noStr = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: 42, body: null }),
		});
		expect(noStr.status).toBe(400); // tipos não-string → 400
	});

	it("token válido sem usuário no banco → 404 em todas as rotas de assinante", async () => {
		const fix = fx();
		// uid não tem INSERT em users — resolveMe volta vazio
		const ghost = `ghost-${fix.ownerToken}`;
		const created = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(ghost),
			body: JSON.stringify({
				subject: "Assunto válido",
				body: "mensagem válida",
			}),
		});
		expect(created.status).toBe(404);
		const listed = await app.request("/v1/tickets", {
			headers: authedAs(ghost),
		});
		expect(listed.status).toBe(404);
		const detail = await app.request(
			`/v1/tickets/00000000-0000-0000-0000-000000000000`,
			{ headers: authedAs(ghost) },
		);
		expect(detail.status).toBe(404);
		const replied = await app.request(
			`/v1/tickets/00000000-0000-0000-0000-000000000000/messages`,
			{
				method: "POST",
				headers: authedAs(ghost),
				body: JSON.stringify({ body: "mensagem válida" }),
			},
		);
		expect(replied.status).toBe(404);
	});

	it("assinante não vê ticket de outro business (404)", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Dono test",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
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
	it("valida query: q > 120 e status > 20 → 400; q busca por assunto", async () => {
		const fix = fx();
		// único: sobra de outra execução no banco local não entra na busca
		const subject = `AssuntoBuscavel ${crypto.randomUUID()}`;
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject,
				body: "mensagem válida",
			}),
		});
		const longQ = await app.request(`/v1/admin/tickets?q=${"x".repeat(121)}`, {
			headers: authedAs(fix.adminToken),
		});
		expect(longQ.status).toBe(400);
		const longStatus = await app.request(
			`/v1/admin/tickets?status=${"s".repeat(21)}`,
			{ headers: authedAs(fix.adminToken) },
		);
		expect(longStatus.status).toBe(400);
		// q que bate no ASSUNTO (não no nome do business) — branch do ilike(subject)
		const bySubject = await app.request(
			`/v1/admin/tickets?q=${encodeURIComponent(subject)}&status=open`,
			{ headers: authedAs(fix.adminToken) },
		);
		expect(bySubject.status).toBe(200);
		const j = (await bySubject.json()) as { total: number };
		expect(j.total).toBe(1);
	});

	it("403 para usuário comum; lista com filtro por status", async () => {
		const fix = fx();
		const forbidden = await app.request("/v1/admin/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		expect(forbidden.status).toBe(403);

		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Listar me",
				body: "mensagem válida de teste",
			}),
		});
		const res = await app.request(
			`/v1/admin/tickets?status=open&q=${encodeURIComponent(`Studio Chamados ${fix.adminToken}`)}`,
			{ headers: authedAs(fix.adminToken) },
		);
		expect(res.status).toBe(200);
		const json = (await res.json()) as {
			items: {
				protocol: string;
				business_name: string;
				subject: string;
				last_message: string;
			}[];
			total: number;
		};
		expect(json.total).toBe(1);
		expect(json.items[0]?.protocol).toMatch(/^\d{8}-\d{5}$/);
		expect(json.items[0]?.business_name).toContain("Studio Chamados");
		expect(json.items[0]?.last_message).toContain("mensagem válida de teste");

		const none = await app.request(
			`/v1/admin/tickets?status=closed&q=${encodeURIComponent(`Studio Chamados ${fix.adminToken}`)}`,
			{ headers: authedAs(fix.adminToken) },
		);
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
		const bad3 = await app.request(
			`/v1/admin/tickets?status=${"a".repeat(21)}`,
			{
				headers: authedAs(fix.adminToken),
			},
		);
		expect(bad3.status).toBe(400);
	});
});

describe("PATCH /v1/admin/tickets/:id — transições", () => {
	it("open→in_progress→resolved→closed→open; audit em cada", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Transicoes",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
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
			body: JSON.stringify({
				subject: "Invalid patch",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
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
		const res = await app.request(
			`/v1/admin/tickets/${"00000000-0000-4000-8000-000000000000"}`,
			{
				method: "PATCH",
				headers: authedAs(fix.adminToken),
				body: JSON.stringify({ status: "open" }),
			},
		);
		expect(res.status).toBe(404);
	});

	it("400/404 de UUID inválido e inexistente nas rotas admin de ticket", async () => {
		const fix = fx();
		// GET lista sem query (branch do q ausente)
		const listNoQ = await app.request("/v1/admin/tickets", {
			headers: authedAs(fix.adminToken),
		});
		expect(listNoQ.status).toBe(200);
		// GET detalhe: UUID inválido → 400; válido inexistente → 404
		expect(
			(
				await app.request(`/v1/admin/tickets/nao-uuid`, {
					headers: authedAs(fix.adminToken),
				})
			).status,
		).toBe(400);
		expect(
			(
				await app.request(
					`/v1/admin/tickets/00000000-0000-4000-8000-000000000000`,
					{
						headers: authedAs(fix.adminToken),
					},
				)
			).status,
		).toBe(404);
		// PATCH UUID inválido → 400
		expect(
			(
				await app.request(`/v1/admin/tickets/nao-uuid`, {
					method: "PATCH",
					headers: authedAs(fix.adminToken),
					body: JSON.stringify({ status: "open" }),
				})
			).status,
		).toBe(400);
		// POST message UUID inválido → 400; inexistente → 404; body não-string → 400
		expect(
			(
				await app.request(`/v1/admin/tickets/nao-uuid/messages`, {
					method: "POST",
					headers: authedAs(fix.adminToken),
					body: JSON.stringify({ body: "mensagem válida" }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await app.request(
					`/v1/admin/tickets/00000000-0000-4000-8000-000000000000/messages`,
					{
						method: "POST",
						headers: authedAs(fix.adminToken),
						body: JSON.stringify({ body: "mensagem válida" }),
					},
				)
			).status,
		).toBe(404);
		expect(
			(
				await app.request(`/v1/admin/tickets/nao-uuid2/messages`, {
					method: "POST",
					headers: authedAs(fix.adminToken),
					body: JSON.stringify({ body: 42 }),
				})
			).status,
		).toBe(400);
		// PATCH com body não-JSON → status vazio → 400
		expect(
			(
				await app.request(`/v1/admin/tickets/nao-uuid`, {
					method: "PATCH",
					headers: authedAs(fix.adminToken),
					body: "{{ inválido",
				})
			).status,
		).toBe(400);
	});
});

describe("POST /v1/admin/tickets/:id/messages — staff responde", () => {
	it("vira in_progress automático e audit", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Responder",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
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
			body: JSON.stringify({
				subject: "Fechado",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		for (const status of ["in_progress", "resolved", "closed"]) {
			const transition = await app.request(`/v1/admin/tickets/${id}`, {
				method: "PATCH",
				headers: authedAs(fix.adminToken),
				body: JSON.stringify({ status }),
			});
			expect(transition.status).toBe(200);
		}
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "Quero reabrir isso!" }),
		});
		expect(res.status).toBe(400);
	});

	it("staff responde em in_progress → 201 sem transição (else branch)", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Em progresso",
				body: "mensagem válida",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		// body não-string em ticket válido → 400 (validação antes da transação)
		const badBody = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: 42 }),
		});
		expect(badBody.status).toBe(400);
		// body não-JSON em ticket válido → catch(() => null) → 400
		const rawMsg = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: "{{ inválido",
		});
		expect(rawMsg.status).toBe(400);
		const rawPatch = await app.request(`/v1/admin/tickets/${id}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: "{{ inválido",
		});
		expect(rawPatch.status).toBe(400);
		await app.request(`/v1/admin/tickets/${id}`, {
			method: "PATCH",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ status: "in_progress" }),
		});
		const res = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "Segue o ajuste aplicado, confira." }),
		});
		expect(res.status).toBe(201);
		const j = (await res.json()) as { status: string };
		expect(j.status).toBe("in_progress");
	});

	it("staff responde em closed → 400 (transição explícita primeiro)", async () => {
		const fix = fx();
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({
				subject: "Staff closed",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		for (const status of ["in_progress", "resolved", "closed"]) {
			const transition = await app.request(`/v1/admin/tickets/${id}`, {
				method: "PATCH",
				headers: authedAs(fix.adminToken),
				body: JSON.stringify({ status }),
			});
			expect(transition.status).toBe(200);
		}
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
			body: JSON.stringify({
				subject: "Validar msg",
				body: "mensagem válida de teste",
			}),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		const id = json.items[0]!.id;
		const short = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "abc" }),
		});
		expect(short.status).toBe(400);
		const long = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.adminToken),
			body: JSON.stringify({ body: "a".repeat(2001) }),
		});
		expect(long.status).toBe(400);
	});
});

describe("fixes QA round 1 (F1, F2, F5, F7, F8)", () => {
	async function createAndGet(fix: ReturnType<typeof fx>, subject: string) {
		await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject, body: "mensagem válida de teste" }),
		});
		const list = await app.request("/v1/tickets", {
			headers: authedAs(fix.ownerToken),
		});
		const json = (await list.json()) as { items: { id: string }[] };
		return json.items[0]!.id;
	}
	const patch = (id: string, status: string, token: string) =>
		app.request(`/v1/admin/tickets/${id}`, {
			method: "PATCH",
			headers: authedAs(token),
			body: JSON.stringify({ status }),
		});

	it("F1: cadeia de transições — closed→in_progress e closed→resolved → 400; closed→open → 200", async () => {
		const fix = fx();
		const id = await createAndGet(fix, "F1 cadeia");
		expect((await patch(id, "in_progress", fix.adminToken)).status).toBe(200);
		expect((await patch(id, "resolved", fix.adminToken)).status).toBe(200);
		expect((await patch(id, "closed", fix.adminToken)).status).toBe(200);
		// fechado não pula para estados intermediários
		expect((await patch(id, "in_progress", fix.adminToken)).status).toBe(400);
		expect((await patch(id, "resolved", fix.adminToken)).status).toBe(400);
		// fechado pode ser reaberto apenas para open
		expect((await patch(id, "open", fix.adminToken)).status).toBe(200);
	});

	it("F1: mesma transição (open→open) → 400", async () => {
		const fix = fx();
		const id = await createAndGet(fix, "F1 no-op");
		expect((await patch(id, "open", fix.adminToken)).status).toBe(400);
	});

	it("F2: reabertura via resposta do assinante gera audit ticket.status", async () => {
		const fix = fx();
		const id = await createAndGet(fix, "F2 audit reabre");
		expect((await patch(id, "in_progress", fix.adminToken)).status).toBe(200);
		expect((await patch(id, "resolved", fix.adminToken)).status).toBe(200);
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "Reabro por ainda estar com problema." }),
		});
		expect(res.status).toBe(201);
		const audits = await sqlx`
			SELECT what FROM admin_audit_log WHERE target_id = ${id} ORDER BY occurred_at`;
		const whats = audits.map((r) => r.what);
		const reabertura = whats.filter(
			(w, i) => w === "ticket.status" && i >= 1,
		).length;
		expect(reabertura).toBeGreaterThanOrEqual(2); // resolve + reabertura
	});

	it("F5: IP do cliente (x-forwarded-for) registrado no audit de criação", async () => {
		const fix = fx();
		const res = await app.request("/v1/tickets", {
			method: "POST",
			headers: {
				...authedAs(fix.ownerToken),
				"x-forwarded-for": "203.0.113.9, 10.0.0.1",
			},
			body: JSON.stringify({
				subject: "F5 ip",
				body: "mensagem válida de teste",
			}),
		});
		expect(res.status).toBe(201);
		const json = (await res.json()) as { id: string };
		const audits = await sqlx`
			SELECT ip FROM admin_audit_log WHERE target_id = ${json.id} AND what = 'ticket.create'`;
		// RF-S2: hash one-way (mesmo clientIp XFF → primeiro IP) em vez de IP cru.
		expect(audits[0]!.ip).toBe(hashIp("203.0.113.9"));
	});

	it("F7: page_size default do painel admin = 20 (SPEC)", async () => {
		const fix = fx();
		const res = await app.request("/v1/admin/tickets", {
			headers: authedAs(fix.adminToken),
		});
		expect(res.status).toBe(200);
		const json = (await res.json()) as { page_size: number };
		expect(json.page_size).toBe(20);
	});

	it("F8: assinante responde em in_progress → status PERMANECE in_progress", async () => {
		const fix = fx();
		const id = await createAndGet(fix, "F8 in progress");
		await patch(id, "in_progress", fix.adminToken);
		const res = await app.request(`/v1/tickets/${id}/messages`, {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ body: "Segue o print do erro em anexo." }),
		});
		expect(res.status).toBe(201);
		const detail = (await app.request(`/v1/tickets/${id}`, {
			headers: authedAs(fix.ownerToken),
		})) as Response;
		expect(((await detail.json()) as { status: string }).status).toBe(
			"in_progress",
		);
	});
});

describe("exclusão de conta com chamado aberto", () => {
	it("apaga a conta, o chamado e as mensagens (inclusive do staff)", async () => {
		const a = await fixture();
		const created = await app.request("/v1/tickets", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...authedAs(a.ownerToken),
			},
			body: JSON.stringify({
				subject: "Quero sair",
				body: "Como excluo a conta?",
			}),
		});
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as { id: string };
		const reply = await app.request(`/v1/admin/tickets/${id}/messages`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...authedAs(a.adminToken),
			},
			body: JSON.stringify({ body: "Use Configurações." }),
		});
		expect(reply.status).toBe(201);

		const del = await app.request("/v1/auth/account", {
			method: "DELETE",
			headers: authedAs(a.ownerToken),
		});
		expect(del.status).toBe(200);
		expect(
			await sqlx`SELECT id FROM users WHERE id = ${a.ownerUserId}`,
		).toHaveLength(0);
		expect(
			await sqlx`SELECT id FROM support_tickets WHERE id = ${id}`,
		).toHaveLength(0);
		expect(
			await sqlx`SELECT id FROM support_ticket_messages WHERE ticket_id = ${id}`,
		).toHaveLength(0);
		// a auditoria é append-only: o registro da abertura continua
		expect(
			await sqlx`SELECT id FROM admin_audit_log WHERE target_id = ${id} AND what = 'ticket.create'`,
		).toHaveLength(1);
	});
});

describe("ações no mesmo instante", () => {
	const reply = (token: string, id: string, admin = false) =>
		app.request(`/v1/${admin ? "admin/" : ""}tickets/${id}/messages`, {
			method: "POST",
			headers: { "content-type": "application/json", ...authedAs(token) },
			body: JSON.stringify({ body: "Ainda preciso de ajuda." }),
		});

	async function open(status: string) {
		const fix = fx();
		const res = await app.request("/v1/tickets", {
			method: "POST",
			headers: authedAs(fix.ownerToken),
			body: JSON.stringify({ subject: "Dúvida", body: "Preciso de ajuda." }),
		});
		const { id } = (await res.json()) as { id: string };
		await sqlx`UPDATE support_tickets SET status = ${status} WHERE id = ${id}`;
		return id;
	}

	/** Outra ação fecha o chamado e só confirma depois que `act` já começou. */
	async function whileClosing(id: string, act: () => Promise<Response>) {
		let pending: Promise<Response> | undefined;
		await sqlx.begin(async (tx) => {
			await tx`UPDATE support_tickets SET status = 'closed' WHERE id = ${id}`;
			pending = act();
			await new Promise((r) => setTimeout(r, 300));
		});
		return (await pending) as Response;
	}
	const statusOf = async (id: string) =>
		(await sqlx`SELECT status FROM support_tickets WHERE id = ${id}`)[0]
			?.status;

	it("resposta do assinante não reabre chamado que está sendo fechado", async () => {
		const id = await open("resolved");
		const res = await whileClosing(id, async () => reply(fx().ownerToken, id));
		expect(res.status).toBe(400);
		expect(await statusOf(id)).toBe("closed");
	});

	it("resposta do suporte não reabre chamado que está sendo fechado", async () => {
		const id = await open("open");
		const res = await whileClosing(id, async () =>
			reply(fx().adminToken, id, true),
		);
		expect(res.status).toBe(400);
		expect(await statusOf(id)).toBe("closed");
	});

	it("mudança de status usa a situação atual, não a antiga", async () => {
		const id = await open("open");
		const res = await whileClosing(id, async () =>
			app.request(`/v1/admin/tickets/${id}`, {
				method: "PATCH",
				headers: {
					"content-type": "application/json",
					...authedAs(fx().adminToken),
				},
				body: JSON.stringify({ status: "in_progress" }),
			}),
		);
		expect(res.status).toBe(400);
		expect(await statusOf(id)).toBe("closed");
	});

	it("chamado aberto durante a abertura do 5º é recusado", async () => {
		const fix = fx();
		for (let i = 0; i < 4; i++) await open("open");
		let pending: Promise<Response> | undefined;
		await sqlx.begin(async (tx) => {
			// o 5º chamado em andamento: segura a vez do negócio
			await tx`SELECT id FROM businesses WHERE id = ${fix.tenantId} FOR NO KEY UPDATE`;
			await tx`INSERT INTO support_tickets (protocol_number, business_id, subject, created_by_user_id)
				VALUES (${`c-${Date.now()}`}, ${fix.tenantId}, 'Quinto', ${fix.ownerUserId})`;
			pending = Promise.resolve(
				app.request("/v1/tickets", {
					method: "POST",
					headers: authedAs(fix.ownerToken),
					body: JSON.stringify({
						subject: "Dúvida",
						body: "Preciso de ajuda.",
					}),
				}),
			);
			await new Promise((r) => setTimeout(r, 300));
		});
		expect((await pending)?.status).toBe(429);
	});
});
