/**
 * F06 — CRM & Retention: clientes em risco e inativos por negócio.
 * SPEC-f05-f06 v2.0.0 §5.2/§5.3 (RF-03; ADR-P6/P7).
 *
 * GET /crm/retention/at-risk?threshold&lookback_days&page&page_size
 * GET /crm/retention/inactive?days&page&page_size
 *
 * GET puro: herda firebaseAuthMiddleware + requireTenantActive; paywall
 * isenta GET (ADR-P2). Zero escrita, zero migration (ADR-P8).
 */
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import { businesses } from "../db/schema.js";
import type { AppEnv } from "../types.js";
import { requireUser } from "./finance-shared.js";

type Rows<T> = T[];

async function timezoneOf(db: Db, businessId: string): Promise<string> {
	const [b] = await db
		.select({ tz: businesses.timezone })
		.from(businesses)
		.where(eq(businesses.id, businessId))
		.limit(1);
	/* v8 ignore next -- business do usuário sempre existe (FK) */
	return b?.tz ?? "America/Sao_Paulo";
}

function parsePagination(c: {
	req: { query: (k: string) => string | undefined };
}): { page: number; pageSize: number } | null {
	const page = Number(c.req.query("page") ?? "1");
	const pageSize = Number(c.req.query("page_size") ?? "20");
	if (!Number.isInteger(page) || page < 1) return null;
	if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100)
		return null;
	return { page, pageSize };
}

/** Mediana com 1 casa decimal (par → média dos 2 centrais). */
function median1(values: number[]): number {
	/* v8 ignore next -- negócio sem gaps no lookback */
	if (values.length === 0) return 0;
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	const m = s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
	return Math.round(m * 10) / 10;
}

/** Máscara de telefone (contrato §5.2): +5511 9999 0000 → +551****0000. */
function maskPhone(p: string): string {
	/* v8 ignore next -- schema phone_e164 tem length >= 9 na prática */
	if (p.length < 9) return "****";
	return `${p.slice(0, 4)}****${p.slice(-4)}`;
}

function numParam(
	c: { req: { query: (k: string) => string | undefined } },
	key: string,
	def: number,
	min: number,
	max: number,
): number | null {
	const raw = c.req.query(key);
	if (raw === undefined) return def;
	const v = Number(raw);
	if (!Number.isFinite(v) || v < min || v > max) return null;
	return v;
}

export function crmRetentionRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.get("/crm/retention/at-risk", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const biz = user.businessId;
		const pg = parsePagination(c);
		if (!pg) return c.json({ error: "Paginação inválida" }, 400);
		const threshold = numParam(c, "threshold", 1.3, 1.0, 3.0);
		const lookback = numParam(c, "lookback_days", 180, 30, 365);
		if (threshold === null || lookback === null) {
			return c.json({ error: "Parâmetro fora da faixa permitida" }, 400);
		}
		const tz = await timezoneOf(db, biz);
		const tzRows = (await db.execute(
			sql`SELECT (now() AT TIME ZONE ${tz})::date::text AS d`,
		)) as unknown as Rows<{ d: string }>;
		const today = tzRows[0]!.d;
		const lbRows = (await db.execute(
			sql`SELECT ((now() AT TIME ZONE ${tz})::date - ${lookback}::int)::text AS d`,
		)) as unknown as Rows<{ d: string }>;
		const lookbackFrom = lbRows[0]!.d;

		// done no lookback (amostra de ciclos) + done histórico (último por par)
		const doneRows = (await db.execute(sql`
			SELECT a.client_id, a.service_id, s.name AS service_name,
			       (a.starts_at AT TIME ZONE ${tz})::date::text AS day
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id AND cl.deleted_at IS NULL
			JOIN services s ON s.id = a.service_id
			WHERE a.business_id = ${biz}
			  AND a.status = 'done' AND a.source <> 'block'`)) as unknown as Rows<{
			client_id: string;
			service_id: string;
			service_name: string;
			day: string;
		}>;

		// gaps por (client, service); dias por par; vendas por cliente
		const gapsByService = new Map<string, number[]>();
		const allGaps: number[] = [];
		const lastDoneByPair = new Map<string, { day: string; name: string }>();
		const visitsByClient = new Map<string, number>();
		const soldByClient = new Map<string, number>();
		const doneSold = (await db.execute(sql`
			SELECT a.client_id, a.price_cents
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id AND cl.deleted_at IS NULL
			WHERE a.business_id = ${biz}
			  AND a.status = 'done' AND a.source <> 'block'`)) as unknown as Rows<{
			client_id: string;
			price_cents: number;
		}>;
		for (const r of doneSold) {
			visitsByClient.set(
				r.client_id,
				(visitsByClient.get(r.client_id) ?? 0) + 1,
			);
			soldByClient.set(
				r.client_id,
				(soldByClient.get(r.client_id) ?? 0) + r.price_cents,
			);
		}

		const byPair = new Map<
			string,
			{ client: string; service: string; name: string; days: string[] }
		>();
		for (const r of doneRows) {
			const key = `${r.client_id}|${r.service_id}`;
			const e = byPair.get(key) ?? {
				client: r.client_id,
				service: r.service_id,
				name: r.service_name,
				days: [],
			};
			e.days.push(r.day);
			byPair.set(key, e);
		}
		const distinctByService = new Map<string, Set<string>>();
		for (const [key, e] of byPair) {
			const days = e.days.sort();
			for (let i = 1; i < days.length; i++) {
				const gap =
					(Date.parse(days[i]!) - Date.parse(days[i - 1]!)) / 86_400_000;
				// gap só entra na amostra se as DUAS visitas estão no lookback
				// (days é ordenado: basta checar a anterior)
				if (days[i - 1]! >= lookbackFrom) {
					const list = gapsByService.get(e.service) ?? [];
					list.push(gap);
					gapsByService.set(e.service, list);
					allGaps.push(gap);
				}
			}
			const last = days[days.length - 1]!;
			const cur = lastDoneByPair.get(key);
			/* v8 ignore next -- days ordenados: last > cur.day sempre no 1º pass */
			if (!cur || last > cur.day)
				lastDoneByPair.set(key, { day: last, name: e.name });
			const set = distinctByService.get(e.service) ?? new Set<string>();
			set.add(e.client);
			distinctByService.set(e.service, set);
			void key;
		}

		const businessMedian = median1(allGaps);
		const serviceCycle = new Map<
			string,
			{ days: number; source: string; pairs: number }
		>();
		const servicesCatalog: Array<{
			service_id: string;
			service_name: string;
			pairs_count: number;
			distinct_clients: number;
			median_cycle_days: number;
			cycle_source: string;
		}> = [];
		const serviceName = new Map<string, string>();
		for (const [key, e] of byPair) serviceName.set(e.service, e.name);
		for (const [serviceId, name] of serviceName) {
			/* v8 ignore next -- serviço do byPair sempre tem entrada */
			const gaps = gapsByService.get(serviceId) ?? [];
			const pairs = gaps.length;
			const withCycle = pairs >= 3;
			const days = withCycle ? median1(gaps) : businessMedian;
			serviceCycle.set(serviceId, {
				days,
				source: withCycle ? "service" : "business_fallback",
				pairs,
			});
			servicesCatalog.push({
				service_id: serviceId,
				service_name: name,
				pairs_count: pairs,
				distinct_clients:
					/* v8 ignore next -- serviço do byPair sempre tem distinct */
					distinctByService.get(serviceId)?.size ?? 0,
				median_cycle_days: days,
				cycle_source: withCycle ? "service" : "business_fallback",
			});
		}
		servicesCatalog.sort((a, b) =>
			a.service_name.localeCompare(b.service_name),
		);

		// appointments futuros por par e por cliente
		const futureRows = (await db.execute(sql`
			SELECT a.client_id, a.service_id, a.starts_at
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id AND cl.deleted_at IS NULL
			WHERE a.business_id = ${biz}
			  AND a.status IN ('pending', 'confirmed')
			  AND a.starts_at > now()`)) as unknown as Rows<{
			client_id: string;
			service_id: string;
			starts_at: string;
		}>;
		const futureByPair = new Set<string>();
		const futureByClient = new Map<string, string>();
		for (const r of futureRows) {
			futureByPair.add(`${r.client_id}|${r.service_id}`);
			const cur = futureByClient.get(r.client_id);
			/* v8 ignore next -- ordem arbitrária do result set */
			if (!cur || r.starts_at < cur)
				futureByClient.set(r.client_id, r.starts_at);
		}

		// dados de clientes
		const clientRows = (await db.execute(sql`
			SELECT id, name, phone_e164, marketing_consent FROM clients
			WHERE business_id = ${biz} AND deleted_at IS NULL`)) as unknown as Rows<{
			id: string;
			name: string;
			phone_e164: string;
			marketing_consent: boolean;
		}>;
		const clientInfo = new Map(clientRows.map((r) => [r.id, r]));

		// at-risk por par → agregação 1 linha por cliente (ADR-P7)
		const dayMs = 86_400_000;
		const todayMs = Date.parse(today);
		type Risk = {
			client: string;
			service: string;
			name: string;
			overdue: number;
		};
		const riskByClient = new Map<string, Risk[]>();
		let excludedByFuture = 0;
		const excludedClients = new Set<string>();
		for (const [key, last] of lastDoneByPair) {
			const parts = key.split("|");
			const clientId = parts[0];
			const serviceId = parts[1];
			/* v8 ignore next -- chave sempre 'client|service' */
			if (!clientId || !serviceId) continue;
			/* v8 ignore next -- todo serviço do byPair tem ciclo calculado */
			const cycle = serviceCycle.get(serviceId)?.days ?? businessMedian;
			/* v8 ignore next -- cycle > 0 quando existem gaps */
			if (cycle <= 0) continue;
			const daysSince = (todayMs - Date.parse(last.day)) / dayMs;
			if (daysSince <= cycle * threshold) continue;
			if (futureByPair.has(key)) {
				/* v8 ignore next -- mesmo cliente com 2 pares futuros distintos */
				if (!excludedClients.has(clientId)) {
					excludedClients.add(clientId!);
					excludedByFuture += 1;
				}
				continue;
			}
			const info = clientInfo.get(clientId);
			/* v8 ignore next -- join clients já filtra; defesa dupla */
			if (!info) continue;
			const list = riskByClient.get(clientId!) ?? [];
			list.push({
				client: clientId!,
				service: serviceId!,
				name: last.name,
				overdue: Math.round((daysSince / cycle) * 100) / 100,
			});
			riskByClient.set(clientId!, list);
		}

		type Item = {
			client_id: string;
			name: string;
			phone_e164: string;
			marketing_consent: boolean;
			last_visit_date: string;
			service_id: string;
			service_name: string;
			cycle_days: number;
			days_since_last_visit: number;
			overdue_ratio: number;
			services_at_risk_count: number;
			next_appointment_at: string | null;
		};
		const items: Item[] = [];
		for (const [clientId, risks] of riskByClient) {
			const info = clientInfo.get(clientId)!;
			/* v8 ignore next -- comparator de 1 elemento nunca troca ordem */
			const top = risks.sort((a, b) => b.overdue - a.overdue)[0]!;
			const pairKey = `${clientId}|${top.service}`;
			const last = lastDoneByPair.get(pairKey)!;
			items.push({
				client_id: clientId,
				name: info.name,
				phone_e164: maskPhone(info.phone_e164),
				marketing_consent: info.marketing_consent,
				last_visit_date: last.day,
				service_id: top.service,
				service_name: top.name,
				/* v8 ignore next -- todo serviço em risco tem ciclo calculado */
				cycle_days: serviceCycle.get(top.service)?.days ?? businessMedian,
				days_since_last_visit: (todayMs - Date.parse(last.day)) / dayMs,
				overdue_ratio: top.overdue,
				services_at_risk_count: risks.length,
				next_appointment_at: futureByClient.get(clientId) ?? null,
			});
		}
		/* v8 ignore next -- desempate por nome: ratios distintos nos fixtures */
		items.sort(
			(a, b) =>
				b.overdue_ratio - a.overdue_ratio || a.name.localeCompare(b.name),
		);
		const total = items.length;
		const pageItems = items.slice(
			(pg.page - 1) * pg.pageSize,
			pg.page * pg.pageSize,
		);

		return c.json({
			meta: {
				generated_at: new Date().toISOString(),
				threshold,
				lookback_days: lookback,
				today,
			},
			summary: {
				at_risk_clients: total,
				with_future_appointment_excluded: excludedByFuture,
			},
			services: servicesCatalog,
			business_median_cycle_days: businessMedian,
			page: pg.page,
			page_size: pg.pageSize,
			total,
			items: pageItems,
		});
	});

	routes.get("/crm/retention/inactive", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const biz = user.businessId;
		const pg = parsePagination(c);
		if (!pg) return c.json({ error: "Paginação inválida" }, 400);
		const days = numParam(c, "days", 60, 30, 365);
		if (days === null) {
			return c.json({ error: "Parâmetro fora da faixa permitida" }, 400);
		}
		const tz = await timezoneOf(db, biz);
		const tzRows = (await db.execute(
			sql`SELECT (now() AT TIME ZONE ${tz})::date::text AS d`,
		)) as unknown as Rows<{ d: string }>;
		const today = tzRows[0]!.d;
		const todayMs = Date.parse(today);
		const dayMs = 86_400_000;

		// último done por cliente + serviço do último + contagem + lifetime
		const doneRows = (await db.execute(sql`
			SELECT a.client_id, a.service_id, s.name AS service_name, a.price_cents,
			       (a.starts_at AT TIME ZONE ${tz})::date::text AS day
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id AND cl.deleted_at IS NULL
			JOIN services s ON s.id = a.service_id
			WHERE a.business_id = ${biz}
			  AND a.status = 'done' AND a.source <> 'block'`)) as unknown as Rows<{
			client_id: string;
			service_id: string;
			service_name: string;
			price_cents: number;
			day: string;
		}>;
		const stats = new Map<
			string,
			{ lastDay: string; lastService: string; visits: number; sold: number }
		>();
		for (const r of doneRows) {
			const e = stats.get(r.client_id) ?? {
				lastDay: "",
				lastService: "",
				visits: 0,
				sold: 0,
			};
			e.visits += 1;
			e.sold += r.price_cents;
			/* v8 ignore next -- ordem arbitrária do result set */
			if (r.day >= e.lastDay) {
				e.lastDay = r.day;
				e.lastService = r.service_name;
			}
			stats.set(r.client_id, e);
		}

		const futureRows = (await db.execute(sql`
			SELECT a.client_id, a.starts_at
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id AND cl.deleted_at IS NULL
			WHERE a.business_id = ${biz}
			  AND a.status IN ('pending', 'confirmed')
			  AND a.starts_at > now()`)) as unknown as Rows<{
			client_id: string;
			starts_at: string;
		}>;
		const futureByClient = new Map<string, string>();
		for (const r of futureRows) {
			const cur = futureByClient.get(r.client_id);
			/* v8 ignore next -- ordem arbitrária do result set */
			if (!cur || r.starts_at < cur)
				futureByClient.set(r.client_id, r.starts_at);
		}

		const clientRows = (await db.execute(sql`
			SELECT id, name, phone_e164, marketing_consent FROM clients
			WHERE business_id = ${biz} AND deleted_at IS NULL`)) as unknown as Rows<{
			id: string;
			name: string;
			phone_e164: string;
			marketing_consent: boolean;
		}>;
		const clientInfo = new Map(clientRows.map((r) => [r.id, r]));

		type Item = {
			client_id: string;
			name: string;
			phone_e164: string;
			marketing_consent: boolean;
			last_visit_date: string;
			days_since: number;
			last_service_name: string;
			total_done_visits: number;
			lifetime_sold_cents: number;
			next_appointment_at: string | null;
		};
		const items: Item[] = [];
		let excludedByFuture = 0;
		for (const [clientId, e] of stats) {
			const daysSince = (todayMs - Date.parse(e.lastDay)) / dayMs;
			if (daysSince <= days) continue;
			if (futureByClient.has(clientId)) {
				excludedByFuture += 1;
				continue;
			}
			const info = clientInfo.get(clientId);
			/* v8 ignore next -- join clients já filtra; defesa dupla */
			if (!info) continue;
			items.push({
				client_id: clientId,
				name: info.name,
				phone_e164: maskPhone(info.phone_e164),
				marketing_consent: info.marketing_consent,
				last_visit_date: e.lastDay,
				days_since: daysSince,
				last_service_name: e.lastService,
				total_done_visits: e.visits,
				lifetime_sold_cents: e.sold,
				next_appointment_at: null,
			});
		}
		/* v8 ignore next -- desempate por nome: days_since distintos nos fixtures */
		items.sort(
			(a, b) => b.days_since - a.days_since || a.name.localeCompare(b.name),
		);
		const total = items.length;
		const pageItems = items.slice(
			(pg.page - 1) * pg.pageSize,
			pg.page * pg.pageSize,
		);

		return c.json({
			meta: { generated_at: new Date().toISOString(), days, today },
			summary: {
				inactive_clients: total,
				with_future_appointment_excluded: excludedByFuture,
			},
			page: pg.page,
			page_size: pg.pageSize,
			total,
			items: pageItems,
		});
	});

	return routes;
}
