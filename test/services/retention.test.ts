/**
 * 0044 — service de retenção: copy congelada (SPEC §5) e token de e-mail.
 * Integração (triggers/idempotência) fica em test/routes/retention.test.ts
 * via POST /v1/internal/billing-daily.
 */
import { describe, expect, it } from "vitest";
import { retentionText } from "../../src/services/retention.js";

describe("retentionText (copy congelada SPEC §5)", () => {
	it("trial: assuntos por passo", () => {
		expect(retentionText("trial", 3).subject).toBe(
			"sua degustação acaba em 3 dias",
		);
		expect(retentionText("trial", 1).subject).toBe(
			"sua degustação acaba amanhã",
		);
		expect(retentionText("trial", -1).subject).toBe("sua degustação acabou");
	});

	it("inactive: assuntos por passo", () => {
		expect(retentionText("inactive", 7).subject).toBe(
			"sua agenda está vazia há 7 dias",
		);
		expect(retentionText("inactive", 14).subject).toBe(
			"ainda quer usar sua agenda?",
		);
		expect(retentionText("inactive", 30).subject).toBe(
			"sua agenda continua guardada",
		);
	});

	it("churn: assunto de suporte", () => {
		expect(retentionText("churn", 0).subject).toBe("tudo certo por aí?");
	});

	it("corpo neutro: sem URL em push/in-app", () => {
		for (const kind of ["trial", "inactive", "churn"] as const) {
			for (const step of [3, 1, -1, 7, 14, 30, 0]) {
				const t = retentionText(kind, step);
				expect(t.body).not.toMatch(/agenva\.app\.br|https?:\/\//);
			}
		}
	});

	it("e-mail do trial D+1 avisa somente leitura", () => {
		expect(retentionText("trial", -1).email).toContain("somente leitura");
	});
});
