/**
 * Painel → Planos e preços (0040). Montado em /v1/admin: exige
 * platform_admin. Toda mudança entra na Auditoria na mesma transação.
 *
 * - GET   /billing                 preços, promoções e o que vale agora
 * - PATCH /billing/settings        preços padrão e juros
 * - POST  /billing/promotions      nova promoção
 * - PATCH /billing/promotions/:id  editar / ligar / desligar
 * - GET   /billing/overview        quem vence em 30 dias ou está atrasado
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { type Db, getDb } from "../db/connection.js";
import {
	billingPromotions,
	billingSettings,
	businesses,
} from "../db/schema.js";
import { effectiveStatus } from "../domain/access.js";
import { hashIp } from "../domain/hash-ip.js";
import {
	buildPlans,
	MIN_CENTS,
	overlaps,
	promotionStatus,
} from "../domain/pricing.js";
import { clientIp, type PlatformAdmin } from "../middleware/admin-guard.js";
import { loadPromotions, loadSettings } from "../services/plans.js";
import type { AppEnv } from "../types.js";
import { appendAdminAudit } from "./admin.js";

/** Os preços padrão não têm uuid próprio; a Auditoria exige um alvo. */
const SETTINGS_TARGET = "00000000-0000-4000-8000-000000000001";

const cents = z
	.number({ error: "Informe um valor válido" })
	.int("Informe um valor válido")
	.min(MIN_CENTS, "O valor mínimo é R$ 5,00")
	.max(10_000_000, "Valor alto demais");

const rates = z.record(
	z.string().regex(/^([2-9]|1[0-2])$/, "As parcelas vão de 2 a 12"),
	z
		.number({ error: "Juros inválidos" })
		.int("Juros inválidos")
		.min(0, "Juros inválidos")
		.max(10_000, "Os juros vão até 100%"),
	{ error: "Juros inválidos" },
);

const settingsBody = z
	.object({
		monthly_cents: cents,
		annual_cents: cents,
		installment_rates: rates,
	})
	.partial()
	.strict();

export const text = (max: number, label: string) =>
	z
		.string({ error: `Informe ${label}` })
		.trim()
		.min(1, `Informe ${label}`)
		.max(max, `Use até ${max} letras em ${label}`);
export const when = z.iso.datetime({ offset: true, error: "Data inválida" });

const promotionBody = z
	.object({
		name: text(80, "o nome"),
		message: text(120, "a mensagem"),
		monthly_cents: cents.nullable(),
		annual_cents: cents.nullable(),
		monthly_cycles: z
			.number({ error: "Meses inválidos" })
			.int("Meses inválidos")
			.min(1, "Meses inválidos")
			.max(36, "Use até 36 meses")
			.nullable(),
		starts_at: when,
		ends_at: when.nullable(),
		enabled: z.boolean(),
	})
	.strict();

type PromotionRow = typeof billingPromotions.$inferSelect;
type PromotionInput = z.infer<typeof promotionBody>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function toValues(b: Partial<PromotionInput>) {
	const v: Partial<typeof billingPromotions.$inferInsert> = {};
	if (b.name !== undefined) v.name = b.name;
	if (b.message !== undefined) v.message = b.message;
	if (b.monthly_cents !== undefined) v.monthlyCents = b.monthly_cents;
	if (b.annual_cents !== undefined) v.annualCents = b.annual_cents;
	if (b.monthly_cycles !== undefined) v.monthlyCycles = b.monthly_cycles;
	if (b.starts_at !== undefined) v.startsAt = new Date(b.starts_at);
	if (b.ends_at !== undefined)
		v.endsAt = b.ends_at ? new Date(b.ends_at) : null;
	if (b.enabled !== undefined) v.enabled = b.enabled;
	return v;
}

function promotionJson(p: PromotionRow) {
	return {
		id: p.id,
		name: p.name,
		message: p.message,
		monthly_cents: p.monthlyCents,
		annual_cents: p.annualCents,
		monthly_cycles: p.monthlyCycles,
		starts_at: p.startsAt.toISOString(),
		ends_at: p.endsAt?.toISOString() ?? null,
		enabled: p.enabled,
		status: promotionStatus(p),
	};
}

/** Regra que a promoção não cumpre; null = pode salvar. */
async function promotionProblem(
	tx: Tx,
	p: PromotionRow,
): Promise<{ error: string; status: 400 | 409 } | null> {
	if (p.monthlyCents === null && p.annualCents === null) {
		return { error: "Informe o preço mensal ou o anual", status: 400 };
	}
	if (p.endsAt !== null && p.endsAt <= p.startsAt) {
		return { error: "O fim precisa ser depois do início", status: 400 };
	}
	if (!p.enabled) return null;
	const settings = await loadSettings(tx);
	if (
		(p.monthlyCents ?? 0) > settings.monthlyCents ||
		(p.annualCents ?? 0) > settings.annualCents
	) {
		return {
			error: "O preço da promoção não pode ser maior que o preço padrão",
			status: 400,
		};
	}
	const now = new Date();
	const clash = (await loadPromotions(tx)).find(
		(o) =>
			o.id !== p.id &&
			o.enabled &&
			promotionStatus(o, now) !== "ended" &&
			overlaps(o, p),
	);
	return clash
		? {
				error: `As datas se cruzam com a promoção "${clash.name}". Desligue ou mude as datas de uma delas.`,
				status: 409,
			}
		: null;
}

export async function parseBody<T>(
	c: Context<AppEnv>,
	schema: z.ZodType<T>,
): Promise<{ data: T } | { error: string }> {
	const raw: unknown = await c.req.json().catch(() => null);
	// regra sem texto próprio também responde em português
	const parsed = schema.safeParse(raw, {
		error: () => "Dados inválidos. Confira os campos.",
	});
	if (!parsed.success) {
		return { error: (parsed.error.issues[0] as { message: string }).message };
	}
	if (Object.keys(parsed.data as object).length === 0) {
		return { error: "Nada para alterar" };
	}
	return { data: parsed.data };
}

export function adminBillingRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	/** Uma mudança por vez: dois cliques juntos não criam duas promoções ativas. */
	async function lock(tx: Tx) {
		await tx.select().from(billingSettings).for("update");
	}

	function audit(
		tx: Tx,
		c: Context<AppEnv>,
		what: string,
		targetId: string,
		metadata: Record<string, unknown>,
	) {
		const admin: PlatformAdmin = c.get("platformAdmin");
		return appendAdminAudit(tx, {
			whoUserId: admin.userId,
			what,
			targetType: "billing",
			targetId,
			metadata,
			ip: hashIp(clientIp(c)),
		});
	}

	routes.get("/billing", async (c) => {
		const [settings, promotions] = await Promise.all([
			loadSettings(db),
			loadPromotions(db),
		]);
		return c.json({
			settings: {
				monthly_cents: settings.monthlyCents,
				annual_cents: settings.annualCents,
				installment_rates: settings.installmentRates,
				updated_at: settings.updatedAt.toISOString(),
			},
			promotions: promotions.map(promotionJson),
			// exatamente o que o app e o site recebem agora
			current: buildPlans(settings, promotions),
		});
	});

	routes.patch("/billing/settings", async (c) => {
		const body = await parseBody(c, settingsBody);
		if ("error" in body) return c.json({ error: body.error }, 400);
		const b = body.data;
		const problem = await db.transaction(async (tx) => {
			await lock(tx);
			const before = await loadSettings(tx);
			const next = {
				monthlyCents: b.monthly_cents ?? before.monthlyCents,
				annualCents: b.annual_cents ?? before.annualCents,
				installmentRates: b.installment_rates ?? before.installmentRates,
			};
			const dearer = (await loadPromotions(tx)).find(
				(p) =>
					["active", "scheduled"].includes(promotionStatus(p)) &&
					((p.monthlyCents ?? 0) > next.monthlyCents ||
						(p.annualCents ?? 0) > next.annualCents),
			);
			if (dearer) {
				return `O preço padrão ficaria menor que o da promoção "${dearer.name}"`;
			}
			await tx
				.update(billingSettings)
				.set({ ...next, updatedAt: new Date() })
				.where(eq(billingSettings.id, 1));
			await audit(tx, c, "billing.settings_changed", SETTINGS_TARGET, {
				previous: {
					monthly_cents: before.monthlyCents,
					annual_cents: before.annualCents,
					installment_rates: before.installmentRates,
				},
				new: b,
			});
			return null;
		});
		return problem ? c.json({ error: problem }, 409) : c.json({ ok: true });
	});

	routes.post("/billing/promotions", async (c) => {
		const body = await parseBody(c, promotionBody);
		if ("error" in body) return c.json({ error: body.error }, 400);
		const result = await db.transaction(async (tx) => {
			await lock(tx);
			const row = {
				id: crypto.randomUUID(),
				createdAt: new Date(),
				updatedAt: new Date(),
				...toValues(body.data),
			} as PromotionRow;
			const problem = await promotionProblem(tx, row);
			if (problem) return problem;
			await tx.insert(billingPromotions).values(row);
			await audit(tx, c, "billing.promotion_created", row.id, {
				new: body.data,
			});
			return row;
		});
		if ("error" in result) {
			return c.json({ error: result.error }, result.status);
		}
		return c.json(promotionJson(result), 201);
	});

	routes.patch("/billing/promotions/:id", async (c) => {
		const id = c.req.param("id");
		if (!z.uuid().safeParse(id).success) {
			return c.json({ error: "id inválido." }, 400);
		}
		const body = await parseBody(c, promotionBody.partial());
		if ("error" in body) return c.json({ error: body.error }, 400);
		const result = await db.transaction(async (tx) => {
			await lock(tx);
			const before = (
				await tx
					.select()
					.from(billingPromotions)
					.where(eq(billingPromotions.id, id))
			)[0];
			if (!before) {
				return { error: "Promoção não encontrada", status: 404 as const };
			}
			const row: PromotionRow = {
				...before,
				...toValues(body.data),
				updatedAt: new Date(),
			};
			const problem = await promotionProblem(tx, row);
			if (problem) return problem;
			await tx
				.update(billingPromotions)
				.set(row)
				.where(eq(billingPromotions.id, id));
			const { status: _status, ...previous } = promotionJson(before);
			await audit(tx, c, "billing.promotion_changed", id, {
				previous,
				new: body.data,
			});
			return row;
		});
		if ("error" in result) {
			return c.json({ error: result.error }, result.status);
		}
		return c.json(promotionJson(result));
	});

	routes.get("/billing/overview", async (c) => {
		const rows = await db
			.select({
				biz: businesses,
				email: sql<
					string | null
				>`(SELECT u.email FROM users u WHERE u.business_id = "businesses"."id" ORDER BY u.created_at LIMIT 1)`,
			})
			.from(businesses)
			.where(
				and(
					eq(businesses.isPlatformInternal, false),
					sql`(${businesses.subscriptionStatus} = 'past_due' OR (
						${businesses.subscriptionStatus} IN ('active', 'canceled')
						AND ${businesses.paidUntil} < now() + interval '30 days'))`,
				),
			)
			.orderBy(asc(businesses.paidUntil))
			.limit(200);
		return c.json({
			items: rows.map(({ biz, email }) => ({
				id: biz.id,
				name: biz.name,
				owner_email: email,
				plan: biz.plan,
				status: effectiveStatus(biz),
				canceled: biz.subscriptionStatus === "canceled",
				paid_until: biz.paidUntil?.toISOString() ?? null,
				price_cents: biz.planPriceCents,
			})),
		});
	});

	return routes;
}
