/**
 * DELETE /v1/auth/account — exclusão de conta (LGPD art. 18, VI).
 * Integração REAL contra Postgres docker. Firebase mockado (deleteUser spy).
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
const deleteSpy = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock, deleteUser: deleteSpy }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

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
const uid = () => `test-uid-accdel-${Date.now()}-${seq++}`;
function authed(u: string) {
	verifyMock.mockImplementation(async (t: string) => {
		if (t !== u) throw new Error("invalid token");
		return { uid: u, email: `${u}@t.com`, name: "Pro AccDel" };
	});
	return { Authorization: `Bearer ${u}` };
}

async function bizIdOf(u: string): Promise<string> {
	const rows =
		await sql`SELECT business_id FROM users WHERE firebase_uid = ${u}`;
	return (rows[0] as { business_id: string } | undefined)?.business_id ?? "";
}

beforeAll(async () => {
	await sql`SELECT 1`;
});

afterAll(async () => {
	// sobra só se algum teste falhou no meio (a rota já limpa tudo)
	await sql`DELETE FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'test-uid-accdel-%')`;
	await sql`DELETE FROM users WHERE email LIKE 'test-uid-accdel-%'`;
	await sql`DELETE FROM businesses WHERE name LIKE 'Pro AccDel%'`;
	await sql.end();
});

describe("DELETE /v1/auth/account", () => {
	it("404 se user não existe no Postgres", async () => {
		const u = uid();
		authed(u); // token válido, mas nunca fez sync
		const res = await app.request("/v1/auth/account", {
			method: "DELETE",
			headers: authed(u),
		});
		expect(res.status).toBe(404);
	});

	it("apaga user+business+dados em cascata e o registro no Firebase", async () => {
		const h = authed(uid());
		const u = h.Authorization.slice("Bearer ".length);
		const sync = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro AccDel Salao" }),
		});
		expect(sync.status).toBe(201);
		const bizId = await bizIdOf(u);
		expect(bizId).not.toBe("");

		// cria dados reais em todas as tabelas filhas
		const svc = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Corte",
				duration_min: 30,
				price_cents: 5000,
			}),
		});
		expect(svc.status).toBe(201);
		const svcBody = (await svc.json()) as { id: string };
		// kit (0021) + notificação (0024): a exclusão também tem que limpar
		const barba = (await (
			await app.request("/v1/services", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({
					name: "Barba",
					duration_min: 20,
					price_cents: 3000,
				}),
			})
		).json()) as { id: string };
		const kit = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Combo",
				duration_min: 50,
				price_cents: 7000,
				items: [svcBody.id, barba.id],
			}),
		});
		expect(kit.status).toBe(201);
		await sql`
      INSERT INTO notifications (business_id, user_id, type, title)
      VALUES (${bizId}, (SELECT id FROM users WHERE firebase_uid = ${u}), 'reminder', 'x')`;
		const cli = await sql`
      INSERT INTO clients (business_id, name, phone_e164) VALUES (${bizId}, 'Ana', '+5511999000111') RETURNING id`;
		const cliId = (cli[0] as { id: string }).id;
		await sql`
      INSERT INTO appointments (business_id, client_id, service_id, user_id, starts_at, ends_at)
      VALUES (${bizId}, ${cliId}, ${svcBody.id}, (SELECT id FROM users WHERE firebase_uid = ${u}), now() + interval '10 days', now() + interval '10 days 30 minutes')`;
		await sql`
      INSERT INTO transactions (business_id, type, amount_cents, category) VALUES (${bizId}, 'income', 5000, 'serviço')`;
		await sql`
      INSERT INTO financial_goals (business_id, month, target_cents) VALUES (${bizId}, '2026-11-01', 100000)`;
		// 0028: caixa aberto (opened_by → users) com lançamento ligado a ele
		await sql`
      WITH cs AS (
        INSERT INTO cash_sessions (business_id, opened_by, opening_cents)
        VALUES (${bizId}, (SELECT id FROM users WHERE firebase_uid = ${u}), 1000)
        RETURNING id)
      INSERT INTO transactions (business_id, type, amount_cents, category, kind, payment_method, cash_session_id, created_by_user_id)
      SELECT ${bizId}, 'income', 2000, 'suprimento', 'cash_in', 'cash', cs.id,
             (SELECT id FROM users WHERE firebase_uid = ${u}) FROM cs`;
		// 0031: cobrança por link ligada ao agendamento
		await sql`
      INSERT INTO charges (business_id, appointment_id, asaas_payment_id, amount_cents, due_date)
      SELECT ${bizId}, id, ${`pay_del_${u}`}, 1000, CURRENT_DATE
      FROM appointments WHERE business_id = ${bizId} LIMIT 1`;
		await sql`
      INSERT INTO message_templates (business_id, kind, body) VALUES (${bizId}, 'reminder', 'te lembramos!')`;
		await sql`
      INSERT INTO subscriptions (business_id, platform, external_id, status) VALUES (${bizId}, 'play', 'sub_x', 'active')`;
		await sql`
      INSERT INTO working_hours (user_id, weekday, start_time, end_time) VALUES ((SELECT id FROM users WHERE firebase_uid = ${u}), 1, '09:00', '18:00')`;

		deleteSpy.mockClear();
		const res = await app.request("/v1/auth/account", {
			method: "DELETE",
			headers: h,
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			ok: boolean;
			firebaseDeleted: boolean;
		};
		expect(body.ok).toBe(true);
		expect(body.firebaseDeleted).toBe(true);
		expect(deleteSpy).toHaveBeenCalledWith(u);

		// nada sobrou em nenhuma tabela
		const leftovers = await sql`
      SELECT
        (SELECT count(*)::int FROM users WHERE firebase_uid = ${u}) AS users,
        (SELECT count(*)::int FROM businesses WHERE id = ${bizId}) AS businesses,
        (SELECT count(*)::int FROM services WHERE business_id = ${bizId}) AS services,
        (SELECT count(*)::int FROM clients WHERE business_id = ${bizId}) AS clients,
        (SELECT count(*)::int FROM appointments WHERE business_id = ${bizId}) AS appointments,
        (SELECT count(*)::int FROM transactions WHERE business_id = ${bizId}) AS transactions,
        (SELECT count(*)::int FROM cash_sessions WHERE business_id = ${bizId}) AS cash,
        (SELECT count(*)::int FROM financial_goals WHERE business_id = ${bizId}) AS goals,
        (SELECT count(*)::int FROM charges WHERE business_id = ${bizId}) AS charges,
        (SELECT count(*)::int FROM message_templates WHERE business_id = ${bizId}) AS templates,
        (SELECT count(*)::int FROM subscriptions WHERE business_id = ${bizId}) AS subs,
        (SELECT count(*)::int FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE firebase_uid = ${u})) AS wh`;
		const row = leftovers[0] as Record<string, number>;
		for (const k of Object.keys(row)) {
			expect(row[k]).toBe(0);
		}
	});

	it.each(["incomplete", "canceled", "past_due"])(
		"sem assinatura em dia (%s) exclui a conta (LGPD)",
		async (status) => {
			const h = authed(uid());
			const u = h.Authorization.slice("Bearer ".length);
			await app.request("/v1/auth/sync", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({ name: `Pro AccDel ${status}` }),
			});
			const bizId = await bizIdOf(u);
			await sql`UPDATE businesses SET subscription_status = ${status} WHERE id = ${bizId}`;
			// o paywall segue valendo para o resto
			const write = await app.request("/v1/services", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({ name: "X", duration_min: 30, price_cents: 0 }),
			});
			expect(write.status).toBe(402);

			deleteSpy.mockClear();
			const res = await app.request("/v1/auth/account", {
				method: "DELETE",
				headers: h,
			});
			expect(res.status).toBe(200);
			expect(await bizIdOf(u)).toBe("");
			expect(
				await sql`SELECT 1 FROM businesses WHERE id = ${bizId}`,
			).toHaveLength(0);
			expect(deleteSpy).toHaveBeenCalledWith(u);
		},
	);

	describe("assinatura no Asaas", () => {
		const fetchMock = vi.fn();
		async function subscriber() {
			const h = authed(uid());
			const u = h.Authorization.slice("Bearer ".length);
			await app.request("/v1/auth/sync", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({ name: `Pro AccDel ${u}` }),
			});
			await sql`UPDATE businesses SET asaas_subscription_id = 'sub_1',
				subscription_status = 'past_due' WHERE id = ${await bizIdOf(u)}`;
			return { h, u };
		}
		const remove = (h: Record<string, string>) =>
			app.request("/v1/auth/account", { method: "DELETE", headers: h });

		beforeEach(() => {
			fetchMock.mockReset();
			vi.stubGlobal("fetch", fetchMock);
			vi.stubEnv("ASAAS_API_KEY", "k");
			vi.stubEnv("ASAAS_BASE_URL", "https://asaas.test");
			deleteSpy.mockClear();
		});
		afterEach(() => {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		});

		it.each([
			["cancela", 200, '{"deleted":true}'],
			["já não existia lá (404)", 404, "{}"],
		])("%s → exclui a conta", async (_, status, body) => {
			const { h, u } = await subscriber();
			fetchMock.mockResolvedValueOnce(new Response(body, { status }));
			expect((await remove(h)).status).toBe(200);
			expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
				"https://asaas.test/v3/subscriptions/sub_1",
				expect.objectContaining({ method: "DELETE" }),
			);
			expect(await bizIdOf(u)).toBe("");
		});

		it("Asaas falha → 503, nada apagado; tentar de novo funciona", async () => {
			const { h, u } = await subscriber();
			fetchMock.mockResolvedValueOnce(new Response("erro", { status: 500 }));
			const res = await remove(h);
			expect(res.status).toBe(503);
			expect(((await res.json()) as { error: string }).error).toContain(
				"não foi excluída",
			);
			expect(await bizIdOf(u)).not.toBe("");
			expect(deleteSpy).not.toHaveBeenCalled();

			fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			expect((await remove(h)).status).toBe(200);
		});

		it("sem chave do Asaas no servidor → 503, nada apagado", async () => {
			const { h, u } = await subscriber();
			vi.stubEnv("ASAAS_API_KEY", "");
			expect((await remove(h)).status).toBe(503);
			expect(fetchMock).not.toHaveBeenCalled();
			expect(await bizIdOf(u)).not.toBe("");
			vi.stubEnv("ASAAS_API_KEY", "k");
			fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
			await remove(h);
		});

		it("nunca assinou → não chama o Asaas", async () => {
			const { h, u } = await subscriber();
			await sql`UPDATE businesses SET asaas_subscription_id = NULL WHERE id = ${await bizIdOf(u)}`;
			expect((await remove(h)).status).toBe(200);
			expect(fetchMock).not.toHaveBeenCalled();
		});
	});

	it("rota exige auth (401 sem token)", async () => {
		const res = await app.request("/v1/auth/account", { method: "DELETE" });
		expect(res.status).toBe(401);
	});

	it("Firebase falha ao deletar → resposta ok com firebaseDeleted=false", async () => {
		const h = authed(uid());
		const u = h.Authorization.slice("Bearer ".length);
		const sync = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro AccDel FirebaseFalha" }),
		});
		expect(sync.status).toBe(201);

		deleteSpy.mockImplementationOnce(async () => {
			throw new Error("firebase fora do ar");
		});
		const res = await app.request("/v1/auth/account", {
			method: "DELETE",
			headers: h,
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			ok: boolean;
			firebaseDeleted: boolean;
		};
		expect(body.ok).toBe(true);
		expect(body.firebaseDeleted).toBe(false);
		// Postgres limpo mesmo com Firebase falhando
		const rows =
			await sql`SELECT count(*)::int AS n FROM users WHERE firebase_uid = ${u}`;
		expect((rows[0] as { n: number }).n).toBe(0);
	});

	it("exclusão é idempotente no login seguinte: sync recria conta limpa", async () => {
		const h = authed(uid());
		const u = h.Authorization.slice("Bearer ".length);
		await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro AccDel Volta" }),
		});
		const del = await app.request("/v1/auth/account", {
			method: "DELETE",
			headers: h,
		});
		expect(del.status).toBe(200);
		// login de novo (mesmo uid): recria do zero
		const sync2 = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro AccDel Volta 2" }),
		});
		expect(sync2.status).toBe(201);
		const biz2 = bizIdOf(u);
		expect(biz2).not.toBe("");
		// e exclusão de novo funciona (limpa pro afterAll)
		const del2 = await app.request("/v1/auth/account", {
			method: "DELETE",
			headers: h,
		});
		expect(del2.status).toBe(200);
	});
});
