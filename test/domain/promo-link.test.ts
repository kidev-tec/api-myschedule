import { describe, expect, it } from "vitest";
import {
	emailAllowed,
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
