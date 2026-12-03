/** Link de promoção avulsa: código, situação e quem pode usar. */
import { randomInt } from "node:crypto";
import {
	type Installment,
	installmentOptions,
	MAX_INSTALLMENTS,
	type Plan,
	promotionStatus,
} from "./pricing.js";

// sem 0/O, 1/I/L: dá para ler e digitar sem confundir
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

export function newPromoCode(): string {
	return Array.from(
		{ length: CODE_LENGTH },
		() => ALPHABET[randomInt(ALPHABET.length)],
	).join("");
}

export type PromoLink = {
	id: string;
	code: string;
	name: string;
	message: string;
	plan: Plan;
	priceCents: number;
	monthlyCycles: number | null;
	allowInstallments: boolean;
	maxInstallments: number | null;
	interestFree: boolean;
	emails: string[];
	maxPaid: number | null;
	startsAt: Date;
	endsAt: Date | null;
	enabled: boolean;
};

export type PromoLinkStatus =
	| "off"
	| "scheduled"
	| "active"
	| "ended"
	| "sold_out";

export function promoLinkStatus(
	link: Pick<PromoLink, "enabled" | "startsAt" | "endsAt" | "maxPaid">,
	paid: number,
	now = new Date(),
): PromoLinkStatus {
	const status = promotionStatus(link, now);
	const full = link.maxPaid !== null && paid >= link.maxPaid;
	return full && (status === "active" || status === "scheduled")
		? "sold_out"
		: status;
}

/** Lista vazia = qualquer pessoa com o link. */
export function emailAllowed(link: Pick<PromoLink, "emails">, email: string) {
	return link.emails.length === 0 || link.emails.includes(email.toLowerCase());
}

/** Parcelas do link: tabela geral ou sem juros, até o limite dele. */
export function linkInstallments(
	link: Pick<
		PromoLink,
		| "plan"
		| "priceCents"
		| "allowInstallments"
		| "maxInstallments"
		| "interestFree"
	>,
	generalRates: Record<string, number>,
): Installment[] {
	if (link.plan !== "annual" || !link.allowInstallments) return [];
	const max = link.maxInstallments ?? MAX_INSTALLMENTS;
	const rates = link.interestFree
		? Object.fromEntries(
				Array.from({ length: MAX_INSTALLMENTS }, (_, i) => [String(i + 1), 0]),
			)
		: generalRates;
	return installmentOptions(link.priceCents, rates).filter(
		(i) => i.count <= max,
	);
}
