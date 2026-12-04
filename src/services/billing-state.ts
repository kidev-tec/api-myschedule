/**
 * Aplica no negócio o que aconteceu com uma cobrança da assinatura.
 *
 * Usado pelo webhook (aviso na hora) e pela conferência diária (aviso que se
 * perdeu). Tudo é repetível: a mesma cobrança contada duas vezes não soma.
 */

import { and, count, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/connection.js";
import { billingPayments, businesses } from "../db/schema.js";
import { addMonths, brDate, endOfBrDay, type Plan } from "../domain/pricing.js";
import { ANNUAL_REFERENCE, type AsaasPayment } from "./asaas.js";
import { markPaid } from "./promo-links.js";

export type BillingOutcome = "paid" | "overdue" | "refunded";
export type BillingResult =
	| { kind: "ignored" }
	| { kind: "done"; status: string; businessId: string };

type Biz = typeof businesses.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Situação de cobrança contestada no cartão (nome do Asaas). */
export const DISPUTED = "CHARGEBACK_REQUESTED";

const IGNORED: BillingResult = { kind: "ignored" };

/** Quem nunca pagou não perde a degustação por cobrança vencida/cancelada. */
function neverPaid(biz: Biz) {
	return (
		biz.subscriptionStatus === "pilot" ||
		biz.subscriptionStatus === "incomplete"
	);
}

function later(a: Date | null, b: Date): Date {
	return a !== null && a > b ? a : b;
}

async function lockByCustomer(tx: Tx, customerId: string) {
	return (
		await tx
			.select()
			.from(businesses)
			.where(eq(businesses.asaasCustomerId, customerId))
			.limit(1)
			.for("update")
	)[0];
}

/** Até quando a cobrança paga vale. */
function paidUntilFor(biz: Biz, plan: Plan, dueDate: string): Date {
	if (plan === "monthly") {
		return later(biz.paidUntil, endOfBrDay(addMonths(dueDate, 1)));
	}
	// anual: soma ao que ainda resta (degustação ou período já pago)
	const now = new Date();
	const base = later(biz.trialEndsAt, later(biz.paidUntil, now));
	return endOfBrDay(addMonths(brDate(base), 12));
}

async function wasRefunded(tx: Tx, businessId: string, ref: string) {
	const rows = await tx
		.select({ id: billingPayments.asaasPaymentId })
		.from(billingPayments)
		.where(
			and(
				eq(billingPayments.businessId, businessId),
				eq(billingPayments.ref, ref),
				eq(billingPayments.status, "refunded"),
			),
		)
		.limit(1);
	return rows.length > 0;
}

async function onPaid(
	tx: Tx,
	biz: Biz,
	plan: Plan,
	ref: string,
	dueDate: string,
): Promise<number> {
	// parcelado avisa uma vez por parcela: o ano só é somado na primeira
	const [seen] = await tx
		.select({ n: count() })
		.from(billingPayments)
		.where(
			and(
				eq(billingPayments.businessId, biz.id),
				eq(billingPayments.ref, ref),
				eq(billingPayments.status, "paid"),
			),
		);
	const alreadyCounted = plan === "annual" && (seen as { n: number }).n > 0;
	const paidUntil = alreadyCounted
		? biz.paidUntil
		: paidUntilFor(biz, plan, dueDate);
	// só a cobrança que veio do link conta como uso dele
	if (
		biz.promoLinkId &&
		(ref === biz.annualRef || ref === biz.asaasSubscriptionId)
	) {
		await markPaid(tx, biz.promoLinkId, biz.id);
	}
	// conta cancelada/em aberto de outra cobrança: pagar sempre regulariza
	await tx
		.update(businesses)
		.set({
			subscriptionStatus: "active",
			// 0044: carimba a transição de status (churn — SPEC-metrics ADR-M4)
			...(biz.subscriptionStatus !== "active"
				? { subscriptionStatusChangedAt: new Date() }
				: {}),
			plan,
			paidUntil,
		})
		.where(eq(businesses.id, biz.id));
	// quanto tempo este pagamento somou (para desfazer se for devolvido)
	const from = later(biz.paidUntil, new Date());
	return Math.max(
		0,
		Math.round(((paidUntil as Date).getTime() - from.getTime()) / 1000),
	);
}

/** O que continua pago (ou em teste) depois de devolver a compra atual. */
async function remainingAfterRefund(
	tx: Tx,
	biz: Biz,
	plan: Plan,
	ref: string,
	paymentId: string | undefined,
	dueDate: string | null | undefined,
): Promise<Date | null> {
	const paid = await tx
		.select()
		.from(billingPayments)
		.where(
			and(
				eq(billingPayments.businessId, biz.id),
				eq(billingPayments.status, "paid"),
			),
		);
	const others = paid.filter((p) =>
		plan === "annual" ? p.ref !== ref : p.asaasPaymentId !== paymentId,
	);
	const mine = paid.filter((p) => !others.includes(p));
	// tempo exato só se TODOS os pagamentos desta compra o guardaram (uma
	// parcela de antes da 0043 deixa o total desconhecido)
	const exact = mine.length > 0 && mine.every((p) => p.addedSecs !== null);
	let remaining = biz.trialEndsAt;
	// mensalidade que continua paga vale até um mês depois do vencimento dela
	for (const p of others) {
		if (p.plan === "monthly" && p.dueDate) {
			remaining = later(remaining, endOfBrDay(addMonths(p.dueDate, 1)));
		}
	}
	// compra anual que continua paga: desfaz só o tempo que esta somou
	if (biz.paidUntil && others.some((p) => p.plan === "annual")) {
		let until: Date;
		if (exact) {
			const secs = mine.reduce((n, p) => n + (p.addedSecs as number), 0);
			until = new Date(biz.paidUntil.getTime() - secs * 1000);
		} else {
			// pagamento antigo, sem o tempo guardado: estima pelo vencimento.
			// Mensalidade que vencia dentro do anual não tinha somado dias.
			const added =
				plan === "annual" ||
				!dueDate ||
				endOfBrDay(addMonths(dueDate, 1)) >= biz.paidUntil;
			const months = plan === "annual" ? -12 : -1;
			until = added
				? endOfBrDay(addMonths(brDate(biz.paidUntil), months))
				: biz.paidUntil;
		}
		remaining = later(remaining, until);
	}
	return remaining !== null && remaining > new Date() ? remaining : null;
}

/** Pagamento, vencimento ou devolução de uma cobrança. */
export function applyPayment(
	db: Db,
	customerId: string,
	outcome: BillingOutcome,
	payment: Partial<AsaasPayment>,
): Promise<BillingResult> {
	return db.transaction(async (tx) => {
		const biz = await lockByCustomer(tx, customerId);
		if (!biz) return IGNORED;

		const plan: Plan =
			payment.installment || payment.externalReference === ANNUAL_REFERENCE
				? "annual"
				: "monthly";
		const ref = payment.installment ?? payment.subscription ?? payment.id ?? "";
		const before = payment.id
			? (
					await tx
						.select()
						.from(billingPayments)
						.where(eq(billingPayments.asaasPaymentId, payment.id))
						.limit(1)
				)[0]
			: undefined;

		// avisos fora de ordem: "venceu" depois de "pagou", "pagou" depois de
		// "devolveu" e repetições não mudam nada
		const rank = { overdue: 0, paid: 1, refunded: 2 };
		if (before && rank[outcome] <= rank[before.status]) {
			return {
				kind: "done",
				status: biz.subscriptionStatus,
				businessId: biz.id,
			};
		}

		let status = biz.subscriptionStatus;
		let addedSecs: number | undefined;
		if (outcome === "paid") {
			// parcela confirmada depois que a compra foi devolvida/contestada: o
			// aviso chega com outro id, mas é a mesma compra — não libera de novo
			if (plan === "annual" && (await wasRefunded(tx, biz.id, ref))) {
				return IGNORED;
			}
			addedSecs = await onPaid(tx, biz, plan, ref, payment.dueDate ?? brDate());
			status = "active";
		} else if (outcome === "overdue") {
			const other =
				payment.subscription &&
				payment.subscription !== biz.asaasSubscriptionId;
			// anual que venceu sem pagar e cobrança de assinatura antiga não
			// mexem em quem está em dia
			if (neverPaid(biz) || plan === "annual" || other) return IGNORED;
			if (status === "active") status = "past_due";
			await tx
				.update(businesses)
				.set({
					subscriptionStatus: status,
					// 0044: carimba a transição (SPEC-metrics ADR-M4)
					subscriptionStatusChangedAt: new Date(),
				})
				.where(eq(businesses.id, biz.id));
		} else {
			if (neverPaid(biz)) return IGNORED;
			// devolver uma cobrança antiga não tira quem já pagou outra depois
			const [latest] = await tx
				.select()
				.from(billingPayments)
				.where(
					and(
						eq(billingPayments.businessId, biz.id),
						eq(billingPayments.status, "paid"),
					),
				)
				.orderBy(desc(billingPayments.dueDate), desc(billingPayments.createdAt))
				.limit(1);
			const current =
				latest === undefined ||
				(plan === "annual"
					? latest.ref === ref
					: latest.asaasPaymentId === payment.id);
			if (current) {
				status = "canceled";
				await tx
					.update(businesses)
					.set({
						subscriptionStatus: status,
						// 0044: carimba a transição (SPEC-metrics ADR-M4)
						...(biz.subscriptionStatus !== status
							? { subscriptionStatusChangedAt: new Date() }
							: {}),
						// contestação bloqueia na hora; devolução só tira o que foi devolvido
						paidUntil:
							payment.status === DISPUTED
								? null
								: // anual parcelado: o ano só é tirado na primeira devolução
									plan === "annual" && (await wasRefunded(tx, biz.id, ref))
									? biz.paidUntil
									: await remainingAfterRefund(
											tx,
											biz,
											plan,
											ref,
											payment.id,
											payment.dueDate ?? before?.dueDate,
										),
					})
					.where(eq(businesses.id, biz.id));
			}
		}

		if (payment.id) {
			const row = {
				status: outcome,
				valueCents:
					payment.value === undefined ? null : Math.round(payment.value * 100),
				dueDate: payment.dueDate ?? null,
				...(addedSecs === undefined ? {} : { addedSecs }),
			};
			await tx
				.insert(billingPayments)
				.values({
					asaasPaymentId: payment.id,
					businessId: biz.id,
					plan,
					ref,
					...row,
				})
				.onConflictDoUpdate({
					target: billingPayments.asaasPaymentId,
					set: { ...row, updatedAt: sql`now()` },
				});
		}
		return { kind: "done", status, businessId: biz.id };
	});
}

/** A assinatura mensal foi encerrada no Asaas: usa até o fim do que pagou. */
export function applySubscriptionEnded(
	db: Db,
	customerId: string,
	subscriptionId: string | undefined,
): Promise<BillingResult> {
	return db.transaction(async (tx) => {
		const biz = await lockByCustomer(tx, customerId);
		if (!biz || neverPaid(biz)) return IGNORED;
		// encerrou outra (antiga, trocada pelo anual): não mexe na atual
		if (subscriptionId && subscriptionId !== biz.asaasSubscriptionId) {
			return IGNORED;
		}
		await tx
			.update(businesses)
			.set({
				subscriptionStatus: "canceled",
				asaasSubscriptionId: null,
				// 0044: carimba a transição (SPEC-metrics ADR-M4)
				subscriptionStatusChangedAt: new Date(),
			})
			.where(eq(businesses.id, biz.id));
		return { kind: "done", status: "canceled", businessId: biz.id };
	});
}

/** Quantas mensalidades desta assinatura já foram pagas. */
export async function paidMonths(db: Db, biz: Biz): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(billingPayments)
		.where(
			and(
				eq(billingPayments.businessId, biz.id),
				eq(billingPayments.ref, biz.asaasSubscriptionId as string),
				eq(billingPayments.status, "paid"),
			),
		);
	return (row as { n: number }).n;
}
