/**
 * Painel → Links de promoção (0041). Montado em /v1/admin: exige
 * platform_admin. Toda mudança entra na Auditoria na mesma transação.
 *
 * - GET   /billing/links       links com situação e resultado
 * - POST  /billing/links       novo link (o código é gerado aqui)
 * - PATCH /billing/links/:id   editar / ligar / desligar
 */

import { desc, eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { type Db, getDb } from "../db/connection.js";
import { promoLinks, promoLinkUses } from "../db/schema.js";
import { hashIp } from "../domain/hash-ip.js";
import { MIN_CENTS } from "../domain/pricing.js";
import { newPromoCode, promoLinkStatus } from "../domain/promo-link.js";
import { clientIp, type PlatformAdmin } from "../middleware/admin-guard.js";
import { loadSettings } from "../services/plans.js";
import { paidCount } from "../services/promo-links.js";
import type { AppEnv } from "../types.js";
import { appendAdminAudit } from "./admin.js";
import { parseBody, text, when } from "./admin-billing.js";

const linkBody = z
	.object({
		name: text(80, "o nome"),
		message: text(120, "a mensagem"),
		plan: z.enum(["monthly", "annual"], { error: "Escolha o plano" }),
		price_cents: z
			.number({ error: "Informe um preço válido" })
			.int("Informe um preço válido")
			.min(MIN_CENTS, "O valor mínimo é R$ 5,00")
			.max(10_000_000, "Valor alto demais"),
		monthly_cycles: z
			.number({ error: "Meses inválidos" })
			.int("Meses inválidos")
			.min(1, "Meses inválidos")
			.max(36, "Use até 36 meses")
			.nullable(),
		allow_installments: z.boolean(),
		max_installments: z
			.number({ error: "Parcelas inválidas" })
			.int("Parcelas inválidas")
			.min(2, "As parcelas vão de 2 a 12")
			.max(12, "As parcelas vão de 2 a 12")
			.nullable(),
		// sem .default(): no PATCH ele apagaria o que já está salvo
		interest_free: z.boolean(),
		emails: z
			.array(z.email({ error: "Há um e-mail inválido na lista" }), {
				error: "Lista de e-mails inválida",
			})
			.max(200, "Use até 200 e-mails")
			.transform((list) => [...new Set(list.map((e) => e.toLowerCase()))]),
		max_paid: z
			.number({ error: "Limite inválido" })
			.int("Limite inválido")
			.min(1, "O limite mínimo é 1")
			.max(100_000, "Limite alto demais")
			.nullable(),
		starts_at: when,
		ends_at: when.nullable(),
		enabled: z.boolean(),
	})
	.strict();

type LinkRow = typeof promoLinks.$inferSelect;
type LinkInput = z.infer<typeof linkBody>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Counts = { opened: number; checkout: number; paid: number };

/** Junta o que veio no pedido com o que já estava salvo. */
function merge(row: LinkRow, b: Partial<LinkInput>): LinkRow {
	const before = linkFields(row);
	const n = { ...before, ...b };
	const allowInstallments = n.plan === "annual" && n.allow_installments;
	return {
		...row,
		name: n.name,
		message: n.message,
		plan: n.plan,
		priceCents: n.price_cents,
		// cada opção só existe no plano dela
		monthlyCycles: n.plan === "monthly" ? n.monthly_cycles : null,
		allowInstallments,
		maxInstallments: allowInstallments ? n.max_installments : null,
		interestFree: allowInstallments && n.interest_free,
		emails: n.emails,
		maxPaid: n.max_paid,
		startsAt: new Date(n.starts_at),
		endsAt: n.ends_at ? new Date(n.ends_at) : null,
		enabled: n.enabled,
		updatedAt: new Date(),
	};
}

function linkFields(l: LinkRow): LinkInput {
	return {
		name: l.name,
		message: l.message,
		plan: l.plan,
		price_cents: l.priceCents,
		monthly_cycles: l.monthlyCycles,
		allow_installments: l.allowInstallments,
		max_installments: l.maxInstallments,
		interest_free: l.interestFree,
		emails: l.emails,
		max_paid: l.maxPaid,
		starts_at: l.startsAt.toISOString(),
		ends_at: l.endsAt?.toISOString() ?? null,
		enabled: l.enabled,
	};
}

function linkJson(l: LinkRow, counts: Counts) {
	return {
		id: l.id,
		code: l.code,
		...linkFields(l),
		status: promoLinkStatus(l, counts.paid),
		...counts,
	};
}

/** Auditoria sem os e-mails: só quantos são. */
function auditable(fields: Partial<LinkInput>) {
	const { emails, ...rest } = fields;
	return emails === undefined ? rest : { ...rest, emails: emails.length };
}

async function linkProblem(tx: Tx, l: LinkRow): Promise<string | null> {
	if (l.endsAt !== null && l.endsAt <= l.startsAt) {
		return "O fim precisa ser depois do início";
	}
	// desligar sempre pode, mesmo que o preço padrão tenha baixado depois
	if (!l.enabled) return null;
	const settings = await loadSettings(tx);
	const regular =
		l.plan === "annual" ? settings.annualCents : settings.monthlyCents;
	return l.priceCents > regular
		? "O preço do link não pode ser maior que o preço padrão"
		: null;
}

export function adminPromoLinkRoutes(databaseUrl: string) {
	const db: Db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	async function counts(linkId: string): Promise<Counts> {
		const [row] = await db
			.select({
				opened: sql<number>`count(*)::int`,
				checkout: sql<number>`count(${promoLinkUses.checkoutAt})::int`,
				paid: sql<number>`count(${promoLinkUses.paidAt})::int`,
			})
			.from(promoLinkUses)
			.where(eq(promoLinkUses.linkId, linkId));
		return row as Counts;
	}

	function audit(
		tx: Tx,
		c: Context<AppEnv>,
		what: string,
		id: string,
		metadata: Record<string, unknown>,
	) {
		const admin: PlatformAdmin = c.get("platformAdmin");
		return appendAdminAudit(tx, {
			whoUserId: admin.userId,
			what,
			targetType: "promo_link",
			targetId: id,
			metadata,
			ip: hashIp(clientIp(c)),
		});
	}

	routes.get("/billing/links", async (c) => {
		const rows = await db
			.select()
			.from(promoLinks)
			.orderBy(desc(promoLinks.createdAt), desc(promoLinks.id))
			.limit(200);
		return c.json({
			items: await Promise.all(
				rows.map(async (l) => linkJson(l, await counts(l.id))),
			),
		});
	});

	routes.post("/billing/links", async (c) => {
		const body = await parseBody(c, linkBody);
		if ("error" in body) return c.json({ error: body.error }, 400);
		const result = await db.transaction(async (tx) => {
			const row = merge(
				{
					id: crypto.randomUUID(),
					code: newPromoCode(),
					createdAt: new Date(),
					startsAt: new Date(),
					endsAt: null,
				} as LinkRow,
				body.data,
			);
			const problem = await linkProblem(tx, row);
			if (problem) return problem;
			await tx.insert(promoLinks).values(row);
			await audit(tx, c, "billing.link_created", row.id, {
				new: { code: row.code, ...auditable(linkFields(row)) },
			});
			return row;
		});
		if (typeof result === "string") return c.json({ error: result }, 400);
		return c.json(linkJson(result, { opened: 0, checkout: 0, paid: 0 }), 201);
	});

	routes.patch("/billing/links/:id", async (c) => {
		const id = c.req.param("id");
		if (!z.uuid().safeParse(id).success) {
			return c.json({ error: "id inválido." }, 400);
		}
		const body = await parseBody(c, linkBody.partial());
		if ("error" in body) return c.json({ error: body.error }, 400);
		const result = await db.transaction(async (tx) => {
			const before = (
				await tx
					.select()
					.from(promoLinks)
					.where(eq(promoLinks.id, id))
					.for("update")
			)[0];
			if (!before) {
				return { error: "Link não encontrado", status: 404 as const };
			}
			const row = merge(before, body.data);
			const problem = await linkProblem(tx, row);
			if (problem) return { error: problem, status: 400 as const };
			if (
				row.maxPaid !== null &&
				row.maxPaid !== before.maxPaid &&
				row.maxPaid < (await paidCount(tx, id))
			) {
				return {
					error: "O limite não pode ser menor que as assinaturas já pagas",
					status: 400 as const,
				};
			}
			await tx.update(promoLinks).set(row).where(eq(promoLinks.id, id));
			await audit(tx, c, "billing.link_changed", id, {
				code: row.code,
				previous: auditable(linkFields(before)),
				new: auditable(body.data),
			});
			return row;
		});
		if ("error" in result) {
			return c.json({ error: result.error }, result.status);
		}
		return c.json(linkJson(result, await counts(id)));
	});

	return routes;
}
