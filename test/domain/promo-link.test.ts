import { describe, expect, it } from "vitest";
import {
	emailAllowed,
	linkInstallments,
	newPromoCode,
	promoLinkStatus,
} from "../../src/domain/promo-link.js";

const now = new Date("2026-12-03T12:00:00Z");
const link = {
	enabled: true,
	startsAt: new Date("2026-12-01T00:00:00Z"),
	endsAt: null,
	maxPaid: 2,
};

describe("link de promoção", () => {
	it("código de 8 letras/números sem caracteres que confundem", () => {
		const codes = Array.from({ length: 50 }, newPromoCode);
		for (const c of codes) expect(c).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
		expect(new Set(codes).size).toBe(50);
	});

	it.each([
		["active", {}, 1],
		["sold_out", {}, 2],
		["active", { maxPaid: null }, 99],
		["off", { enabled: false }, 2],
		["ended", { endsAt: now }, 2],
		["scheduled", { startsAt: new Date("2026-12-04T00:00:00Z") }, 0],
		["sold_out", { startsAt: new Date("2026-12-04T00:00:00Z") }, 2],
	])("%s", (status, over, paid) => {
		expect(promoLinkStatus({ ...link, ...over }, paid, now)).toBe(status);
	});

	it("lista de e-mails ignora maiúsculas; vazia libera todos", () => {
		expect(emailAllowed({ emails: [] }, "a@b.com")).toBe(true);
		expect(emailAllowed({ emails: ["a@b.com"] }, "A@B.com")).toBe(true);
		expect(emailAllowed({ emails: ["a@b.com"] }, "x@b.com")).toBe(false);
	});
});

describe("parcelas do link", () => {
	const annual = {
		plan: "annual" as const,
		priceCents: 30000,
		allowInstallments: true,
		maxInstallments: null,
		interestFree: false,
	};
	const rates = { "2": 0, "6": 500, "12": 1250 };
	const counts = (over: object) =>
		linkInstallments({ ...annual, ...over }, rates).map((i) => i.count);

	it("usa a tabela geral até o limite do link", () => {
		expect(counts({})).toEqual([2, 6, 12]);
		expect(counts({ maxInstallments: 6 })).toEqual([2, 6]);
	});

	it("sem juros: oferece todas até o limite, mesmo sem tabela", () => {
		const free = linkInstallments(
			{ ...annual, interestFree: true, maxInstallments: 7 },
			{},
		);
		expect(free.map((i) => i.count)).toEqual([2, 3, 4, 5, 6, 7]);
		// nunca passa do preço anunciado
		for (const i of free) expect(i.total_cents).toBeLessThanOrEqual(30000);
		expect(free.at(-1)).toEqual({
			count: 7,
			installment_cents: 4285,
			total_cents: 29995,
		});
		expect(counts({ interestFree: true })).toHaveLength(11);
	});

	it("mensal ou parcelamento desmarcado: só à vista", () => {
		expect(counts({ allowInstallments: false, interestFree: true })).toEqual(
			[],
		);
		expect(counts({ plan: "monthly" })).toEqual([]);
	});
});
