/**
 * Rotas de chamados — SPEC-tickets-mvp RF-02 (assinante) + RF-04 (thread).
 *
 * - POST   /tickets        assinante abre (subject 3–140, body 5–2000,
 *                          rate limit 5/dia por business → 429)
 * - GET    /tickets        lista do próprio business
 * - GET    /tickets/:id    thread completa (404 cross-business)
 * - POST   /tickets/:id/messages  assinante responde (resolved → open;
 *                          closed rejeita; in_progress permanece)
 *
 * Regras: ticket nasce com a 1ª mensagem seed na mesma transação;
 * audit_log em criação (ticket.create).
 */

import { and, count, desc, eq, gte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { type Db, getDb } from "../db/connection.js";
import {
	businesses,
	supportTicketMessages,
	supportTickets,
	users,
} from "../db/schema.js";
import { hashIp } from "../domain/hash-ip.js";
import { clientIp } from "../middleware/admin-guard.js";
import type { AppEnv } from "../types.js";
import { appendAdminAudit } from "./admin.js";

const SUBJECT_MIN = 3;
const SUBJECT_MAX = 140;
const BODY_MIN = 5;
const BODY_MAX = 2000;
const RATE_LIMIT_PER_DAY = 5;
// SPEC v1.1.0: resolved reabre via resposta do assinante (audit F2); closed NÃO
// (400); in_progress PERMANECE (F8: staff segue no comando até resolver).
const REOPENABLE_STATUSES = new Set(["resolved"]);

function bodyOf(c: { req: { json: () => Promise<unknown> } }): Promise<{
	subject?: unknown;
	body?: unknown;
}> {
	return c.req.json().catch(() => null) as Promise<{
		subject?: unknown;
		body?: unknown;
	}>;
}

async function resolveMe(
	db: Db,
	c: { get: (k: "authUser") => { uid: string } },
) {
	const me = (
		await db
			.select()
			.from(users)
			.where(eq(users.firebaseUid, c.get("authUser").uid))
			.limit(1)
	)[0];
	/* v8 ignore next -- inatingível: paywall/sync garante espelho no PG */
	if (!me) return null;
	return { userId: me.id, businessId: me.businessId };
}

/** Protocolo AAAAMMDD-NNNNN (SPEC v1.1.0): data + sequencial do dia. */
async function nextProtocolNumber(
	tx: Db | Parameters<Parameters<Db["transaction"]>[0]>[0],
): Promise<string> {
	const day = new Date();
	const ymd = `${day.getUTCFullYear()}${String(day.getUTCMonth() + 1).padStart(2, "0")}${String(day.getUTCDate()).padStart(2, "0")}`;
	const rows = await tx
		.select({ max: sql<string | null>`max(protocol_number)` })
		.from(supportTickets)
		.where(sql`protocol_number LIKE ${`${ymd}-%`}`);
	const current = rows[0]?.max ?? null;
	let seq = 1;
	if (current) {
		/* v8 ignore next -- defensivo: protocolo sempre "AAAAMMDD-NNNNN" */
		seq = Number(current.split("-")[1] ?? "0") + 1;
	}
	return `${ymd}-${String(seq).padStart(5, "0")}`;
}

type TicketTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Retry de protocolo sem abortar a transação em conflito de unicidade. */
export async function insertTicketWithProtocol(
	tx: TicketTransaction,
	values: Pick<
		typeof supportTickets.$inferInsert,
		"businessId" | "subject" | "createdByUserId"
	>,
) {
	for (let attempt = 0; attempt < 2; attempt++) {
		const protocolNumber = await nextProtocolNumber(tx);
		const [row] = await tx
			.insert(supportTickets)
			.values({ ...values, protocolNumber })
			.onConflictDoNothing({ target: supportTickets.protocolNumber })
			.returning();
		if (row) return row;
	}
	throw new Error("falha ao criar chamado: conflito de protocolo");
}

export function ticketRoutes(databaseUrl: string): Hono<AppEnv> {
	const db = getDb(databaseUrl);
	const routes = new Hono<AppEnv>();

	// POST /tickets — cria ticket + 1ª mensagem na mesma transação
	routes.post("/tickets", async (c) => {
		const me = await resolveMe(db, c);
		/* v8 ignore next -- inatingível: middleware de tenant/auth responde 404 antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		const body = await bodyOf(c);
		const subject =
			typeof body?.subject === "string" ? body.subject.trim() : "";
		const text = typeof body?.body === "string" ? body.body.trim() : "";
		if (subject.length < SUBJECT_MIN || subject.length > SUBJECT_MAX) {
			return c.json(
				{ error: "Assunto deve ter entre 3 e 140 caracteres." },
				400,
			);
		}
		if (text.length < BODY_MIN || text.length > BODY_MAX) {
			return c.json(
				{ error: "Mensagem deve ter entre 5 e 2000 caracteres." },
				400,
			);
		}

		const ticket = await db.transaction(async (tx) => {
			// Um por vez por negócio: pedidos simultâneos não furam o limite.
			await tx
				.select({ id: businesses.id })
				.from(businesses)
				.where(eq(businesses.id, me.businessId))
				.for("no key update");
			const startOfDay = new Date();
			startOfDay.setUTCHours(0, 0, 0, 0);
			const todayCount = (
				await tx
					.select({ n: count() })
					.from(supportTickets)
					.where(
						and(
							eq(supportTickets.businessId, me.businessId),
							gte(supportTickets.createdAt, startOfDay),
						),
					)
			)[0]!.n;
			if (todayCount >= RATE_LIMIT_PER_DAY) return null;
			const row = await insertTicketWithProtocol(tx, {
				businessId: me.businessId,
				subject,
				createdByUserId: me.userId,
			});
			await tx.insert(supportTicketMessages).values({
				ticketId: row.id,
				authorRole: "subscriber",
				authorUserId: me.userId,
				body: text,
			});
			await appendAdminAudit(tx, {
				whoUserId: me.userId,
				what: "ticket.create",
				targetType: "support_ticket",
				targetId: row.id,
				metadata: { subject },
				ip: hashIp(clientIp(c)), // RF-S2: hash one-way; F5: XFF parse segue em clientIp
			});
			return row;
		});
		if (!ticket) {
			return c.json(
				{ error: "Limite de chamados por dia atingido. Tente amanhã." },
				429,
			);
		}

		const thread = await db
			.select()
			.from(supportTicketMessages)
			.where(eq(supportTicketMessages.ticketId, ticket.id))
			.orderBy(supportTicketMessages.createdAt, supportTicketMessages.id);

		return c.json(
			{
				id: ticket.id,
				protocol: ticket.protocolNumber,
				subject: ticket.subject,
				status: ticket.status,
				created_at: ticket.createdAt.toISOString(),
				updated_at: ticket.updatedAt.toISOString(),
				thread: thread.map((m) => ({
					id: m.id,
					author_role: m.authorRole,
					body: m.body,
					created_at: m.createdAt.toISOString(),
				})),
			},
			201,
		);
	});

	// GET /tickets — só do próprio business
	routes.get("/tickets", async (c) => {
		const me = await resolveMe(db, c);
		/* v8 ignore next -- inatingível: middleware de tenant/auth responde 404 antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		const rows = await db
			.select()
			.from(supportTickets)
			.where(eq(supportTickets.businessId, me.businessId))
			.orderBy(desc(supportTickets.createdAt), desc(supportTickets.id))
			.limit(50);
		return c.json({ items: rows.map(serialize) });
	});

	// GET /tickets/:id — thread completa (404 cross-business)
	routes.get("/tickets/:id", async (c) => {
		const me = await resolveMe(db, c);
		/* v8 ignore next -- inatingível: middleware de tenant/auth responde 404 antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		const id = c.req.param("id");
		const rows = await db
			.select()
			.from(supportTickets)
			.where(
				and(
					eq(supportTickets.id, id),
					eq(supportTickets.businessId, me.businessId),
				),
			)
			.limit(1);
		const ticket = rows[0];
		if (!ticket) return c.json({ error: "Chamado não encontrado." }, 404);
		const thread = await db
			.select()
			.from(supportTicketMessages)
			.where(eq(supportTicketMessages.ticketId, ticket.id))
			.orderBy(supportTicketMessages.createdAt, supportTicketMessages.id);
		return c.json({
			...serialize(ticket),
			thread: thread.map((m) => ({
				id: m.id,
				author_role: m.authorRole,
				body: m.body,
				created_at: m.createdAt.toISOString(),
			})),
		});
	});

	// POST /tickets/:id/messages — assinante responde (reabre se fechado)
	routes.post("/tickets/:id/messages", async (c) => {
		const me = await resolveMe(db, c);
		/* v8 ignore next -- inatingível: middleware de tenant/auth responde 404 antes */
		if (!me) return c.json({ error: "Usuário não encontrado" }, 404);
		const id = c.req.param("id");
		const body = await bodyOf(c);
		const text = typeof body?.body === "string" ? body.body.trim() : "";
		if (text.length < BODY_MIN || text.length > BODY_MAX) {
			return c.json(
				{ error: "Mensagem deve ter entre 5 e 2000 caracteres." },
				400,
			);
		}
		const result = await db.transaction(async (tx) => {
			// Trava o chamado: a situação não muda entre conferir e gravar.
			const ticket = (
				await tx
					.select()
					.from(supportTickets)
					.where(
						and(
							eq(supportTickets.id, id),
							eq(supportTickets.businessId, me.businessId),
						),
					)
					.for("no key update")
			)[0];
			if (!ticket) {
				return { error: "Chamado não encontrado.", code: 404 as const };
			}
			// SPEC: closed não aceita resposta de assinante (400 com mensagem clara);
			// resolved reabre via resposta (REOPENABLE_STATUSES).
			if (ticket.status === "closed") {
				return {
					error: "Chamado encerrado. Abra um novo chamado.",
					code: 400 as const,
				};
			}
			const reopen = REOPENABLE_STATUSES.has(ticket.status);
			await tx.insert(supportTicketMessages).values({
				ticketId: ticket.id,
				authorRole: "subscriber",
				authorUserId: me.userId,
				body: text,
			});
			if (reopen) {
				await tx
					.update(supportTickets)
					.set({ status: "open", updatedAt: new Date() })
					.where(eq(supportTickets.id, ticket.id));
				// F2: reabertura via resposta também audita (regra 4 do SPEC)
				await appendAdminAudit(tx, {
					whoUserId: me.userId,
					what: "ticket.status",
					targetType: "support_ticket",
					targetId: ticket.id,
					metadata: {
						from: ticket.status,
						to: "open",
						via: "subscriber_reply",
					},
					ip: hashIp(clientIp(c)),
				});
			} else {
				await tx
					.update(supportTickets)
					.set({ updatedAt: new Date() })
					.where(eq(supportTickets.id, ticket.id));
			}
			return { status: reopen ? "open" : ticket.status };
		});
		if ("code" in result) return c.json({ error: result.error }, result.code);
		return c.json({ ok: true, status: result.status }, 201);
	});

	return routes;
}

function serialize(t: {
	id: string;
	protocolNumber: string;
	subject: string;
	status: string;
	createdAt: Date;
	updatedAt: Date;
	createdByUserId: string;
	businessId: string;
}) {
	return {
		id: t.id,
		protocol: t.protocolNumber,
		subject: t.subject,
		status: t.status,
		business_id: t.businessId,
		created_at: t.createdAt.toISOString(),
		updated_at: t.updatedAt.toISOString(),
	};
}

export { BODY_MAX, BODY_MIN, SUBJECT_MAX, SUBJECT_MIN };
