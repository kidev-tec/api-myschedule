/**
 * Testes unitários do paywall (RF-14, fim da gratuidade — SPEC v1.0.0).
 *
 * canWrite é puro — tabela de decisão completa (AC-A2):
 * - active/pilot → true
 * - incomplete (novo usuário) → false
 * - trial legado/canceled/past_due/qualquer outro → false (fail-closed)
 *
 * 402 com hint CP-3 coberto em onboarding-clients (integração).
 */

import { describe, expect, it } from "vitest";
import { type BusinessGate, canWrite } from "../../src/middleware/paywall.js";

function gate(status: string, trialEndsAt: Date | null): BusinessGate {
	return { businessId: "b1", subscriptionStatus: status, trialEndsAt };
}

describe("paywall: canWrite (tabela de decisão)", () => {
	it("active → true mesmo com trial_ends_at vencido", () => {
		expect(canWrite(gate("active", new Date("2020-01-01")))).toBe(true);
		expect(canWrite(gate("active", null))).toBe(true);
	});

	it("pilot (grupo piloto) → true, com ou sem trial_ends_at", () => {
		expect(canWrite(gate("pilot", null))).toBe(true);
		expect(canWrite(gate("pilot", new Date("2020-01-01")))).toBe(true);
	});

	it("incomplete (novo usuário pós-fim-da-gratuidade) → false", () => {
		expect(canWrite(gate("incomplete", null))).toBe(false);
	});

	it("trial LEGADO → false mesmo com trial_ends_at no futuro ou null (extinto, fail-closed)", () => {
		const future = new Date(Date.now() + 86400_000);
		expect(canWrite(gate("trial", future))).toBe(false);
		expect(canWrite(gate("trial", null))).toBe(false);
	});

	it("canceled, past_due e desconhecido → false", () => {
		expect(canWrite(gate("canceled", null))).toBe(false);
		expect(canWrite(gate("past_due", null))).toBe(false);
		expect(canWrite(gate("status-desconhecido", null))).toBe(false);
	});
});
