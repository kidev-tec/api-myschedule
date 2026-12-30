/**
 * F05 — Professional Center: bundle executivo por negócio.
 * SPEC-f05-f06 v2.0.0 §5.1/§4 (RF-01/RF-02).
 *
 * GET /professional/metrics?from&to — receita (D1, idêntica ao
 * finance-reports e provada por validação cruzada), em aberto,
 * prevista (ADR-P4), atendimentos (D10), ocupação (ADR-P5),
 * clientes (F05.8) e série diária.
 *
 * GET puro: herda firebaseAuthMiddleware + requireTenantActive; paywall
 * isenta GET por método (ADR-P2). Zero escrita, zero migration (ADR-P8).
 */
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import { businesses } from "../db/schema.js";
import {
	eachDay,
	parseLocalDate,
	spanDays,
	toKey,
} from "../domain/report-period.js";
import type { AppEnv } from "../types.js";
import { requireUser } from "./finance-shared.js";

const MAX_SPAN_DAYS = 366;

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

/** Período da query ou a mensagem de erro (PT-BR) — idêntico finance-reports. */
function parsePeriod(
	q: Record<string, string>,
): { from: Date; to: Date } | { error: string } {
	const from = parseLocalDate(q.from);
	const to = parseLocalDate(q.to);
	if (!from || !to) return { error: "Data inválida (use AAAA-MM-DD)" };
	if (from > to) return { error: "A data inicial deve ser antes da final" };
	if (spanDays(from, to) > MAX_SPAN_DAYS) {
		return { error: `Período máximo: ${MAX_SPAN_DAYS} dias` };
	}
	return { from, to };
}

export function professionalMetricsRoutes(databaseUrl: string) {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	routes.get("/professional/metrics", async (c) => {
		const user = await requireUser(db, c.get("authUser").uid);
		/* v8 ignore next -- inatingível: paywall/auth retornam antes */
		if (!user) return c.json({ error: "usuário não sincronizado" }, 403);
		const p = parsePeriod(c.req.query());
		if ("error" in p) return c.json({ error: p.error }, 400);
		const biz = user.businessId;
		const tz = await timezoneOf(db, biz);
		const from = toKey(p.from);
		const to = toKey(p.to);

		// ── F05.1 receita realizada (D1 — idêntica ao finance-reports) ──
		const revenueRows = (await db.execute(sql`
			SELECT (occurred_at AT TIME ZONE ${tz})::date::text AS day,
			       sum(amount_cents)::int AS total
			FROM transactions
			WHERE business_id = ${biz}
			  AND voided_at IS NULL
			  AND type = 'income' AND kind IN ('payment', 'deposit')
			GROUP BY 1`)) as unknown as Rows<{ day: string; total: number }>;
		const revenueByDay = new Map(revenueRows.map((r) => [r.day, r.total]));
		const inWindow = (d: string) => d >= from && d <= to;
		let realized = 0;
		for (const [day, total] of revenueByDay) {
			if (inWindow(day)) realized += total;
		}

		// ── F05.2 em aberto (idêntica ao finance-reports) ──
		const [openRow] = (await db.execute(sql`
			SELECT COALESCE(sum(a.price_cents - COALESCE(p.paid, 0)), 0)::int AS open
			FROM appointments a
			LEFT JOIN (
				SELECT appointment_id, sum(amount_cents) AS paid FROM transactions
				WHERE type = 'income' AND voided_at IS NULL AND appointment_id IS NOT NULL
				GROUP BY appointment_id
			) p ON p.appointment_id = a.id
			WHERE a.business_id = ${biz}
				AND a.status IN ('pending', 'confirmed', 'done')
				AND a.source <> 'block'
				AND a.starts_at <= now() + interval '60 days'
				AND a.price_cents > COALESCE(p.paid, 0)`)) as unknown as Rows<{
			open: number;
		}>;

		// ── F05.3 prevista (ADR-P4) + ocupado/bloqueado por dia ──
		const [projRow] = (await db.execute(sql`
			SELECT COALESCE(sum(price_cents), 0)::int AS projected
			FROM appointments
			WHERE business_id = ${biz}
				AND status IN ('pending', 'confirmed')
				AND source <> 'block'
				AND starts_at > now()
				AND (starts_at AT TIME ZONE ${tz})::date
					BETWEEN ${from}::date AND ${to}::date`)) as unknown as Rows<{
			projected: number;
		}>;

		// ── F05.7 ocupação ──
		const availRows = (await db.execute(sql`
			WITH days AS (
				SELECT generate_series(${from}::date, ${to}::date, interval '1 day')::date AS day
			),
			wh_rows AS (
				SELECT d.day, wh.user_id, wh.start_time, wh.end_time
				FROM days d
				JOIN working_hours wh ON wh.weekday = extract(dow from d.day)::int
				JOIN users u ON u.id = wh.user_id AND u.business_id = ${biz}
			),
			base AS (
				SELECT day, sum(extract(epoch FROM (end_time - start_time)) / 60)::int AS mins
				FROM wh_rows GROUP BY day
			),
			-- folgas sobrepostas do mesmo profissional viram um intervalo só,
			-- senão os minutos em comum são descontados mais de uma vez
			merged_offs AS (
				SELECT tf.user_id, unnest(range_agg(tstzrange(tf.starts_at, tf.ends_at))) AS off
				FROM time_offs tf
				JOIN users u ON u.id = tf.user_id AND u.business_id = ${biz}
				GROUP BY tf.user_id
			),
			offs AS (
				SELECT r.day,
					sum(extract(epoch FROM (
						LEAST(upper(mo.off), (r.day::timestamp + r.end_time) AT TIME ZONE ${tz})
						- GREATEST(lower(mo.off), (r.day::timestamp + r.start_time) AT TIME ZONE ${tz})
					)) / 60)::int AS off_mins
				FROM wh_rows r
				JOIN merged_offs mo ON mo.user_id = r.user_id
					AND lower(mo.off) < (r.day::timestamp + r.end_time) AT TIME ZONE ${tz}
					AND upper(mo.off) > (r.day::timestamp + r.start_time) AT TIME ZONE ${tz}
				GROUP BY r.day
			)
			SELECT base.day::text AS day, base.mins - COALESCE(offs.off_mins, 0) AS mins
			FROM base LEFT JOIN offs ON offs.day = base.day`)) as unknown as Rows<{
			day: string;
			mins: number;
		}>;
		const availableByDay = new Map(availRows.map((r) => [r.day, r.mins]));

		const occRows = (await db.execute(sql`
						SELECT (starts_at AT TIME ZONE ${tz})::date::text AS day,
							sum(CASE WHEN source <> 'block' THEN extract(epoch FROM (ends_at - starts_at)) / 60 ELSE 0 END)::int AS occupied,
							sum(CASE WHEN source = 'block' AND status IN ('pending', 'confirmed')
					         THEN extract(epoch FROM (ends_at - starts_at)) / 60 ELSE 0 END)::int AS blocked
			FROM appointments
			WHERE business_id = ${biz}
				AND status IN ('pending', 'confirmed', 'done')
				AND source IN ('app', 'public_link', 'block')
				AND (starts_at AT TIME ZONE ${tz})::date
					BETWEEN ${from}::date AND ${to}::date
			GROUP BY 1`)) as unknown as Rows<{
			day: string;
			occupied: number;
			blocked: number;
		}>;
		const occByDay = new Map(occRows.map((r) => [r.day, r]));

		// ── F05.4/F05.8 atendimentos (D10) e clientes ──
		// AC-02: done/sold/ticket/avg_per_client espelham o finance-reports (D10),
		// que NÃO filtra cliente soft-deleted; o filtro deleted_at vale SÓ para as
		// métricas de clientes F05.8 (active/new/returning) — achado F1 do QA.
		const doneRows = (await db.execute(sql`
			SELECT (a.starts_at AT TIME ZONE ${tz})::date::text AS day,
			       a.client_id, a.price_cents,
			       (cl.deleted_at IS NOT NULL) AS client_deleted
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id
			WHERE a.business_id = ${biz}
				AND a.status = 'done' AND a.source <> 'block'
				AND (a.starts_at AT TIME ZONE ${tz})::date
					BETWEEN ${from}::date AND ${to}::date`)) as unknown as Rows<{
			day: string;
			client_id: string;
			price_cents: number;
			client_deleted: boolean;
		}>;
		const doneByDay = new Map<string, { count: number; sold: number }>();
		const clientVisits = new Map<string, number>();
		const doneClients = new Set<string>();
		let doneCount = 0;
		let sold = 0;
		for (const r of doneRows) {
			const d = doneByDay.get(r.day) ?? { count: 0, sold: 0 };
			d.count += 1;
			d.sold += r.price_cents;
			doneByDay.set(r.day, d);
			doneCount += 1;
			sold += r.price_cents;
			doneClients.add(r.client_id);
			// F05.8: métricas de clientes só para não-deletados
			if (!r.client_deleted) {
				clientVisits.set(r.client_id, (clientVisits.get(r.client_id) ?? 0) + 1);
			}
		}
		const active = clientVisits.size;
		let returning = 0;
		for (const n of clientVisits.values()) if (n >= 2) returning += 1;

		// novos: 1º done do negócio (histórico completo até `to`) na janela
		const firstRows = (await db.execute(sql`
			SELECT a.client_id, min((a.starts_at AT TIME ZONE ${tz})::date)::text AS first_day
			FROM appointments a
			JOIN clients cl ON cl.id = a.client_id AND cl.deleted_at IS NULL
			WHERE a.business_id = ${biz}
				AND a.status = 'done' AND a.source <> 'block'
				AND (a.starts_at AT TIME ZONE ${tz})::date <= ${to}::date
			GROUP BY 1`)) as unknown as Rows<{
			client_id: string;
			first_day: string;
		}>;
		let newClients = 0;
		for (const r of firstRows) {
			if (clientVisits.has(r.client_id) && inWindow(r.first_day)) {
				newClients += 1;
			}
		}

		// ── série diária (§5.1 — sempre no contrato) ──
		const series = eachDay(p.from, p.to).map((day) => {
			const occ = occByDay.get(day);
			const done = doneByDay.get(day);
			return {
				date: day,
				revenue_cents: revenueByDay.get(day) ?? 0,
				sold_cents: done?.sold ?? 0,
				done_count: done?.count ?? 0,
				occupied_minutes: occ?.occupied ?? 0,
				available_minutes: availableByDay.get(day) ?? 0,
			};
		});

		let available = 0;
		let occupied = 0;
		let blocked = 0;
		for (const s of series) {
			available += s.available_minutes;
			occupied += s.occupied_minutes;
			blocked += occByDay.get(s.date)?.blocked ?? 0;
		}
		const occupancyPct =
			available > 0 ? Math.round((occupied / available) * 1000) / 10 : 0;
		/* v8 ignore next -- agregação COALESCE sempre retorna 1 linha */
		const openCents = openRow?.open ?? 0;
		/* v8 ignore next -- idem */
		const projectedCents = projRow?.projected ?? 0;

		return c.json({
			from,
			to,
			timezone: tz,
			generated_at: new Date().toISOString(),
			revenue: {
				realized_cents: realized,
				open_cents: openCents,
				projected_cents: projectedCents,
			},
			services: {
				done_count: doneCount,
				sold_cents: sold,
				avg_ticket_cents: doneCount ? Math.round(sold / doneCount) : 0,
				// AC-02: COUNT(DISTINCT client_id) dos done — igual ao finance-reports
				avg_per_client_cents: doneClients.size
					? Math.round(sold / doneClients.size)
					: 0,
			},
			occupancy: {
				available_minutes: available,
				occupied_minutes: occupied,
				blocked_minutes: blocked,
				occupancy_pct: occupancyPct,
			},
			clients: {
				active,
				new: newClients,
				returning,
				recurrence_pct:
					active > 0 ? Math.round((returning / active) * 1000) / 10 : 0,
			},
			series,
		});
	});

	return routes;
}
