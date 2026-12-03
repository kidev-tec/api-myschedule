import { describe, expect, it } from "vitest";
import {
	effectiveStatus,
	hasAccess,
	newAccountTrial,
} from "../../src/domain/access.js";

describe("acesso: degustação de 7 dias", () => {
	const start = new Date("2026-12-03T12:00:00Z");
	const { subscriptionStatus, trialEndsAt } = newAccountTrial(start);
	const at = (iso: string) =>
		effectiveStatus(subscriptionStatus, trialEndsAt, new Date(iso));

	it("libera até o último instante e vence em 7 dias exatos", () => {
		expect(at("2026-12-10T11:59:59Z")).toBe("pilot");
		expect(at("2026-12-10T12:00:00Z")).toBe("incomplete");
	});

	it("pagou: a data da degustação deixa de valer", () => {
		expect(hasAccess("active", new Date("2020-01-01"))).toBe(true);
	});

	it("sem status → sem acesso", () => {
		expect(effectiveStatus(null, null)).toBe("incomplete");
		expect(hasAccess(null, null)).toBe(false);
	});
});
