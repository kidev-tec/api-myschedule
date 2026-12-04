/**
 * Preços da assinatura: valor padrão + promoção ativa + juros do parcelamento.
 * Regra pura — os dados vêm do painel (services/plans.ts).
 */

export type Plan = "monthly" | "annual";
export const MAX_INSTALLMENTS = 12;
/** O Asaas recusa parcela abaixo de R$ 5,00. */
export const MIN_CENTS = 500;

export type PriceSettings = {
	monthlyCents: number;
	annualCents: number;
	installmentRates: Record<string, number>;
};

export type Promotion = {
	id: string;
	name: string;
	message: string;
	monthlyCents: number | null;
	annualCents: number | null;
	monthlyCycles: number | null;
	startsAt: Date;
	endsAt: Date | null;
	enabled: boolean;
};

export type PromotionStatus = "off" | "scheduled" | "active" | "ended";

export function promotionStatus(
	p: Pick<Promotion, "enabled" | "startsAt" | "endsAt">,
	now = new Date(),
): PromotionStatus {
	if (p.endsAt !== null && p.endsAt <= now) return "ended";
	if (!p.enabled) return "off";
	return p.startsAt > now ? "scheduled" : "active";
}

/** Duas promoções valendo ao mesmo tempo? (fim aberto = sem limite) */
export function overlaps(
	a: Pick<Promotion, "startsAt" | "endsAt">,
	b: Pick<Promotion, "startsAt" | "endsAt">,
): boolean {
	return (
		(a.endsAt === null || b.startsAt < a.endsAt) &&
		(b.endsAt === null || a.startsAt < b.endsAt)
	);
}

export type Installment = {
	count: number;
	installment_cents: number;
	total_cents: number;
};

/** Parcelas oferecidas: só as que têm acréscimo definido no painel. */
export function installmentOptions(
	priceCents: number,
	rates: Record<string, number>,
): Installment[] {
	const list: Installment[] = [];
	for (let count = 2; count <= MAX_INSTALLMENTS; count++) {
		const rate = rates[String(count)];
		if (rate === undefined) continue;
		// o total é sempre parcela × quantidade: com juros arredonda para cima;
		// sem juros, para baixo, para nunca passar do preço anunciado
		const exact = (priceCents * (10_000 + rate)) / 10_000 / count;
		const each = rate === 0 ? Math.floor(exact) : Math.ceil(exact);
		if (each < MIN_CENTS) continue;
		list.push({ count, installment_cents: each, total_cents: each * count });
	}
	return list;
}

export function buildPlans(
	settings: PriceSettings,
	promotions: Promotion[],
	now = new Date(),
) {
	const promo =
		promotions.find((p) => promotionStatus(p, now) === "active") ?? null;
	const monthly = promo?.monthlyCents ?? settings.monthlyCents;
	const annual = promo?.annualCents ?? settings.annualCents;
	return {
		monthly: { price_cents: monthly, regular_cents: settings.monthlyCents },
		annual: {
			price_cents: annual,
			regular_cents: settings.annualCents,
			// comparado com 12 meses pelo preço normal do mês
			savings_cents: Math.max(0, settings.monthlyCents * 12 - annual),
			installments: installmentOptions(annual, settings.installmentRates),
		},
		promotion: promo && {
			name: promo.name,
			message: promo.message,
			monthly: promo.monthlyCents !== null,
			annual: promo.annualCents !== null,
			monthly_cycles: promo.monthlyCents === null ? null : promo.monthlyCycles,
			ends_at: promo.endsAt?.toISOString() ?? null,
		},
	};
}

/** Soma meses a uma data YYYY-MM-DD (31/01 + 1 = último dia de fevereiro). */
export function addMonths(date: string, months: number): string {
	const [y, m, d] = date.split("-").map(Number) as [number, number, number];
	const last = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
	return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last)))
		.toISOString()
		.slice(0, 10);
}

/** Dia de hoje (ou de `at`) no Brasil, YYYY-MM-DD. */
export function brDate(at = new Date()): string {
	return new Date(at.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
}

/** Último instante do dia no Brasil: quem vence dia 10 usa o dia 10 inteiro. */
export function endOfBrDay(date: string): Date {
	return new Date(`${date}T23:59:59-03:00`);
}
