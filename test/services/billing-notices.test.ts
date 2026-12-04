import { describe, expect, it } from "vitest";
import {
	daysLeft,
	dueStep,
	noticeText,
} from "../../src/services/billing-notices.js";

describe("quando avisar", () => {
	it.each([
		["monthly", 4, null],
		["monthly", 3, 3],
		["monthly", 1, 3],
		["monthly", 0, 0],
		["monthly", -1, 0],
		["monthly", -2, -2],
		["monthly", -7, -2],
		["monthly", -8, null],
		["annual", 31, null],
		["annual", 30, 30],
		["annual", 15, 15],
		["annual", 7, 7],
		["annual", 1, 1],
		["annual", 0, 1],
		["annual", -1, null],
	] as const)("%s, faltam %i dias → %s", (plan, left, step) => {
		expect(dueStep(plan, left)).toBe(step);
	});

	it("conta dias do calendário do Brasil", () => {
		const end = new Date("2026-12-11T02:59:59Z"); // fim do dia 10 no Brasil
		expect(daysLeft(end, new Date("2026-12-11T02:00:00Z"))).toBe(0);
		expect(daysLeft(end, new Date("2026-12-07T12:00:00Z"))).toBe(3);
		expect(daysLeft(end, new Date("2026-12-12T12:00:00Z"))).toBe(-2);
	});
});

describe("texto do aviso", () => {
	const end = new Date("2026-12-11T02:59:59Z");
	it.each([
		["monthly", 3, "Sua assinatura vence em 3 dias", "10/12/2026"],
		["monthly", 1, "Sua assinatura vence amanhã", "automática"],
		["monthly", 0, "Sua assinatura vence hoje", "cartão"],
		["monthly", -2, "Assinatura vencida", "aguarde a confirmação"],
		["annual", 30, "Seu plano anual vence em 30 dias", "não renova sozinho"],
	] as const)("%s %i", (plan, left, title, body) => {
		const t = noticeText(plan, left, end);
		expect(t.title).toBe(title);
		expect(t.body).toContain(body);
		// push/app neutro; só o e-mail leva ao site
		expect(t.body).not.toMatch(/agenva\.app\.br|Configurações|link/);
		expect(t.email).toContain("https://agenva.app.br/assinatura");
	});
});
