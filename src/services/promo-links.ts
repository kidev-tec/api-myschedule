/** Leitura e uso dos links de promoção (0041). */
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/connection.js";
import { type businesses, promoLinks, promoLinkUses } from "../db/schema.js";
import { effectiveStatus } from "../domain/access.js";
import {
	emailAllowed,
	type PromoLink,
	promoLinkStatus,
} from "../domain/promo-link.js";

type Biz = typeof businesses.$inferSelect;
type Reader = Pick<Db, "select">;

export const UNAVAILABLE_PROMO = "Esta promoção não está mais disponível.";

export async function paidCount(db: Reader, linkId: string): Promise<number> {
	const rows = await db
		.select({ id: promoLinkUses.businessId })
		.from(promoLinkUses)
		.where(
			and(eq(promoLinkUses.linkId, linkId), isNotNull(promoLinkUses.paidAt)),
		);
	return rows.length;
}

export type PromoAccess =
	| { link: PromoLink }
	| { error: string; status: 403 | 404 | 409 | 410 };

/** O link vale para esta conta agora? */
export async function usablePromo(
	db: Reader,
	code: string,
	biz: Biz,
	email: string,
): Promise<PromoAccess> {
	const link = (
		await db
			.select()
			.from(promoLinks)
			.where(eq(promoLinks.code, code.trim().toUpperCase()))
			.limit(1)
	)[0];
	if (!link) {
		return { error: "Link de promoção não encontrado.", status: 404 };
	}
	const used = (
		await db
			.select()
			.from(promoLinkUses)
			.where(
				and(
					eq(promoLinkUses.linkId, link.id),
					eq(promoLinkUses.businessId, biz.id),
				),
			)
			.limit(1)
	)[0];
	if (used?.paidAt) {
		return { error: "Você já usou esta promoção.", status: 409 };
	}
	if (promoLinkStatus(link, await paidCount(db, link.id)) !== "active") {
		return { error: UNAVAILABLE_PROMO, status: 410 };
	}
	if (!emailAllowed(link, email)) {
		return { error: "Esta promoção não é para esta conta.", status: 403 };
	}
	const status = effectiveStatus(biz);
	const paying = biz.subscriptionStatus === "active" && status === "active";
	// piloto antigo (sem data) já tem acesso liberado
	if (paying || (status === "pilot" && biz.trialEndsAt === null)) {
		return { error: "Sua conta já está em dia.", status: 409 };
	}
	return { link };
}

export async function markOpened(db: Db, linkId: string, businessId: string) {
	await db
		.insert(promoLinkUses)
		.values({ linkId, businessId })
		.onConflictDoNothing();
}

export async function markCheckout(db: Db, linkId: string, businessId: string) {
	await db
		.insert(promoLinkUses)
		.values({ linkId, businessId, checkoutAt: new Date() })
		.onConflictDoUpdate({
			target: [promoLinkUses.linkId, promoLinkUses.businessId],
			set: { checkoutAt: sql`now()` },
		});
}

/** Só o primeiro pagamento conta no limite do link. */
export async function markPaid(
	tx: Pick<Db, "insert">,
	linkId: string,
	businessId: string,
) {
	await tx
		.insert(promoLinkUses)
		.values({ linkId, businessId, paidAt: new Date() })
		.onConflictDoUpdate({
			target: [promoLinkUses.linkId, promoLinkUses.businessId],
			set: { paidAt: sql`now()` },
			setWhere: isNull(promoLinkUses.paidAt),
		});
}
