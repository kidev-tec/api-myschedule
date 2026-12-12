/**
 * Rotas /v1/admin/* — Admin MVP (SPEC-admin RF-A1/A2/A3/A6).
 *
 * Todas exigem Firebase token válido + requirePlatformAdminFactory (montado
 * em app.ts ANTES destas rotas). O paywall comercial não se aplica aqui.
 *
 * - GET  /tenants            lista paginada, busca, filtro de status
 * - GET  /tenants/:id        detalhe seguro
 * - PATCH /tenants/:id/status  suspender / reativar (+ auditoria mesma tx)
 * - GET  /tenants/:id/billing  409 billing_not_configured (frente Asaas)
 * - GET  /audit-log          auditoria paginada, filtros, máx 90 dias
 * - GET  /users              lista de usuários (SPEC-admin-mvp2 RF-01)
 * - GET  /subscribers        assinantes (RF-02)
 * - GET  /professional-links vínculos profissional↔estabelecimento (RF-04)
 * - GET  /metrics           KPIs agregados (SPEC-metrics-dashboard)
 */

import {
	and,
	asc,
	desc,
	eq,
	gte,
	ilike,
	isNotNull,
	lte,
	or,
	sql,
} from "drizzle-orm";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import {
	adminAuditLog,
	businesses,
	professionalLinks,
	supportTicketMessages,
	supportTickets,
	users,
} from "../db/schema.js";
import { effectiveStatus } from "../domain/access.js";
import { exportBusinessData } from "../domain/data-export.js";
import { hashIp } from "../domain/hash-ip.js";
import { clientIp, type PlatformAdmin } from "../middleware/admin-guard.js";
import type { AppEnv } from "../types.js";
import { metricsHandler } from "./admin-metrics.js";
import { BODY_MAX, BODY_MIN } from "./tickets.js";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TENANT_STATUSES = [
	"active",
	"suspended",
	"trial",
	"active_subscription",
	"past_due",
	"canceled",
] as const;
export type TenantStatusFilter = (typeof TENANT_STATUSES)[number];

/** Status possíveis de chamado (SPEC-tickets-mvp RF-01). */
export const TICKET_STATUSES = [
	"open",
	"in_progress",
	"resolved",
	"closed",
] as const;

/**
 * QA F1: transições válidas de PATCH (SPEC RF-03) — cadeia linear com
 * reabertura resolved→open e closed→open pelo administrador.
 */
const VALID_TRANSITIONS = new Set([
	"open→in_progress",
	"in_progress→resolved",
	"resolved→closed",
	"resolved→open",
	"closed→open",
]);

/** Insere linha de auditoria dentro da transação da mutação. Falha aborta. */
export async function appendAdminAudit(
	tx: Db | Parameters<Parameters<Db["transaction"]>[0]>[0],
	input: {
		whoUserId: string;
		what: string;
		targetType: string;
		targetId: string;
		metadata: Record<string, unknown>;
		ip: string;
	},
): Promise<void> {
	await tx.insert(adminAuditLog).values({
		whoUserId: input.whoUserId,
		what: input.what,
		targetType: input.targetType,
		targetId: input.targetId,
		metadata: input.metadata,
		ip: input.ip,
	});
}

function parsePagination(c: {
	req: { query: (k: string) => string | undefined };
}): { page: number; pageSize: number } | null {
	const pageRaw = c.req.query("page") ?? "1";
	const sizeRaw = c.req.query("page_size") ?? "20";
	const page = Number(pageRaw);
	const pageSize = Number(sizeRaw);
	if (!Number.isInteger(page) || page < 1) return null;
	if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
		return null;
	}
	return { page, pageSize };
}

/** Lista de owner por business (role owner; legado sem owner → email null). */
function ownersSubquery() {
	return db
		.select({
			businessId: users.businessId,
			email: sql<
				string | null
			>`max(case when ${users.role} = 'owner' then ${users.email} end)`.as(
				"email",
			),
			name: sql<
				string | null
			>`max(case when ${users.role} = 'owner' then ${users.name} end)`.as(
				"owner_name",
			),
		})
		.from(users)
		.groupBy(users.businessId)
		.as("owners");
}

let db: Db;

export function adminRoutes(databaseUrl: string) {
	db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	// GET /tenants — lista paginada com busca e filtro.
	routes.get("/tenants", async (c) => {
		const pg = parsePagination(c);
		if (!pg)
			return c.json({ error: "Parâmetros de paginação inválidos." }, 400);
		const q = c.req.query("q")?.trim() ?? "";
		if (q.length > 120) {
			return c.json({ error: "Busca excede 120 caracteres." }, 400);
		}
		const status = c.req.query("status");
		if (
			status !== undefined &&
			!(TENANT_STATUSES as readonly string[]).includes(status)
		) {
			return c.json({ error: "status inválido." }, 400);
		}

		const owners = ownersSubquery();
		const conds = [eq(businesses.isPlatformInternal, false)];
		if (q) {
			conds.push(
				or(ilike(businesses.name, `%${q}%`), ilike(owners.email, `%${q}%`))!,
			);
		}
		if (status === "active") conds.push(sql`${businesses.suspendedAt} is null`);
		if (status === "suspended") {
			conds.push(sql`${businesses.suspendedAt} is not null`);
		}
		if (status === "trial") {
			conds.push(eq(businesses.subscriptionStatus, "trial"));
		}
		if (status === "active_subscription") {
			conds.push(eq(businesses.subscriptionStatus, "active"));
		}
		if (status === "past_due") {
			conds.push(eq(businesses.subscriptionStatus, "past_due"));
		}
		if (status === "canceled") {
			conds.push(eq(businesses.subscriptionStatus, "canceled"));
		}
		const where = and(...conds);

		const items = await db
			.select({
				id: businesses.id,
				name: businesses.name,
				slug: businesses.slug,
				ownerEmail: owners.email,
				ownerName: owners.name,
				subscriptionStatus: businesses.subscriptionStatus,
				trialEndsAt: businesses.trialEndsAt,
				suspendedAt: businesses.suspendedAt,
				createdAt: businesses.createdAt,
			})
			.from(businesses)
			.leftJoin(owners, eq(owners.businessId, businesses.id))
			.where(where)
			.orderBy(desc(businesses.createdAt), desc(businesses.id))
			.limit(pg.pageSize)
			.offset((pg.page - 1) * pg.pageSize);

		const totalRows = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(businesses)
			.leftJoin(owners, eq(owners.businessId, businesses.id))
			.where(where);
		const total = totalRows[0]!.count;

		return c.json({
			items: items.map((t) => ({
				id: t.id,
				name: t.name,
				slug: t.slug,
				owner_email: t.ownerEmail,
				owner_name: t.ownerName,
				subscription_status: t.subscriptionStatus,
				trial_ends_at: t.trialEndsAt?.toISOString() ?? null,
				suspended_at: t.suspendedAt?.toISOString() ?? null,
				created_at: t.createdAt.toISOString(),
			})),
			page: pg.page,
			page_size: pg.pageSize,
			total,
		});
	});

	// GET /tenants/:id — detalhe seguro (404 se interno/inexistente).
	routes.get("/tenants/:id", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "id inválido." }, 400);
		const owners = ownersSubquery();
		const rows = await db
			.select({
				id: businesses.id,
				name: businesses.name,
				slug: businesses.slug,
				ownerEmail: owners.email,
				ownerName: owners.name,
				subscriptionStatus: businesses.subscriptionStatus,
				trialEndsAt: businesses.trialEndsAt,
				suspendedAt: businesses.suspendedAt,
				suspensionReason: businesses.suspensionReason,
				createdAt: businesses.createdAt,
			})
			.from(businesses)
			.leftJoin(owners, eq(owners.businessId, businesses.id))
			.where(
				and(eq(businesses.id, id), eq(businesses.isPlatformInternal, false)),
			)
			.limit(1);
		const t = rows[0];
		if (!t) return c.json({ error: "tenant não encontrado." }, 404);
		return c.json({
			id: t.id,
			name: t.name,
			slug: t.slug,
			owner_email: t.ownerEmail,
			owner_name: t.ownerName,
			subscription_status: t.subscriptionStatus,
			trial_ends_at: t.trialEndsAt?.toISOString() ?? null,
			suspended_at: t.suspendedAt?.toISOString() ?? null,
			suspension_reason: t.suspensionReason,
			created_at: t.createdAt.toISOString(),
		});
	});

	// GET /tenants/:id/export — dump LGPD (art.18 II) do tenant para o painel.
	// Mesmo JSON do GET /v1/me/export (src/domain/data-export.ts), por
	// business_id. Guard platform_admin já rodou (app.ts); exporta qualquer
	// tenant (inclusive interno é recusado — só tenant real tem titular).
	routes.get("/tenants/:id/export", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "id inválido." }, 400);
		const [b] = await db
			.select({ id: businesses.id })
			.from(businesses)
			.where(
				and(eq(businesses.id, id), eq(businesses.isPlatformInternal, false)),
			)
			.limit(1);
		if (!b) return c.json({ error: "tenant não encontrado." }, 404);
		const admin = c.get("platformAdmin");
		await appendAdminAudit(db, {
			whoUserId: admin.userId,
			what: "tenant.export",
			targetType: "business",
			targetId: id,
			metadata: { lgpd: "art.18 II", scope: "full dump" },
			ip: hashIp(clientIp(c)),
		});
		const data = await exportBusinessData(db, id);
		return c.json({ exported_at: new Date().toISOString(), ...data });
	});

	// PATCH /tenants/:id/status — suspender/reativar + auditoria na mesma tx.
	routes.patch("/tenants/:id/status", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "id inválido." }, 400);
		const body = await c.req
			.json()
			.catch(() => null as unknown as Record<string, unknown>);
		if (!body || typeof body !== "object") {
			return c.json({ error: "Body inválido." }, 400);
		}
		const status = body.status;
		if (status !== "suspended" && status !== "active") {
			return c.json({ error: "status deve ser 'suspended' ou 'active'." }, 400);
		}
		const reason =
			typeof body.reason === "string" ? body.reason.trim() : undefined;
		if (
			status === "suspended" &&
			(!reason || reason.length < 1 || reason.length > 500)
		) {
			return c.json(
				{ error: "reason é obrigatório (1..500) para suspender." },
				400,
			);
		}

		const admin: PlatformAdmin = c.get("platformAdmin");
		const ip = hashIp(clientIp(c)); // RF-S2: nunca IP legível

		const result = await db.transaction(async (tx) => {
			const rows = await tx
				.select({
					id: businesses.id,
					suspendedAt: businesses.suspendedAt,
				})
				.from(businesses)
				.where(
					and(eq(businesses.id, id), eq(businesses.isPlatformInternal, false)),
				)
				.limit(1)
				.for("update");
			const tenant = rows[0];
			if (!tenant) return { code: 404 as const };

			const suspending = status === "suspended";
			if (suspending === (tenant.suspendedAt !== null)) {
				return { code: 409 as const };
			}

			if (suspending) {
				await tx
					.update(businesses)
					.set({
						suspendedAt: new Date(),
						suspendedByUserId: admin.userId,
						suspensionReason: reason,
					})
					.where(eq(businesses.id, id));
			} else {
				await tx
					.update(businesses)
					.set({
						suspendedAt: null,
						suspendedByUserId: null,
						suspensionReason: null,
					})
					.where(eq(businesses.id, id));
			}

			await appendAdminAudit(tx, {
				whoUserId: admin.userId,
				what: suspending ? "tenant.suspended" : "tenant.reactivated",
				targetType: "tenant",
				targetId: id,
				metadata: {
					previous: suspending ? "active" : "suspended",
					new: suspending ? "suspended" : "active",
					...(suspending ? { reason } : {}),
				},
				ip,
			});
			return { code: 200 as const };
		});

		if (result.code === 404) {
			return c.json({ error: "tenant não encontrado." }, 404);
		}
		if (result.code === 409) {
			return c.json({ error: "tenant já está nesse estado." }, 409);
		}

		// Estado final seguro (re-read pós-commit).
		const finalRows = await db
			.select({
				id: businesses.id,
				suspendedAt: businesses.suspendedAt,
				suspensionReason: businesses.suspensionReason,
			})
			.from(businesses)
			.where(eq(businesses.id, id))
			.limit(1);
		// Re-read pós-commit de update que já retornou 200 — row garantida.
		const t = finalRows[0]!;
		return c.json({
			id: t.id,
			suspended_at: t.suspendedAt?.toISOString() ?? null,
			suspension_reason: t.suspensionReason,
		});
	});

	// GET /tenants/:id/billing — contrato defensivo (frente Asaas).
	// Sem projeção billing persistida disponível: 409 explícito, sem dados falsos.
	routes.get("/tenants/:id/billing", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "id inválido." }, 400);
		const rows = await db
			.select({ id: businesses.id })
			.from(businesses)
			.where(
				and(eq(businesses.id, id), eq(businesses.isPlatformInternal, false)),
			)
			.limit(1);
		if (!rows[0]) return c.json({ error: "tenant não encontrado." }, 404);
		return c.json({ error: "billing_not_configured" }, 409);
	});

	// GET /audit-log — leitura paginada; máx 90 dias por consulta.
	routes.get("/audit-log", async (c) => {
		const pg = parsePagination(c);
		if (!pg)
			return c.json({ error: "Parâmetros de paginação inválidos." }, 400);
		const tenantId = c.req.query("tenant_id");
		if (tenantId !== undefined && !UUID_RE.test(tenantId)) {
			return c.json({ error: "tenant_id inválido." }, 400);
		}
		const whoUserId = c.req.query("who_user_id");
		if (whoUserId !== undefined && !UUID_RE.test(whoUserId)) {
			return c.json({ error: "who_user_id inválido." }, 400);
		}
		const what = c.req.query("what");
		if (what !== undefined && what.length > 80) {
			return c.json({ error: "what excede 80 caracteres." }, 400);
		}
		const fromRaw = c.req.query("from");
		const toRaw = c.req.query("to");
		let from: Date | undefined;
		let to: Date | undefined;
		if (fromRaw !== undefined) {
			from = new Date(fromRaw);
			if (Number.isNaN(from.getTime())) {
				return c.json({ error: "from inválido (ISO-8601)." }, 400);
			}
		}
		if (toRaw !== undefined) {
			to = new Date(toRaw);
			if (Number.isNaN(to.getTime())) {
				return c.json({ error: "to inválido (ISO-8601)." }, 400);
			}
		}
		if (from && to && from > to) {
			return c.json({ error: "from deve ser <= to." }, 400);
		}
		if (from && to && to.getTime() - from.getTime() > 90 * 24 * 3600 * 1000) {
			return c.json({ error: "Período máximo de 90 dias." }, 400);
		}

		const conds = [];
		if (tenantId) conds.push(eq(adminAuditLog.targetId, tenantId));
		if (whoUserId) conds.push(eq(adminAuditLog.whoUserId, whoUserId));
		if (what) conds.push(eq(adminAuditLog.what, what));
		if (from) conds.push(gte(adminAuditLog.occurredAt, from));
		if (to) conds.push(lte(adminAuditLog.occurredAt, to));
		const where = conds.length > 0 ? and(...conds) : undefined;

		const items = await db
			.select({
				id: adminAuditLog.id,
				what: adminAuditLog.what,
				targetType: adminAuditLog.targetType,
				targetId: adminAuditLog.targetId,
				metadata: adminAuditLog.metadata,
				occurredAt: adminAuditLog.occurredAt,
				ip: adminAuditLog.ip,
				whoName: users.name,
				whoEmail: users.email,
			})
			.from(adminAuditLog)
			.leftJoin(users, eq(users.id, adminAuditLog.whoUserId))
			.where(where)
			.orderBy(desc(adminAuditLog.occurredAt), desc(adminAuditLog.id))
			.limit(pg.pageSize)
			.offset((pg.page - 1) * pg.pageSize);

		const totalRows = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(adminAuditLog)
			.where(where);
		const total = totalRows[0]!.count;

		return c.json({
			items: items.map((a) => ({
				id: a.id,
				who: { name: a.whoName, email: a.whoEmail },
				what: a.what,
				target: { type: a.targetType, id: a.targetId },
				metadata: a.metadata,
				occurred_at: a.occurredAt.toISOString(),
				ip: a.ip,
			})),
			page: pg.page,
			page_size: pg.pageSize,
			total,
		});
	});

	// GET /users — lista paginada de usuários (exclui business interno).
	// SPEC-admin-mvp2 RF-01: nome, e-mail, estabelecimento, role, criado em.
	routes.get("/users", async (c) => {
		const pg = parsePagination(c);
		if (!pg)
			return c.json({ error: "Parâmetros de paginação inválidos." }, 400);
		const q = c.req.query("q")?.trim() ?? "";
		if (q.length > 120) {
			return c.json({ error: "Busca excede 120 caracteres." }, 400);
		}

		const conds = [eq(businesses.isPlatformInternal, false)];
		if (q) {
			conds.push(
				or(ilike(users.name, `%${q}%`), ilike(users.email, `%${q}%`))!,
			);
		}
		const where = and(...conds);

		const items = await db
			.select({
				id: users.id,
				name: users.name,
				email: users.email,
				role: users.role,
				businessName: businesses.name,
				createdAt: users.createdAt,
			})
			.from(users)
			.innerJoin(businesses, eq(users.businessId, businesses.id))
			.where(where)
			.orderBy(desc(users.createdAt), desc(users.id))
			.limit(pg.pageSize)
			.offset((pg.page - 1) * pg.pageSize);

		const totalRows = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(users)
			.innerJoin(businesses, eq(users.businessId, businesses.id))
			.where(where);
		const total = totalRows[0]!.count;

		return c.json({
			items: items.map((u) => ({
				id: u.id,
				name: u.name,
				email: u.email,
				role: u.role,
				business_name: u.businessName,
				created_at: u.createdAt.toISOString(),
			})),
			page: pg.page,
			page_size: pg.pageSize,
			total,
		});
	});

	// GET /subscribers — assinantes: quem já pagou o AGENVA ao menos uma vez.
	// A cobrança fica no próprio estabelecimento (plano, validade, ids do
	// Asaas); a tabela `subscriptions` antiga não é mais escrita.
	routes.get("/subscribers", async (c) => {
		const pg = parsePagination(c);
		if (!pg)
			return c.json({ error: "Parâmetros de paginação inválidos." }, 400);
		const q = c.req.query("q")?.trim() ?? "";
		if (q.length > 120) {
			return c.json({ error: "Busca excede 120 caracteres." }, 400);
		}
		const status = c.req.query("status");
		if (status !== undefined && status.length > 20) {
			return c.json({ error: "status inválido." }, 400);
		}

		const owners = ownersSubquery();
		const conds = [
			eq(businesses.isPlatformInternal, false),
			isNotNull(businesses.plan),
		];
		if (q) {
			conds.push(
				or(
					ilike(businesses.name, `%${q}%`),
					ilike(owners.email, `%${q}%`),
					ilike(businesses.asaasSubscriptionId, `%${q}%`),
					ilike(businesses.annualRef, `%${q}%`),
				)!,
			);
		}
		// mesma regra do acesso (effectiveStatus): pago até X + 3 dias
		const graceOk = sql`${businesses.paidUntil} + interval '3 days' > now()`;
		const filters: Record<string, ReturnType<typeof sql>> = {
			active: sql`(${businesses.subscriptionStatus} IN ('active', 'past_due') AND ${graceOk})
				OR (${businesses.subscriptionStatus} = 'active' AND ${businesses.paidUntil} IS NULL)`,
			past_due: sql`(${businesses.subscriptionStatus} IN ('active', 'past_due') AND NOT ${graceOk})
				OR (${businesses.subscriptionStatus} = 'past_due' AND ${businesses.paidUntil} IS NULL)`,
			canceled: sql`${businesses.subscriptionStatus} = 'canceled'`,
		};
		if (status) {
			const filter = filters[status];
			if (!filter) return c.json({ error: "status inválido." }, 400);
			conds.push(sql`(${filter})`);
		}
		const where = and(...conds);

		const items = await db
			.select({
				biz: businesses,
				ownerEmail: owners.email,
			})
			.from(businesses)
			.leftJoin(owners, eq(owners.businessId, businesses.id))
			.where(where)
			.orderBy(desc(businesses.paidUntil), asc(businesses.name))
			.limit(pg.pageSize)
			.offset((pg.page - 1) * pg.pageSize);

		const totalRows = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(businesses)
			.leftJoin(owners, eq(owners.businessId, businesses.id))
			.where(where);
		const total = totalRows[0]!.count;

		return c.json({
			items: items.map(({ biz, ownerEmail }) => ({
				id: biz.id,
				business_id: biz.id,
				business_name: biz.name,
				owner_email: ownerEmail,
				plan: biz.plan,
				// situação que vale agora (pago até X + 3 dias, cancelada até o fim)
				status: effectiveStatus(biz),
				canceled: biz.subscriptionStatus === "canceled",
				price_cents: biz.planPriceCents,
				installments: biz.annualInstallments,
				platform: "asaas",
				external_id: biz.asaasSubscriptionId ?? biz.annualRef,
				expires_at: biz.paidUntil?.toISOString() ?? null,
			})),
			page: pg.page,
			page_size: pg.pageSize,
			total,
		});
	});

	// GET /professional-links — vínculos profissional↔estabelecimento.
	// SPEC-admin-mvp2 RF-04: filtro por business (agregador) + status.
	routes.get("/professional-links", async (c) => {
		const pg = parsePagination(c);
		if (!pg)
			return c.json({ error: "Parâmetros de paginação inválidos." }, 400);
		const businessId = c.req.query("business_id");
		if (businessId !== undefined && !UUID_RE.test(businessId)) {
			return c.json({ error: "business_id inválido." }, 400);
		}
		const status = c.req.query("status");
		if (status !== undefined && status.length > 20) {
			return c.json({ error: "status inválido." }, 400);
		}

		const conds = [];
		if (businessId)
			conds.push(eq(professionalLinks.aggregatorBusinessId, businessId));
		if (status) conds.push(eq(professionalLinks.status, status));
		const where = conds.length ? and(...conds) : undefined;

		const rows = await db
			.select({
				id: professionalLinks.id,
				businessId: businesses.id,
				businessName: businesses.name,
				professionalUserId: users.id,
				professionalName: users.name,
				professionalEmail: users.email,
				status: professionalLinks.status,
				requestedBy: professionalLinks.requestedBy,
				createdAt: professionalLinks.createdAt,
			})
			.from(professionalLinks)
			.innerJoin(
				businesses,
				eq(professionalLinks.aggregatorBusinessId, businesses.id),
			)
			.innerJoin(users, eq(professionalLinks.professionalUserId, users.id))
			.where(where)
			.orderBy(desc(professionalLinks.createdAt), desc(professionalLinks.id))
			.limit(pg.pageSize)
			.offset((pg.page - 1) * pg.pageSize);

		const totalRows = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(professionalLinks)
			.where(where);
		const total = totalRows[0]!.count;

		return c.json({
			items: rows.map((l) => ({
				id: l.id,
				business_id: l.businessId,
				business_name: l.businessName,
				professional_user_id: l.professionalUserId,
				professional_name: l.professionalName,
				professional_email: l.professionalEmail,
				status: l.status,
				requested_by: l.requestedBy,
				created_at: l.createdAt.toISOString(),
			})),
			page: pg.page,
			page_size: pg.pageSize,
			total,
		});
	});

	// GET /metrics — KPIs agregados de negócio (SPEC-metrics-dashboard RF-01).
	// Leitura: sem audit log. Guard herdado (requirePlatformAdmin em app.ts).
	routes.get("/metrics", metricsHandler(db));

	// GET /tickets — painel de chamados (SPEC-tickets-mvp RF-03).
	routes.get("/tickets", async (c) => {
		const pg = parsePagination(c);
		if (!pg)
			return c.json({ error: "Parâmetros de paginação inválidos." }, 400);
		const q = c.req.query("q")?.trim() ?? "";
		if (q.length > 120) {
			return c.json({ error: "Busca excede 120 caracteres." }, 400);
		}
		const status = c.req.query("status");
		if (status !== undefined && status.length > 20) {
			return c.json({ error: "status inválido." }, 400);
		}

		const conds = [];
		if (q) {
			conds.push(
				or(
					ilike(supportTickets.subject, `%${q}%`),
					ilike(businesses.name, `%${q}%`),
				)!,
			);
		}
		if (status) conds.push(eq(supportTickets.status, status));
		const where = conds.length ? and(...conds) : undefined;

		const items = await db
			.select({
				id: supportTickets.id,
				protocol: supportTickets.protocolNumber,
				subject: supportTickets.subject,
				status: supportTickets.status,
				businessId: businesses.id,
				businessName: businesses.name,
				createdAt: supportTickets.createdAt,
				updatedAt: supportTickets.updatedAt,
				// última mensagem (thread resumo)
				lastMessage: sql<string | null>`(
					SELECT body FROM support_ticket_messages
					WHERE ticket_id = ${supportTickets.id}
					ORDER BY created_at DESC, id DESC LIMIT 1
				)`,
			})
			.from(supportTickets)
			.innerJoin(businesses, eq(supportTickets.businessId, businesses.id))
			.where(where)
			.orderBy(desc(supportTickets.createdAt), desc(supportTickets.id))
			.limit(pg.pageSize)
			.offset((pg.page - 1) * pg.pageSize);

		const totalRows = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(supportTickets)
			.innerJoin(businesses, eq(supportTickets.businessId, businesses.id))
			.where(where);
		const total = totalRows[0]!.count;

		return c.json({
			items: items.map((t) => ({
				id: t.id,
				protocol: t.protocol,
				subject: t.subject,
				status: t.status,
				business_id: t.businessId,
				business_name: t.businessName,
				last_message: t.lastMessage,
				created_at: t.createdAt.toISOString(),
				updated_at: t.updatedAt.toISOString(),
			})),
			page: pg.page,
			page_size: pg.pageSize,
			total,
		});
	});

	// GET /tickets/:id — thread completa
	routes.get("/tickets/:id", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "ID inválido." }, 400);
		const rows = await db
			.select({
				ticket: supportTickets,
				businessName: businesses.name,
			})
			.from(supportTickets)
			.innerJoin(businesses, eq(supportTickets.businessId, businesses.id))
			.where(eq(supportTickets.id, id))
			.limit(1);
		const row = rows[0];
		if (!row) return c.json({ error: "Chamado não encontrado." }, 404);
		const thread = await db
			.select()
			.from(supportTicketMessages)
			.where(eq(supportTicketMessages.ticketId, id))
			.orderBy(supportTicketMessages.createdAt, supportTicketMessages.id);
		return c.json({
			id: row.ticket.id,
			protocol: row.ticket.protocolNumber,
			subject: row.ticket.subject,
			status: row.ticket.status,
			business_id: row.ticket.businessId,
			business_name: row.businessName,
			created_at: row.ticket.createdAt.toISOString(),
			updated_at: row.ticket.updatedAt.toISOString(),
			thread: thread.map((m) => ({
				id: m.id,
				author_role: m.authorRole,
				body: m.body,
				created_at: m.createdAt.toISOString(),
			})),
		});
	});

	// PATCH /tickets/:id — transição de status + audit
	routes.patch("/tickets/:id", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "ID inválido." }, 400);
		const body = (await c.req.json().catch(() => null)) as {
			status?: unknown;
		};
		const status = typeof body?.status === "string" ? body.status : "";
		if (!TICKET_STATUSES.includes(status as never)) {
			return c.json({ error: "status inválido." }, 400);
		}
		const admin = c.get("platformAdmin");
		const failure = await db.transaction(async (tx) => {
			// Trava o chamado: a situação não muda entre conferir e gravar.
			const ticket = (
				await tx
					.select()
					.from(supportTickets)
					.where(eq(supportTickets.id, id))
					.for("no key update")
			)[0];
			if (!ticket) {
				return { error: "Chamado não encontrado.", code: 404 as const };
			}
			if (!VALID_TRANSITIONS.has(`${ticket.status}→${status}`)) {
				return {
					error: `Transição inválida: ${ticket.status} → ${status}. Cadeia: open → in_progress → resolved → closed (reabrir resolved ou closed → open).`,
					code: 400 as const,
				};
			}
			await tx
				.update(supportTickets)
				.set({ status, updatedAt: new Date() })
				.where(eq(supportTickets.id, id));
			await appendAdminAudit(tx, {
				whoUserId: admin.userId,
				what: "ticket.status",
				targetType: "support_ticket",
				targetId: id,
				metadata: { from: ticket.status, to: status },
				ip: hashIp(clientIp(c)),
			});
			return null;
		});
		if (failure) return c.json({ error: failure.error }, failure.code);
		return c.json({ id, status });
	});

	// POST /tickets/:id/messages — resposta do staff (→ in_progress)
	routes.post("/tickets/:id/messages", async (c) => {
		const id = c.req.param("id");
		if (!UUID_RE.test(id)) return c.json({ error: "ID inválido." }, 400);
		const body = (await c.req.json().catch(() => null)) as { body?: unknown };
		const text = typeof body?.body === "string" ? body.body.trim() : "";
		if (text.length < BODY_MIN || text.length > BODY_MAX) {
			return c.json(
				{ error: "Mensagem deve ter entre 5 e 2000 caracteres." },
				400,
			);
		}

		const admin = c.get("platformAdmin");
		const result = await db.transaction(async (tx) => {
			const ticket = (
				await tx
					.select()
					.from(supportTickets)
					.where(eq(supportTickets.id, id))
					.for("no key update")
			)[0];
			if (!ticket) {
				return { error: "Chamado não encontrado.", code: 404 as const };
			}
			if (ticket.status === "resolved" || ticket.status === "closed") {
				return {
					error: "Chamado encerrado. Reabra antes de responder.",
					code: 400 as const,
				};
			}
			const reopen = ticket.status === "open";
			await tx.insert(supportTicketMessages).values({
				ticketId: id,
				authorRole: "staff",
				authorUserId: null,
				body: text,
			});
			if (reopen) {
				await tx
					.update(supportTickets)
					.set({ status: "in_progress", updatedAt: new Date() })
					.where(eq(supportTickets.id, id));
				await appendAdminAudit(tx, {
					whoUserId: admin.userId,
					what: "ticket.status",
					targetType: "support_ticket",
					targetId: id,
					metadata: { from: "open", to: "in_progress" },
					ip: hashIp(clientIp(c)),
				});
			} else {
				await tx
					.update(supportTickets)
					.set({ updatedAt: new Date() })
					.where(eq(supportTickets.id, id));
			}
			return { status: reopen ? "in_progress" : ticket.status };
		});
		if ("code" in result) return c.json({ error: result.error }, result.code);
		return c.json({ ok: true, status: result.status }, 201);
	});

	return routes;
}

// asc importado para uso futuro em ordenações estáveis de teste.
void asc;
