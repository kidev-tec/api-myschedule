import { describe, expect, it } from "vitest";
import {
	addMonths,
	brDate,
	buildPlans,
	endOfBrDay,
	installmentOptions,
	overlaps,
	type Promotion,
	promotionStatus,
} from "../../src/domain/pricing.js";

const now = new Date("2026-12-03T12:00:00Z");
const d = (iso: string) => new Date(iso);
const settings = {
	monthlyCents: 6499,
	annualCents: 64990,
	installmentRates: { "12": 1250 },
};
const promo = (p: Partial<Promotion> = {}): Promotion => ({
	id: "p1",
	name: "Lançamento",
	message: "Por tempo limitado",
	monthlyCents: 2990,
	annualCents: null,
	monthlyCycles: 3,
	startsAt: d("2026-12-01T00:00:00Z"),
	endsAt: null,
	enabled: true,
	...p,
});

describe("situação da promoção", () => {
	it.each([
		["active", {}],
		["off", { enabled: false }],
		["scheduled", { startsAt: d("2026-12-04T00:00:00Z") }],
		["ended", { endsAt: now }],
		["active", { endsAt: d("2026-12-03T12:00:01Z") }],
	])("%s", (status, p) => {
		expect(promotionStatus(promo(p), now)).toBe(status);
	});

	it("datas que se cruzam (fim aberto = sem limite)", () => {
		const a = promo({ endsAt: d("2026-12-10T00:00:00Z") });
		const after = promo({ startsAt: d("2026-12-10T00:00:00Z") });
		const during = promo({ startsAt: d("2026-12-09T00:00:00Z") });
		expect(overlaps(a, after)).toBe(false);
		expect(overlaps(after, a)).toBe(false);
		expect(overlaps(a, during)).toBe(true);
		expect(overlaps(promo(), promo())).toBe(true);
	});
});

describe("planos que o app recebe", () => {
	it("sem promoção: preço padrão e economia de 2 meses no anual", () => {
		const plans = buildPlans(settings, [promo({ enabled: false })], now);
		expect(plans.monthly).toEqual({ price_cents: 6499, regular_cents: 6499 });
		expect(plans.annual).toMatchObject({
			price_cents: 64990,
			savings_cents: 12998,
		});
		expect(plans.promotion).toBeNull();
	});

	it("promoção só do mensal não mexe no anual", () => {
		const plans = buildPlans(settings, [promo()], now);
		expect(plans.monthly).toEqual({ price_cents: 2990, regular_cents: 6499 });
		expect(plans.annual.price_cents).toBe(64990);
		expect(plans.promotion).toEqual({
			name: "Lançamento",
			message: "Por tempo limitado",
			monthly: true,
			annual: false,
			monthly_cycles: 3,
			ends_at: null,
		});
	});

	it("promoção só do anual: meses de promoção não se aplicam", () => {
		const plans = buildPlans(
			settings,
			[
				promo({
					monthlyCents: null,
					annualCents: 49990,
					endsAt: d("2026-12-31T00:00:00Z"),
				}),
			],
			now,
		);
		expect(plans.monthly.price_cents).toBe(6499);
		expect(plans.annual.price_cents).toBe(49990);
		expect(plans.promotion).toMatchObject({
			monthly: false,
			annual: true,
			monthly_cycles: null,
			ends_at: "2026-12-31T00:00:00.000Z",
		});
	});
});

describe("parcelas", () => {
	it("só as que têm juros definidos; total = parcela × quantidade", () => {
		expect(installmentOptions(64990, { "3": 0, "12": 1250 })).toEqual([
			{ count: 3, installment_cents: 21664, total_cents: 64992 },
			{ count: 12, installment_cents: 6093, total_cents: 73116 },
		]);
		expect(installmentOptions(64990, {})).toEqual([]);
	});

	it("não oferece parcela menor que R$ 5,00", () => {
		expect(installmentOptions(1000, { "2": 0, "3": 0 })).toEqual([
			{ count: 2, installment_cents: 500, total_cents: 1000 },
		]);
	});
});

describe("datas", () => {
	it("soma meses respeitando o fim do mês", () => {
		expect(addMonths("2027-01-31", 1)).toBe("2027-02-28");
		expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
		expect(addMonths("2028-02-29", 12)).toBe("2029-02-28");
	});

	it("o dia é o do Brasil", () => {
		expect(brDate(d("2026-12-04T02:59:59Z"))).toBe("2026-12-03");
		expect(endOfBrDay("2026-12-03").toISOString()).toBe(
			"2026-12-04T02:59:59.000Z",
		);
	});
});
