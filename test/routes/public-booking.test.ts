/**
 * RF-07 — testes do link público de agendamento.
 *
 * Cobre:
 * - GET /p/:slug → HTML com slug embutido; 404-ish para slug inexistente
 *   (a página HTML renderiza "Link inválido" client-side)
 * - GET /p/:slug/info → business + services + working_hours; 404 slug ruim
 * - POST /p/:slug/book happy path → 201, source=public_link, client
 *   find-or-create por telefone (2º booking do mesmo telefone NÃO duplica)
 * - validações: campos ausentes, serviço de outro business, data no passado
 * - conflito: mesmo slot do profissional → 409
 * - paywall: trial vencido → 402 no book, info continua 200
 * - rate limit: 11ª request do mesmo IP em 1min → 429
 */

import postgres from "postgres";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());

vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { slotStillValid } from "../../src/domain/public-booking-ui.js";
import { resetRateLimit } from "../../src/routes/public-booking.js";
import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";

const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

function authed(uid: string) {
	return { Authorization: `Bearer ${uid}` };
}

async function syncUser(uid: string, name: string) {
	verifyMock.mockImplementation(async (token: string) => {
		if (token !== uid) throw new Error("invalid");
		return { uid: token, email: `${uid}@t.com`, name };
	});
	const res = await app.request("/v1/auth/sync", {
		method: "POST",
		headers: { "content-type": "application/json", ...authed(uid) },
		body: JSON.stringify({ name }),
	});
	expect(res.status).toBe(200);
}

afterEach(() => {
	resetRateLimit();
});

/** Remove do banco tudo que este arquivo criou (slugs começam com os nomes
 *  dos profissionais "Pro …" e uids com "pub-"), evitando sujar os cleanup
 *  dos outros arquivos de teste (FK users→businesses impede delete cru). */
async function cleanupMine() {
	await sql`DELETE FROM appointments WHERE business_id IN (SELECT id FROM businesses WHERE name IN ('Pro Público','Pro Val','Pro Pay','Pro RL'))`;
	await sql`DELETE FROM clients WHERE business_id IN (SELECT id FROM businesses WHERE name IN ('Pro Público','Pro Val','Pro Pay','Pro RL'))`;
	await sql`DELETE FROM services WHERE business_id IN (SELECT id FROM businesses WHERE name IN ('Pro Público','Pro Val','Pro Pay','Pro RL'))`;
	await sql`DELETE FROM working_hours WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'pub-uid-%' OR email LIKE 'pub-val-%' OR email LIKE 'pub-pay-%' OR email LIKE 'pub-rl-%')`;
	await sql`DELETE FROM users WHERE email LIKE 'pub-uid-%' OR email LIKE 'pub-val-%' OR email LIKE 'pub-pay-%' OR email LIKE 'pub-rl-%'`;
	await sql`DELETE FROM businesses WHERE name IN ('Pro Público','Pro Val','Pro Pay','Pro RL')`;
}

afterAll(async () => {
	await cleanupMine();
	await sql.end();
});

describe("RF-07: link público de agendamento", () => {
	it("GET /p/:slug → HTML standalone", async () => {
		const res = await app.request("/p/slug-que-nao-existe");
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("<!doctype html>");
		expect(html).toContain("slug-que-nao-existe");
		// slug inexistente → sem business → paleta default = MARCA AGENVA
		expect(html).toContain('--p\', "#1E96E8")');
	});

	it("GET /p/:slug → paleta do SEGMENTO quando business tem tipo (barber ≠ beauty)", async () => {
		const uid = `pub-pal-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro Paleta" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: `Pro Paleta ${Date.now()}`,
				business_type: "barber",
			}),
		});
		const slug = ((await syncRes.json()) as { business?: { slug?: string } })
			.business?.slug as string;

		const res = await app.request(`/p/${slug}`);
		expect(res.status).toBe(200);
		const html = await res.text();
		// âmbar da barbearia (preset do app), NÃO o Rubi nem o azul da marca
		expect(html).toContain('--p\', "#8B5E34")');
		// o Rubi continua no mapa de paletas (beauty), mas NUNCA como --p aqui
		expect(html).not.toContain('--p\', "#B51F4D")');
	});

	it("fluxo completo: info → book → find-or-create → conflito 409", async () => {
		// setup: user + business + serviço + horário
		const uid = `pub-uid-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro Público" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro Público" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const bizSlug = synced.business?.slug;
		expect(bizSlug).toBeTruthy();
		const slug = bizSlug as string;
		expect(slug).toBeTruthy();

		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Corte Público",
				duration_min: 30,
				price_cents: 5000,
			}),
		});
		const svc = (await svcRes.json()) as { id: string };

		// PUT horários: hoje 8h-18h (weekday calculado de amanhã)
		const tomorrow = new Date(Date.now() + 86400_000);
		await app.request("/v1/working-hours", {
			method: "PUT",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				slots: [
					{
						weekday: tomorrow.getDay(),
						start_minute: 8 * 60,
						end_minute: 18 * 60,
					},
				],
			}),
		});

		// ---- info público
		const info = await app.request(`/p/${slug}/info`);
		expect(info.status).toBe(200);
		const infoJson = (await info.json()) as {
			business: { name: string };
			services: { id: string }[];
			working_hours: unknown[];
		};
		expect(infoJson.business!.name).toBe("Pro Público");
		expect(infoJson.services.some((s) => s.id === svc.id)).toBe(true);
		expect(infoJson.working_hours.length).toBeGreaterThan(0);

		// ---- book público (09:00 de amanhã BRT, horário comercial)
		// DATA-01: o book valida working hours no fuso do business
		// (America/Sao_Paulo, UTC-3). Fixtures devem montar instantes em
		// horário comercial BRT independente do fuso do runner (CI = UTC):
		// 12:00Z = 09:00 BRT, mesmo weekday da janela configurada acima.
		const start = new Date(tomorrow);
		start.setUTCHours(12, 0, 0, 0);
		const bookRes = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Cliente Web",
				phone: "(14) 99888-7766",
				service_id: svc.id,
				starts_at: start.toISOString(),
			}),
		});
		expect(bookRes.status).toBe(201);
		const booking = (await bookRes.json()) as {
			id: string;
			status: string;
			service: string;
		};
		expect(booking.status).toBe("pending");
		expect(booking.service).toBe("Corte Público");

		// client foi criado e source=public_link
		const rows = await sql`
			select a.source, c.phone_e164, c.name as client_name
			from appointments a join clients c on c.id = a.client_id
			where a.id = ${booking.id}`;
		expect(rows[0]!.source).toBe("public_link");
		// gravado no padrão do app (55 + DDD + número)
		expect(rows[0]!.phone_e164).toBe("5514998887766");
		expect(rows[0]!.client_name).toBe("Cliente Web");

		// ---- mesmo slot de novo → 409
		const conflict = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Outro Cliente",
				phone: "14997776655",
				service_id: svc.id,
				starts_at: start.toISOString(),
			}),
		});
		expect(conflict.status).toBe(409);

		// ---- find-or-create: mesmo telefone, outro horário → NÃO duplica client
		// DATA-01: 10:00 BRT = 13:00Z (mesma janela de working hours do dia)
		const start2 = new Date(tomorrow);
		start2.setUTCHours(13, 0, 0, 0);
		const book2 = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Cliente Web",
				phone: "14998887766",
				service_id: svc.id,
				starts_at: start2.toISOString(),
			}),
		});
		expect(book2.status).toBe(201);
		const count = (await sql`
			select count(*)::int as n from clients
			where business_id = (select id from businesses where slug = ${slug})
			and phone_e164 in ('14998887766','14999990000')`) as unknown as {
			n: number;
		}[];
		// find-or-create usa phone normalizado; (14) 99888-7766 e 14998887766
		// viram o MESMO dígito? NÃO — um tem 998887766 (12d), outro 14998887766 (11d sem 0).
		// São telefones diferentes de fato; o assert aqui é que não criou 3 clients
		// pro MESMO telefone. Verifica duplicidade real:
		const dup = (await sql`
			select count(*)::int as n from clients
			where business_id = (select id from businesses where slug = ${slug})
			group by phone_e164 having count(*) > 1`) as unknown as { n: number }[];
		expect(dup.length).toBe(0);
		// e o phone foi normalizado (só dígitos)
		const ph = (await sql`
			select phone_e164 from clients
			where business_id = (select id from businesses where slug = ${slug})
			and name = 'Cliente Web'`) as unknown as { phone_e164: string }[];
		expect(ph.length).toBe(1);
		expect(ph[0]!.phone_e164).toBe("5514998887766");
	});

	it("validações: campos ruins, serviço estrangeiro, data passada", async () => {
		const uid = `pub-val-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro Val" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro Val" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const bizSlug = synced.business?.slug;
		expect(bizSlug).toBeTruthy();
		const slug = bizSlug as string;

		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "S", duration_min: 30, price_cents: 0 }),
		});
		const svc = (await svcRes.json()) as { id: string };
		const ok = {
			name: "X",
			phone: "14999990000",
			service_id: svc.id,
			starts_at: new Date(Date.now() + 86_400_000).toISOString(),
		};
		const post = (body: unknown) =>
			app.request(`/p/${slug}/book`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		expect((await post({ ...ok, name: "" })).status).toBe(400);
		expect((await post({ ...ok, phone: "123" })).status).toBe(400);
		expect((await post({ ...ok, service_id: "nao-uuid" })).status).toBe(400);
		expect((await post({ ...ok, starts_at: "ontem" })).status).toBe(400);
		// starts_at ausente → Date("inválido") → NaN → 400
		const noStart = { ...ok };
		delete (noStart as { starts_at?: string }).starts_at;
		expect((await post(noStart)).status).toBe(400);
		// SPEC v1.0.0: página pública nunca altera duração do serviço.
		expect((await post({ ...ok, duration_min: 15 })).status).toBe(400);
		expect(
			(
				await post({
					...ok,
					starts_at: new Date(Date.now() - 3600_000).toISOString(),
				})
			).status,
		).toBe(400);

		// serviço de OUTRO business → 400
		const otherSvc = "00000000-0000-4000-8000-000000000001";
		expect((await post({ ...ok, service_id: otherSvc })).status).toBe(400);

		// body quebrado
		expect(
			(
				await app.request(`/p/${slug}/book`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: "{quebrado",
				})
			).status,
		).toBe(400);

		// slug inexistente → 404
		expect(
			(
				await app.request("/p/nao-existe-nem-ever/book", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(ok),
				})
			).status,
		).toBe(404);
	});

	it("GET /p/:slug/busy → intervalos ocupados do dia (para filtro de slots)", async () => {
		const uid = `pub-busy-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro Busy" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro Busy" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const slug = synced.business?.slug as string;
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "B", duration_min: 30, price_cents: 0 }),
		});
		const svc = (await svcRes.json()) as { id: string };
		const tomorrow = new Date(Date.now() + 86_400_000);
		const ds = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;

		// dia sem agendamentos → busy vazio
		const empty = await app.request(`/p/${slug}/busy?date=${ds}`);
		expect(empty.status).toBe(200);
		expect(((await empty.json()) as { busy: unknown[] }).busy).toHaveLength(0);

		// cria um agendamento 09:00–09:30
		const start = new Date(tomorrow);
		start.setHours(9, 0, 0, 0);
		const bookRes = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Busy Test",
				phone: "14999997000",
				service_id: svc.id,
				starts_at: start.toISOString(),
			}),
		});
		expect(bookRes.status).toBe(201);

		const busyRes = await app.request(`/p/${slug}/busy?date=${ds}`);
		expect(busyRes.status).toBe(200);
		const { busy } = (await busyRes.json()) as {
			busy: { start: string; end: string }[];
		};
		expect(busy).toHaveLength(1);
		expect(new Date(busy[0]!.start).getHours()).toBe(9);
		expect(new Date(busy[0]!.end).getHours()).toBe(9);
		expect(new Date(busy[0]!.end).getMinutes()).toBe(30);

		// validação: date inválida E date ausente (?? "" cai no NaN)
		expect((await app.request(`/p/${slug}/busy?date=xxx`)).status).toBe(400);
		expect((await app.request(`/p/${slug}/busy`)).status).toBe(400);
		// slug inexistente
		expect(
			(await app.request("/p/nao-existe/busy?date=2026-01-01")).status,
		).toBe(404);
	});

	it("GET /p/:slug/ics/:id → convite VCALENDAR do agendamento", async () => {
		const uid = `pub-ics-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro ICS" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro ICS" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const slug = synced.business?.slug as string;
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "Corte ICS",
				duration_min: 30,
				price_cents: 0,
			}),
		});
		const svc = (await svcRes.json()) as { id: string };
		const start = new Date(Date.now() + 86_400_000);
		const bookRes = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Cliente ICS",
				phone: "14999996000",
				service_id: svc.id,
				starts_at: start.toISOString(),
			}),
		});
		const booking = (await bookRes.json()) as { id: string };

		const res = await app.request(`/p/${slug}/ics/${booking.id}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/calendar");
		const body = await res.text();
		expect(body).toContain("BEGIN:VCALENDAR");
		expect(body).toContain("BEGIN:VEVENT");
		expect(body).toContain(`UID:${booking.id}`);
		expect(body).toContain("Corte ICS com Pro ICS");
		expect(body).toContain("BEGIN:VALARM");

		// slug inexistente → 404
		expect((await app.request(`/p/nao-existe/ics/${booking.id}`)).status).toBe(
			404,
		);
		// slug inexistente → 404
		expect((await app.request(`/p/nao-existe/ics/${booking.id}`)).status).toBe(
			404,
		);
		// serviço arquivado depois do booking → .ics continua funcionando
		// (o cliente precisa do convite mesmo se o prof. arquivar o serviço)
		await sql`update services set archived_at = now() where id = ${svc.id}`;
		expect((await app.request(`/p/${slug}/ics/${booking.id}`)).status).toBe(
			200,
		);
		// id inválido → 400
		expect((await app.request(`/p/${slug}/ics/nao-uuid`)).status).toBe(400);
		// agendamento de OUTRO business → 404 (não vaza por slug diferente)
		const otherUid = `pub-ics2-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== otherUid) throw new Error("invalid");
			return { uid: otherUid, email: `${otherUid}@t.com`, name: "Pro ICS2" };
		});
		const otherSync = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...authed(otherUid) },
			body: JSON.stringify({ name: "Pro ICS2" }),
		});
		const otherBiz = (await otherSync.json()) as {
			business?: { slug?: string };
		};
		expect(
			(await app.request(`/p/${otherBiz.business?.slug}/ics/${booking.id}`))
				.status,
		).toBe(404);
	});

	it("info de slug inexistente → 404", async () => {
		expect((await app.request("/p/nao-existe/info")).status).toBe(404);
	});

	it("formulário: 1. Seus dados primeiro e máscara do WhatsApp", async () => {
		const res = await app.request("/p/slug-que-nao-existe");
		const html = await res.text();
		const dados = html.indexOf("<label>1. Seus dados</label>");
		// 0026: numeração segue o link — 2 no independente, 3 no agregador
		// (que ganha "2. Escolha o profissional" antes dos serviços)
		const profissional = html.indexOf(
			"<label>2. Escolha o profissional</label>",
		);
		const servicos = html.indexOf(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: é o JS da página
			"<label>${PROS?3:2}. Escolha o(s) serviço(s)</label>",
		);
		expect(dados).toBeGreaterThan(0);
		expect(profissional).toBeGreaterThan(dados);
		expect(servicos).toBeGreaterThan(profissional);
		expect(html).toContain('placeholder="Seu nome"');
		expect(html).not.toContain("Teus dados");

		// máscara: extrai a função do HTML servido e roda de verdade
		const m = html.match(/function maskPhone\(v\)[\s\S]*?\n}/);
		expect(m).toBeTruthy();
		const maskPhone = new Function(`${m?.[0]}; return maskPhone;`)() as (
			v: string,
		) => string;
		expect(maskPhone("")).toBe("");
		expect(maskPhone("1")).toBe("(1");
		expect(maskPhone("1198")).toBe("(11) 98");
		expect(maskPhone("1134567890")).toBe("(11) 3456-7890");
		expect(maskPhone("11987654321")).toBe("(11) 98765-4321");
		expect(maskPhone("(11) 98765-43219999")).toBe("(11) 98765-4321");
		expect(maskPhone("abc11def9")).toBe("(11) 9");
		expect(maskPhone("+55 11 98765-4321")).toBe("(11) 98765-4321");
		expect(maskPhone("55991234567")).toBe("(55) 99123-4567");
	});

	it("B1: paridade — slotStillValid inline no HTML ≡ função pura do domínio", async () => {
		// 1. HTML servido contém a cópia inline
		const res = await app.request("/p/slug-que-nao-existe");
		const html = await res.text();
		const m = html.match(/function slotStillValid\(picked[\s\S]*?\n}/);
		expect(m).toBeTruthy();
		// eslint-disable-next-line no-eval
		const inline = new Function(`${m?.[0]}; return slotStillValid;`)();

		// 2. mesma bateria de casos em ambas as implementações
		const wh = [{ weekday: 3, start_time: "08:00", end_time: "18:00" }];
		const now = new Date("2026-10-21T12:00:00");
		const day = new Date("2026-10-22T00:00:00"); // quinta (weekday 4)
		const whThu = [{ weekday: 4, start_time: "08:00", end_time: "18:00" }];
		const busy10 = [
			{ start: "2026-10-22T10:00:00", end: "2026-10-22T10:30:00" },
		];
		const cases: [string, Parameters<typeof slotStillValid>[0], boolean][] = [
			[
				"slot livre dentro da janela → válido",
				{
					picked: new Date("2026-10-22T09:00:00"),
					day,
					durationMin: 30,
					workingHours: whThu,
					busy: [],
					now,
				},
				true,
			],
			[
				"novo serviço 60min não cabe (09:30+60>18h? não — 09:30..10:30 choca com busy 10:00) → inválido",
				{
					picked: new Date("2026-10-22T09:30:00"),
					day,
					durationMin: 60,
					workingHours: whThu,
					busy: busy10,
					now,
				},
				false,
			],
			[
				"serviço 30min no mesmo 09:30 termina 10:00 (encosta, não sobrepõe) → válido",
				{
					picked: new Date("2026-10-22T09:30:00"),
					day,
					durationMin: 30,
					workingHours: whThu,
					busy: busy10,
					now,
				},
				true,
			],
			[
				"fecha 18h: 60min às 17:30 → inválido",
				{
					picked: new Date("2026-10-22T17:30:00"),
					day,
					durationMin: 60,
					workingHours: whThu,
					busy: [],
					now,
				},
				false,
			],
			[
				"dia sem working_hours (quarta fechada) → inválido",
				{
					picked: new Date("2026-10-21T09:00:00"),
					day: new Date("2026-10-21T00:00:00"),
					durationMin: 30,
					workingHours: wh, // só weekday 3
					busy: [],
					now,
				},
				false,
			],
			[
				"slot no passado → inválido",
				{
					picked: new Date("2026-10-21T09:00:00"),
					day: new Date("2026-10-21T00:00:00"),
					durationMin: 30,
					workingHours: [
						{ weekday: 3, start_time: "08:00", end_time: "18:00" },
					],
					busy: [],
					now,
				},
				false,
			],
			[
				"0020: folga invade o próximo agendamento → inválido",
				{
					picked: new Date("2026-10-22T09:30:00"),
					day,
					durationMin: 25,
					workingHours: whThu,
					busy: busy10,
					now,
					bufferMin: 10,
				},
				false,
			],
			[
				"0020: atendimento + folga encostam no próximo → válido",
				{
					picked: new Date("2026-10-22T09:30:00"),
					day,
					durationMin: 20,
					workingHours: whThu,
					busy: busy10,
					now,
					bufferMin: 10,
				},
				true,
			],
			[
				"0020: folga pode passar do fechamento → válido",
				{
					picked: new Date("2026-10-22T17:30:00"),
					day,
					durationMin: 30,
					workingHours: whThu,
					busy: [],
					now,
					bufferMin: 15,
				},
				true,
			],
		];
		for (const [name, input, expected] of cases) {
			// função pura (TS, testada direto)
			expect(slotStillValid(input), `pura: ${name}`).toBe(expected);
			// cópia inline extraída do HTML servido
			expect(
				inline(
					input.picked,
					input.day,
					input.durationMin,
					input.workingHours,
					input.busy,
					input.now,
					input.bufferMin,
				),
				`inline: ${name}`,
			).toBe(expected);
		}
	});

	it("B1: integração — duração do novo serviço decide preservar/rejeitar slot no servidor", async () => {
		const uid = `pub-b1-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro B1" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro B1" }),
		});
		const slug =
			((await syncRes.json()) as { business?: { slug?: string } }).business
				?.slug ?? "";
		expect(slug).toBeTruthy();

		// dois serviços: 30min e 60min
		const svcA = (await (
			await app.request("/v1/services", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({
					name: "Curto",
					duration_min: 30,
					price_cents: 0,
				}),
			})
		).json()) as { id: string };
		const svcB = (await (
			await app.request("/v1/services", {
				method: "POST",
				headers: { "content-type": "application/json", ...h },
				body: JSON.stringify({
					name: "Longo",
					duration_min: 60,
					price_cents: 0,
				}),
			})
		).json()) as { id: string };

		const tomorrow = new Date(Date.now() + 86_400_000);
		const ds = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
		// agenda ocupa 10:00–10:30
		const blockerStart = new Date(tomorrow);
		blockerStart.setHours(10, 0, 0, 0);
		expect(
			(
				await app.request(`/p/${slug}/book`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "Bloqueio",
						phone: "14999992000",
						service_id: svcA.id,
						starts_at: blockerStart.toISOString(),
					}),
				})
			).status,
		).toBe(201);

		// 09:30 é livre p/ serviço 30min (termina 10:00, encosta sem sobrepor)
		const at0930 = new Date(tomorrow);
		at0930.setHours(9, 30, 0, 0);
		expect(
			(
				await app.request(`/p/${slug}/book`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "Curto OK",
						phone: "14999992001",
						service_id: svcA.id,
						starts_at: at0930.toISOString(),
					}),
				})
			).status,
		).toBe(201);

		// MESMO 09:30 com serviço 60min → 09:30..10:30 sobrepõe 10:00–10:30 → 409
		// (o cliente que trocar p/ Longo não pode manter o horário escolhido)
		expect(
			(
				await app.request(`/p/${slug}/book`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "Longo Conflita",
						phone: "14999992002",
						service_id: svcB.id,
						starts_at: at0930.toISOString(),
					}),
				})
			).status,
		).toBe(409);

		// busy expõe o intervalo real que fundamenta a decisão do front
		const busy = (await (
			await app.request(`/p/${slug}/busy?date=${ds}`)
		).json()) as { busy: { start: string; end: string }[] };
		// 09:30–10:00 (Curto OK) + 10:00–10:30 (Bloqueio)
		expect(busy.busy.length).toBeGreaterThanOrEqual(2);
		const asMin = (iso: string) => {
			const d = new Date(iso);
			return d.getHours() * 60 + d.getMinutes();
		};
		expect(
			busy.busy.some((b) => asMin(b.start) === 570 && asMin(b.end) === 600),
		).toBe(true); // 09:30–10:00
		expect(
			busy.busy.some((b) => asMin(b.start) === 600 && asMin(b.end) === 630),
		).toBe(true); // 10:00–10:30
	});

	it("fim da gratuidade: pilot → book 201; incomplete/trial legado → 402 (fix R1 PR#66)", async () => {
		const uid = `pub-null-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro Null" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro Null" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const bizSlug = synced.business?.slug;
		expect(bizSlug).toBeTruthy();
		const slug = bizSlug as string;
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "N", duration_min: 15, price_cents: 0 }),
		});
		const svc = (await svcRes.json()) as { id: string };

		const bizRows = await sql`select id from businesses where slug = ${slug}`;
		const book = () =>
			app.request(`/p/${slug}/book`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "X",
					phone: "14999995555",
					service_id: svc.id,
					starts_at: new Date(Date.now() + 86_400_000).toISOString(),
				}),
			});

		// não-pagante: bloqueado
		await sql`update businesses set subscription_status = 'incomplete', trial_ends_at = null where id = ${bizRows[0]!.id}`;
		expect((await book()).status).toBe(402);

		// trial legado (gratuidade extinta): bloqueado
		await sql`update businesses set subscription_status = 'trial', trial_ends_at = null where id = ${bizRows[0]!.id}`;
		expect((await book()).status).toBe(402);

		// pilot (SPEC §3.1: agenda normal): aceita booking
		await sql`update businesses set subscription_status = 'pilot', trial_ends_at = null where id = ${bizRows[0]!.id}`;
		const res = await book();
		expect(res.status).toBe(201);
	});

	it("paywall: trial vencido → book 402, info continua 200", async () => {
		const uid = `pub-pay-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro Pay" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro Pay" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const bizSlug = synced.business?.slug;
		expect(bizSlug).toBeTruthy();
		const slug = bizSlug as string;

		// cria serviço ANTES de vencer o trial (POST /v1 bloqueia com trial vencido)
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({
				name: "PaySvc",
				duration_min: 30,
				price_cents: 0,
			}),
		});
		expect(svcRes.status).toBe(201);

		// vence o trial direto no banco (status 'trial' legado + fim passado)
		const bizRows = await sql`select id from businesses where slug = ${slug}`;
		await sql`update businesses set subscription_status = 'trial', trial_ends_at = now() - interval '1 day' where id = ${bizRows[0]!.id}`;

		// info (leitura) continua aberta
		expect((await app.request(`/p/${slug}/info`)).status).toBe(200);
		// book bloqueado
		const res = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "X",
				phone: "14999990000",
				service_id: "00000000-0000-4000-8000-000000000002",
				starts_at: new Date(Date.now() + 86_400_000).toISOString(),
			}),
		});
		expect(res.status).toBe(402);

		// reativa com status ACTIVE: agora canWrite passa por "active" → book 201
		await sql`update businesses set subscription_status = 'active', trial_ends_at = now() + interval '30 days' where id = ${bizRows[0]!.id}`;
		const svcRows =
			await sql`select id from services where business_id = ${bizRows[0]!.id} limit 1`;
		const okRes = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Pós-reativação",
				phone: "14999994444",
				service_id: svcRows[0]!.id,
				starts_at: new Date(Date.now() + 172_800_000).toISOString(),
			}),
		});
		expect(okRes.status).toBe(201);

		// status desconhecido (canceled) → return false → 402
		await sql`update businesses set subscription_status = 'canceled' where id = ${bizRows[0]!.id}`;
		const cxRes = await app.request(`/p/${slug}/book`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Pós-cancel",
				phone: "14999993333",
				service_id: svcRows[0]!.id,
				starts_at: new Date(Date.now() + 259_200_000).toISOString(),
			}),
		});
		expect(cxRes.status).toBe(402);
		// restaura pra cleanup
		await sql`update businesses set subscription_status = 'trial' where id = ${bizRows[0]!.id}`;
	});

	it("rate limit: 11 bookings em 1min do mesmo IP → 429", async () => {
		const uid = `pub-rl-${Date.now()}`;
		verifyMock.mockImplementation(async (token: string) => {
			if (token !== uid) throw new Error("invalid");
			return { uid, email: `${uid}@t.com`, name: "Pro RL" };
		});
		const h = authed(uid);
		const syncRes = await app.request("/v1/auth/sync", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "Pro RL" }),
		});
		const synced = (await syncRes.json()) as { business?: { slug?: string } };
		const bizSlug = synced.business?.slug;
		expect(bizSlug).toBeTruthy();
		const slug = bizSlug as string;
		const svcRes = await app.request("/v1/services", {
			method: "POST",
			headers: { "content-type": "application/json", ...h },
			body: JSON.stringify({ name: "RL", duration_min: 15, price_cents: 0 }),
		});
		const svc = (await svcRes.json()) as { id: string };

		// 10 bookings válidos em horários diferentes (dentro do limite)
		let saw429 = false;
		for (let i = 0; i < 12; i++) {
			const start = new Date(Date.now() + (86_400_000 + i * 3_600_000));
			const res = await app.request(`/p/${slug}/book`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: `RL ${i}`,
					phone: `14999990${String(i).padStart(2, "0")}`,
					service_id: svc.id,
					starts_at: start.toISOString(),
				}),
			});
			if (res.status === 429) {
				saw429 = true;
				break;
			}
			expect(res.status).toBe(201);
		}
		expect(saw429).toBe(true);
	});
});
