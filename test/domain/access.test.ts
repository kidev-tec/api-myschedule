import { describe, expect, it } from "vitest";
import {
	effectiveStatus,
	hasAccess,
	newAccountTrial,
} from "../../src/domain/access.js";

describe("acesso: degustação de 7 dias", () => {
	const start = new Date("2026-12-03T12:00:00Z");
	const trial = newAccountTrial(start);
	const at = (iso: string) => effectiveStatus(trial, new Date(iso));

	it("libera até o último instante e vence em 7 dias exatos", () => {
		expect(at("2026-12-10T11:59:59Z")).toBe("pilot");
		expect(at("2026-12-10T12:00:00Z")).toBe("incomplete");
	});

	it("pagou: a data da degustação deixa de valer", () => {
		expect(
			hasAccess({
				subscriptionStatus: "active",
				trialEndsAt: new Date("2020-01-01"),
			}),
		).toBe(true);
	});

	it("sem status → sem acesso", () => {
		const none = { subscriptionStatus: null, trialEndsAt: null };
		expect(effectiveStatus(none)).toBe("incomplete");
		expect(hasAccess(none)).toBe(false);
	});
});

describe("acesso: validade do plano pago", () => {
	const paidUntil = new Date("2026-12-10T12:00:00Z");
	const at = (subscriptionStatus: string, iso: string) =>
		effectiveStatus(
			{ subscriptionStatus, trialEndsAt: null, paidUntil },
			new Date(iso),
		);

	it.each(["active", "past_due"])(
		"%s: usa até 3 dias depois do vencimento, com ou sem aviso do Asaas",
		(status) => {
			expect(at(status, "2026-12-09T12:00:00Z")).toBe("active");
			expect(at(status, "2026-12-13T11:59:59Z")).toBe("active");
			expect(at(status, "2026-12-13T12:00:00Z")).toBe("past_due");
		},
	);

	it("cancelada: usa até o fim do pago, sem dias extras", () => {
		expect(at("canceled", "2026-12-10T11:59:59Z")).toBe("active");
		expect(at("canceled", "2026-12-10T12:00:00Z")).toBe("canceled");
	});
});
