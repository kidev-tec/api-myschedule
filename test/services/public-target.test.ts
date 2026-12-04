/**
 * canWrite do link público — tabela de decisão completa (fix R1 do review
 * PR#66): fail-closed igual ao paywall. SPEC v1.0.0 §3.1: pilot = agenda
 * normal/acesso total; trial extinto (migration 0029 converte tudo para pilot).
 *
 * - active, pilot → true
 * - incomplete, canceled, past_due, trial (legado), desconhecido, null → false
 */
import { describe, expect, it } from "vitest";
import { canWrite } from "../../src/services/public-target.js";

describe("public-target: canWrite (tabela de decisão)", () => {
	const future = new Date(Date.now() + 30 * 86_400_000);
	const past = new Date(Date.now() - 86_400_000);

	it("active → true (independente de trial_ends_at)", () => {
		expect(canWrite({ subscriptionStatus: "active", trialEndsAt: null })).toBe(
			true,
		);
		expect(canWrite({ subscriptionStatus: "active", trialEndsAt: past })).toBe(
			true,
		);
	});

	it("pilot → sem data não vence; com data vale até ela", () => {
		expect(canWrite({ subscriptionStatus: "pilot", trialEndsAt: null })).toBe(
			true,
		);
		expect(canWrite({ subscriptionStatus: "pilot", trialEndsAt: future })).toBe(
			true,
		);
		expect(canWrite({ subscriptionStatus: "pilot", trialEndsAt: past })).toBe(
			false,
		);
	});

	it("incomplete → false (não-pagante não recebe booking)", () => {
		expect(
			canWrite({ subscriptionStatus: "incomplete", trialEndsAt: null }),
		).toBe(false);
		expect(
			canWrite({ subscriptionStatus: "incomplete", trialEndsAt: future }),
		).toBe(false);
	});

	it("canceled / past_due → false", () => {
		expect(
			canWrite({ subscriptionStatus: "canceled", trialEndsAt: future }),
		).toBe(false);
		expect(
			canWrite({ subscriptionStatus: "past_due", trialEndsAt: future }),
		).toBe(false);
	});

	it("trial legado → false (gratuidade extinta, pós-0029 não existe)", () => {
		expect(canWrite({ subscriptionStatus: "trial", trialEndsAt: future })).toBe(
			false,
		);
		expect(canWrite({ subscriptionStatus: "trial", trialEndsAt: null })).toBe(
			false,
		);
	});

	it("desconhecido / null → false (fail-closed)", () => {
		expect(
			canWrite({ subscriptionStatus: "whatever", trialEndsAt: future }),
		).toBe(false);
		expect(canWrite({ subscriptionStatus: null, trialEndsAt: future })).toBe(
			false,
		);
		expect(canWrite({ subscriptionStatus: null, trialEndsAt: null })).toBe(
			false,
		);
	});
});
