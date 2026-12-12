/**
 * GET /v1/admin/metrics — KPIs agregados de negócio (SPEC-metrics-dashboard v1.0.0).
 *
 * Um endpoint, 7 blocos (meta/top/funnel/cohorts/usage/tickets/rankings),
 * tudo resolvido em SQL agregado (uma consulta por bloco, sem N+1).
 * Leitura: NÃO gera admin_audit_log (RF-01). Sem PII nos agregados —
 * owner_email só em usage.items e rankings.super_users (ADR-M9).
 *
 * Rebase pós-freeze (staging 2.3.x): o preço do plano agora vive no banco
 * (billing_settings + businesses.plan_price_cents, migration 0040). MRR usa
 * COALESCE(plan_price_cents, billing_settings.monthly_cents) — a env
 * ASAAS_PLAN_VALUE não existe mais. O carimbo 0045 alimenta churn/LTV.
 */

import { sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "../db/connection.js";

/** Cache TTL: o painel de manhã não pode martelar o banco a cada clique. */
const TTL_MS = 5 * 60_000;
let cache: { expiresAt: number; payload: Record<string, unknown> } | null =
	null;

/** Limpa o cache (testes e futuro botão "atualizar"). */
export function clearMetricsCache() {
	cache = null;
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const pct = (num: number, den: number) =>
	den > 0 ? round1((num / den) * 100) : 0.0;

type Row = Record<string, unknown>;
// chamadas sempre recebem ::int do Postgres (nunca null/bigint-string)
const n = (v: unknown) => Number(v);
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));

/** Preço padrão do plano: painel de billing (0040); fallback do seed. */
export async function defaultPrices(db: Db) {
	const rows = (await db.execute(
		sql`SELECT monthly_cents, annual_cents FROM billing_settings WHERE id = 1`,
	)) as Row[];
	const r = rows[0]!;
	return {
		monthly: r ? n(r.monthly_cents) : 6499,
		annual: r ? n(r.annual_cents) : 64990,
	};
}

/** Topo: contagens, MRR do estado atual, churn 30d e LTV estimado (ADR-M6). */
async function topBlock(db: Db, monthly: number, annual: number) {
	const rows = (await db.execute(sql`
		WITH b AS (
			SELECT created_at, subscription_status, suspended_at, plan,
				plan_price_cents, subscription_status_changed_at,
				asaas_subscription_id,
				CASE
					WHEN subscription_status IN ('active', 'past_due') THEN now()
					WHEN subscription_status = 'canceled'
						AND subscription_status_changed_at IS NOT NULL
						THEN subscription_status_changed_at
					ELSE NULL
				END AS terminus,
				COALESCE(CASE WHEN plan = 'annual'
					THEN COALESCE(plan_price_cents, ${annual})::numeric / 12
					ELSE COALESCE(plan_price_cents, ${monthly})
				END, 0) AS monthly_equiv
			FROM businesses WHERE is_platform_internal = false
		)
		SELECT
			count(*)::int AS total_tenants,
			count(*) FILTER (WHERE subscription_status = 'active')::int AS active,
			count(*) FILTER (WHERE subscription_status = 'past_due')::int AS past_due,
			count(*) FILTER (WHERE subscription_status = 'trial')::int AS trial,
			count(*) FILTER (WHERE subscription_status = 'incomplete')::int AS incomplete,
			count(*) FILTER (WHERE subscription_status = 'pilot')::int AS pilot,
			count(*) FILTER (WHERE subscription_status = 'canceled')::int AS canceled_total,
			count(*) FILTER (WHERE suspended_at IS NOT NULL)::int AS suspended,
			COALESCE(SUM(COALESCE(plan_price_cents, ${monthly}))
				FILTER (WHERE subscription_status = 'active'), 0)::int AS mrr_cents,
			COALESCE(SUM(COALESCE(plan_price_cents, ${monthly}))
				FILTER (WHERE subscription_status = 'past_due'), 0)::int AS mrr_at_risk_cents,
			count(*) FILTER (WHERE subscription_status = 'canceled'
				AND subscription_status_changed_at >= now() - interval '30 days')::int AS churn_30d_count,
			COALESCE(round(avg(
				CEIL(EXTRACT(EPOCH FROM (terminus - created_at)) / 2592000.0)
				* monthly_equiv
				) FILTER (WHERE asaas_subscription_id IS NOT NULL)
				), 0)::int AS ltv_avg_cents
		FROM b
	`)) as Row[];
	const t = rows[0]!;
	const churn = n(t.churn_30d_count);
	const active = n(t.active);
	const pastDue = n(t.past_due);
	return {
		total_tenants: n(t.total_tenants),
		active,
		past_due: pastDue,
		trial: n(t.trial),
		incomplete: n(t.incomplete),
		pilot: n(t.pilot),
		canceled_total: n(t.canceled_total),
		suspended: n(t.suspended),
		mrr_cents: n(t.mrr_cents),
		mrr_at_risk_cents: n(t.mrr_at_risk_cents),
		past_due_pct: pct(pastDue, active + pastDue),
		churn_30d_count: churn,
		churn_30d_rate: pct(churn, active + pastDue + churn),
		ltv_avg_cents: n(t.ltv_avg_cents),
	};
}

/** Funil signup → checkout_started → paid (ADR-M3, com annual_ref). */
async function funnelWindow(db: Db, days: number | null) {
	const window =
		days === null
			? sql``
			: sql`AND created_at >= now() - ${`${days} days`}::interval`;
	const rows = (await db.execute(sql`
		SELECT
			count(*)::int AS signups,
			count(*) FILTER (WHERE asaas_subscription_id IS NOT NULL
				OR annual_ref IS NOT NULL)::int AS checkout_started,
			count(*) FILTER (WHERE subscription_status IN
				('active', 'past_due', 'canceled'))::int AS paid
		FROM businesses
		WHERE is_platform_internal = false ${window}
	`)) as Row[];
	const r = rows[0]!;
	const signups = n(r.signups);
	const checkout = n(r.checkout_started);
	const paid = n(r.paid);
	return {
		signups,
		checkout_started: checkout,
		paid,
		signup_to_checkout_pct: pct(checkout, signups),
		checkout_to_paid_pct: pct(paid, checkout),
		signup_to_paid_pct: pct(paid, signups),
	};
}

/** Coortes por mês de signup × atividade (ADR-M5, máx 12). */
async function cohortsBlock(db: Db) {
	const signups = (await db.execute(sql`
		SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS cohort_month,
			count(*)::int AS signups
		FROM businesses WHERE is_platform_internal = false
		GROUP BY 1
	`)) as Row[];
	const ret = (await db.execute(sql`
		WITH b AS (
			SELECT id, date_trunc('month', created_at) AS cm
			FROM businesses WHERE is_platform_internal = false
		), a AS (
			SELECT business_id, date_trunc('month', created_at) AS am
			FROM appointments WHERE source <> 'block'
		)
		SELECT to_char(b.cm, 'YYYY-MM') AS cohort_month,
			((EXTRACT(YEAR FROM a.am) - EXTRACT(YEAR FROM b.cm)) * 12
				+ (EXTRACT(MONTH FROM a.am) - EXTRACT(MONTH FROM b.cm)))::int AS idx,
			count(DISTINCT b.id)::int AS retained
		FROM b JOIN a ON a.business_id = b.id
		WHERE a.am >= b.cm
		GROUP BY 1, 2
	`)) as Row[];
	const byCohort = new Map<string, Map<number, number>>();
	for (const r of ret) {
		const m = byCohort.get(String(r.cohort_month)) ?? new Map<number, number>();
		m.set(n(r.idx), n(r.retained));
		byCohort.set(String(r.cohort_month), m);
	}
	const now = new Date();
	return signups
		.map((r) => {
			const cm = String(r.cohort_month);
			return {
				cohort_month: cm,
				signups: n(r.signups),
				months_elapsed: Math.max(
					0,
					(now.getUTCFullYear() - Number(cm.slice(0, 4))) * 12 +
						(now.getUTCMonth() + 1 - Number(cm.slice(5, 7))),
				),
			};
		})
		.sort((a, b) => b.cohort_month.localeCompare(a.cohort_month))
		.slice(0, 12)
		.reverse()
		.map((c) => {
			const m = byCohort.get(c.cohort_month);
			const retained: number[] = [];
			for (let k = 0; k < Math.min(c.months_elapsed, 12); k++) {
				retained.push(m?.get(k) ?? 0);
			}
			return { cohort_month: c.cohort_month, signups: c.signups, retained };
		});
}

/** Uso por tenant (único bloco paginado — ADR-M1). */
async function usageBlock(db: Db, page: number, pageSize: number) {
	const offset = (page - 1) * pageSize;
	const rows = (await db.execute(sql`
		SELECT b.id AS business_id, b.name, o.email AS owner_email,
			b.subscription_status, b.suspended_at,
			COALESCE(ap.a30, 0)::int AS appts_last_30d,
			COALESCE(ap.p30, 0)::int AS appts_prev_30d,
			COALESCE(ap.a14, 0)::int AS appts_last_14d,
			COALESCE(ap.p14, 0)::int AS appts_prev_14d,
			COALESCE(ap.noshow_pct, 0) AS noshow_pct,
			COALESCE(cl.clients, 0)::int AS clients,
			(b.gcal_connected_at IS NOT NULL) AS gcal_connected,
			b.whatsapp_pro_enabled AS whatsapp_pro,
			(f.x IS NOT NULL) AS finance_used
		FROM businesses b
		LEFT JOIN LATERAL (
			SELECT email FROM users WHERE business_id = b.id AND role = 'owner' LIMIT 1
		) o ON true
		LEFT JOIN LATERAL (
			SELECT
				count(*) FILTER (WHERE created_at >= now() - interval '30 days')::int AS a30,
				count(*) FILTER (WHERE created_at >= now() - interval '60 days'
					AND created_at < now() - interval '30 days')::int AS p30,
				count(*) FILTER (WHERE created_at >= now() - interval '14 days')::int AS a14,
				count(*) FILTER (WHERE created_at >= now() - interval '28 days'
					AND created_at < now() - interval '14 days')::int AS p14,
				round(100.0 * count(*) FILTER (WHERE status = 'noshow')
					/ nullif(count(*) FILTER (WHERE status IN ('done', 'noshow')
						AND starts_at < now()), 0), 1) AS noshow_pct
			FROM appointments
			WHERE business_id = b.id AND source <> 'block'
				AND created_at >= now() - interval '90 days'
		) ap ON true
		LEFT JOIN LATERAL (
			SELECT count(*)::int AS clients FROM clients WHERE business_id = b.id
		) cl ON true
		LEFT JOIN LATERAL (
			SELECT 1 AS x FROM transactions
			WHERE business_id = b.id AND voided_at IS NULL LIMIT 1
		) f ON true
		WHERE b.is_platform_internal = false
		ORDER BY COALESCE(ap.a30, 0) DESC, b.name ASC
		LIMIT ${pageSize} OFFSET ${offset}
	`)) as Row[];
	const totalRows = (await db.execute(sql`
		SELECT count(*)::int AS total FROM businesses WHERE is_platform_internal = false
	`)) as Row[];
	const totalRow = totalRows[0]!;
	const items = rows.map((r) => {
		const a14 = n(r.appts_last_14d);
		const p14 = n(r.appts_prev_14d);
		return {
			business_id: String(r.business_id),
			name: String(r.name),
			owner_email: s(r.owner_email),
			subscription_status: String(r.subscription_status),
			suspended: r.suspended_at !== null && r.suspended_at !== undefined,
			appts_last_30d: n(r.appts_last_30d),
			appts_prev_30d: n(r.appts_prev_30d),
			appts_last_14d: a14,
			appts_prev_14d: p14,
			usage_declining: p14 >= 2 && a14 * 2 <= p14,
			noshow_pct: Number(r.noshow_pct),
			clients: n(r.clients),
			gcal_connected: r.gcal_connected === true,
			whatsapp_pro: r.whatsapp_pro === true,
			finance_used: r.finance_used === true,
		};
	});
	return { page, page_size: pageSize, total: n(totalRow.total), items };
}

/** KPIs de chamados (SPEC §5): FRT médio e % resolvido ≤ 48h. */
async function ticketsBlock(db: Db) {
	const rows = (await db.execute(sql`
		SELECT
			count(*) FILTER (WHERE t.created_at >= now() - interval '30 days')::int AS created_30d,
			count(*) FILTER (WHERE t.status = 'open')::int AS open_now,
			count(*) FILTER (WHERE t.status = 'in_progress')::int AS in_progress_now,
			count(*) FILTER (WHERE t.status IN ('resolved', 'closed')
				AND t.updated_at >= now() - interval '30 days')::int AS resolved_30d,
			count(*) FILTER (WHERE t.status IN ('resolved', 'closed')
				AND t.updated_at >= now() - interval '30 days'
				AND t.updated_at - t.created_at <= interval '48 hours')::int AS resolved_48h,
			round(avg(EXTRACT(EPOCH FROM (frt.first_staff - t.created_at)) / 60)
				FILTER (WHERE t.created_at >= now() - interval '30 days'))::int
				AS avg_first_response_min
		FROM support_tickets t
		LEFT JOIN LATERAL (
			SELECT min(created_at) AS first_staff
			FROM support_ticket_messages m
			WHERE m.ticket_id = t.id AND m.author_role = 'staff'
		) frt ON true
	`)) as Row[];
	const r = rows[0]!;
	return {
		created_30d: n(r.created_30d),
		open_now: n(r.open_now),
		in_progress_now: n(r.in_progress_now),
		resolved_30d: n(r.resolved_30d),
		avg_first_response_min:
			r.avg_first_response_min === null ? null : n(r.avg_first_response_min),
		resolved_48h_pct: pct(n(r.resolved_48h), n(r.resolved_30d)),
	};
}

/** Rankings: planos (real desde 0040) e super users (ADR-M10). */
async function rankingsBlock(db: Db) {
	const planRows = (await db.execute(sql`
		SELECT COALESCE(plan, 'sem_plano') AS plan, subscription_status, count(*)::int AS c
		FROM businesses WHERE is_platform_internal = false
		GROUP BY 1, 2
	`)) as Row[];
	const plans: Record<string, Record<string, number>> = {};
	for (const r of planRows) {
		const byStatus: Record<string, number> = plans[String(r.plan)] ?? {};
		byStatus[String(r.subscription_status)] = n(r.c);
		plans[String(r.plan)] = byStatus;
	}
	const nRows = (await db.execute(sql`
		SELECT count(*)::int AS n FROM (
			SELECT b.id FROM businesses b
			JOIN appointments a ON a.business_id = b.id
			WHERE b.is_platform_internal = false
				AND a.source <> 'block' AND a.created_at >= now() - interval '30 days'
			GROUP BY b.id
		) t
	`)) as Row[];
	const nRow = nRows[0]!;
	const limit = Math.ceil(0.2 * n(nRow.n));
	const superRows = limit
		? ((await db.execute(sql`
			SELECT b.id AS business_id, b.name, o.email AS owner_email,
				count(*)::int AS appts_last_30d
			FROM businesses b
			JOIN appointments a ON a.business_id = b.id
				AND a.source <> 'block' AND a.created_at >= now() - interval '30 days'
			LEFT JOIN LATERAL (
				SELECT email FROM users WHERE business_id = b.id AND role = 'owner' LIMIT 1
			) o ON true
			WHERE b.is_platform_internal = false
			GROUP BY b.id, b.name, o.email
			ORDER BY appts_last_30d DESC, b.name ASC
			LIMIT ${limit}
		`)) as Row[])
		: [];
	return {
		plans,
		super_users: superRows.map((r) => ({
			business_id: String(r.business_id),
			name: String(r.name),
			owner_email: s(r.owner_email),
			appts_last_30d: n(r.appts_last_30d),
		})),
	};
}

/** Blocos agregados (sem usage, que é paginado). */
async function aggregate(db: Db) {
	const { monthly, annual } = await defaultPrices(db);
	const [top, funnel30, funnelAll, cohorts, tickets, rankings] =
		await Promise.all([
			topBlock(db, monthly, annual),
			funnelWindow(db, 30),
			funnelWindow(db, null),
			cohortsBlock(db),
			ticketsBlock(db),
			rankingsBlock(db),
		]);
	return {
		meta: {
			generated_at: new Date().toISOString(),
			plan_value_cents: monthly,
			price_source: "billing_settings",
			churn_note: "carimbos de transição começam no deploy (0045)",
		},
		top,
		funnel: { last_30d: funnel30, all_time: funnelAll },
		cohorts,
		tickets,
		rankings,
	};
}

/**
 * Handler de GET /metrics (montado dentro de adminRoutes — guard herdado:
 * adminCors → firebaseAuth → requirePlatformAdmin). Cache de 5 min sobre os
 * blocos agregados; usage (paginado) recalcula por página. Erro nunca
 * cacheia. Leitura não gera audit log.
 */
export function metricsHandler(db: Db) {
	return async (c: Context) => {
		const rawPage = Number(c.req.query("page") ?? "1");
		const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
		const pageSize = 20; // ADR-M1: sem query params além da página do usage
		try {
			if (!cache || cache.expiresAt < Date.now()) {
				cache = {
					expiresAt: Date.now() + TTL_MS,
					payload: await aggregate(db),
				};
			}
			const usage = await usageBlock(db, page, pageSize);
			return c.json({ ...cache.payload, usage });
		} catch (e) {
			// erro não cacheia (cache segue null ou expirado)
			console.error("[admin-metrics] falha ao agregar:", e);
			return c.json({ error: "Falha ao calcular métricas." }, 500);
		}
	};
}
