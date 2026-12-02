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
		expect(canWrite("active", null)).toBe(true);
		expect(canWrite("active", past)).toBe(true);
	});

	it("pilot → true (SPEC §3.1: agenda normal, com ou sem data)", () => {
		expect(canWrite("pilot", null)).toBe(true);
		expect(canWrite("pilot", future)).toBe(true);
		expect(canWrite("pilot", past)).toBe(true);
	});

	it("incomplete → false (não-pagante não recebe booking)", () => {
		expect(canWrite("incomplete", null)).toBe(false);
		expect(canWrite("incomplete", future)).toBe(false);
	});

	it("canceled / past_due → false", () => {
		expect(canWrite("canceled", future)).toBe(false);
		expect(canWrite("past_due", future)).toBe(false);
	});

	it("trial legado → false (gratuidade extinta, pós-0029 não existe)", () => {
		expect(canWrite("trial", future)).toBe(false);
		expect(canWrite("trial", null)).toBe(false);
	});

	it("desconhecido / null → false (fail-closed)", () => {
		expect(canWrite("whatever", future)).toBe(false);
		expect(canWrite(null, future)).toBe(false);
		expect(canWrite(null, null)).toBe(false);
	});
});
