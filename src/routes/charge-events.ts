/**
 * Aplica um evento de pagamento do Asaas a uma cobrança por link (F5).
 * Usado pelo webhook das subcontas E pela sincronização ao listar as
 * cobranças (quando o webhook não chega — ex.: API sem endereço público).
 * Idempotente: um pagamento vira no máximo 1 lançamento
 * (transactions.asaas_payment_id único).
 */

import { eq } from "drizzle-orm";
import type { Db } from "../db/connection.js";
import { appointments, charges, transactions } from "../db/schema.js";
import type { AsaasPayment } from "../services/asaas-subaccounts.js";
import { openCashSessionId } from "./finance-shared.js";

type Charge = typeof charges.$inferSelect;

/** billingType do Asaas → forma de pagamento do livro-caixa. */
export function methodOf(billingType: string | undefined): string {
	if (billingType === "PIX") return "pix";
	if (billingType === "CREDIT_CARD") return "credit";
	if (billingType === "DEBIT_CARD") return "debit";
	return "other"; // boleto e demais
}

/** Resultado: nova situação da cobrança, "duplicate" ou null (ignorado). */
export async function applyPaymentEvent(
	db: Db,
	ch: Charge,
	event: string,
	payment: Partial<AsaasPayment> | undefined,
): Promise<string | null> {
	if (event === "PAYMENT_CONFIRMED" || event === "PAYMENT_RECEIVED") {
		if (ch.status === "paid") return "duplicate";
		await db.transaction(async (tx) => {
			const [a] = await tx
				.select({
					startsAt: appointments.startsAt,
					status: appointments.status,
					clientId: appointments.clientId,
				})
				.from(appointments)
				.where(eq(appointments.id, ch.appointmentId))
				.for("update");
			/* v8 ignore next -- FK garante o agendamento */
			if (!a) throw new Error("agendamento desapareceu");
			const paidAt = payment?.clientPaymentDate
				? new Date(payment.clientPaymentDate)
				: new Date();
			const kind =
				paidAt < a.startsAt &&
				(a.status === "pending" || a.status === "confirmed")
					? "deposit"
					: "payment";
			const method = methodOf(payment?.billingType);
			const [t] = await tx
				.insert(transactions)
				.values({
					businessId: ch.businessId,
					type: "income",
					kind,
					amountCents: ch.amountCents,
					category: "atendimento",
					appointmentId: ch.appointmentId,
					clientId: a.clientId,
					paymentMethod: method,
					installments:
						method === "credit"
							? Math.min(Math.max(payment?.installmentCount ?? 1, 1), 12)
							: 1,
					occurredAt: paidAt,
					notes: "Pago pelo link (Asaas)",
					asaasPaymentId: ch.asaasPaymentId,
					cashSessionId: await openCashSessionId(tx, ch.businessId),
				})
				.onConflictDoNothing()
				.returning({ id: transactions.id });
			await tx
				.update(charges)
				.set({
					status: "paid",
					updatedAt: new Date(),
					...(t ? { transactionId: t.id } : {}),
				})
				.where(eq(charges.id, ch.id));
		});
		return "paid";
	}

	const next =
		event === "PAYMENT_OVERDUE"
			? "overdue"
			: event === "PAYMENT_DELETED"
				? "canceled"
				: event === "PAYMENT_REFUNDED"
					? "refunded"
					: null;
	if (!next) return null;
	if (next === ch.status) return next;
	if (next === "refunded" && ch.transactionId) {
		await db
			.update(transactions)
			.set({ voidedAt: new Date() })
			.where(eq(transactions.id, ch.transactionId));
	}
	// atraso/cancelamento não desfazem um pagamento já confirmado
	if (ch.status !== "paid" || next === "refunded") {
		await db
			.update(charges)
			.set({ status: next, updatedAt: new Date() })
			.where(eq(charges.id, ch.id));
	}
	return next;
}
