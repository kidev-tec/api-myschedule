import { describe, expect, it } from "vitest";
import {
	parseClientProfile,
	REFERRAL_SOURCES,
} from "../../src/domain/client-profile.js";

describe("parseClientProfile", () => {
	it("tudo ausente → nulos e consentimento false", () => {
		expect(parseClientProfile({})).toEqual({
			value: {
				nickname: null,
				referralSource: null,
				marketingConsent: false,
				addressZip: null,
				addressStreet: null,
				addressNumber: null,
				addressComplement: null,
				addressDistrict: null,
				addressCity: null,
				addressState: null,
			},
		});
	});

	// RF-S1 (SPEC-seguranca-lgpd): cpf ignorado silenciosamente (sem erro,
	// sem gravar) — APK legado ainda manda o campo.
	it.each([["529.982.247-25"], ["11111111111"], [123], [""]])(
		`ignora cpf legado: %j`,
		(cpf) => {
			const r = parseClientProfile({ cpf });
			expect("error" in r).toBe(false);
			expect("value" in r && r.value).not.toHaveProperty("cpf");
		},
	);

	it("normaliza CEP pra dígitos, UF maiúscula e apara textos", () => {
		const r = parseClientProfile({
			cpf: "529.982.247-25",
			nickname: "  Dudu ",
			referral_source: "instagram",
			marketing_consent: true,
			address: {
				zip: "17012-000",
				street: " Rua X ",
				number: "10",
				complement: "",
				district: "Centro",
				city: "Bauru",
				state: "sp",
			},
		});
		expect(r).toEqual({
			value: {
				nickname: "Dudu",
				referralSource: "instagram",
				marketingConsent: true,
				addressZip: "17012000",
				addressStreet: "Rua X",
				addressNumber: "10",
				addressComplement: null,
				addressDistrict: "Centro",
				addressCity: "Bauru",
				addressState: "SP",
			},
		});
	});

	it("endereço parcial (sem CEP/UF) é aceito", () => {
		const r = parseClientProfile({ address: { city: "Bauru" } });
		expect(r).toMatchObject({
			value: { addressCity: "Bauru", addressZip: null, addressState: null },
		});
	});

	it("aceita todas as origens da lista", () => {
		for (const s of REFERRAL_SOURCES) {
			expect(parseClientProfile({ referral_source: s })).not.toHaveProperty(
				"error",
			);
		}
	});

	it.each([
		[{ nickname: 5 }, "Como prefere ser chamado deve ser texto"],
		[{ nickname: "x".repeat(61) }, "até 60 caracteres"],
		[{ referral_source: "tiktok" }, "Como conheceu inválido"],
		[{ marketing_consent: "sim" }, "consentimento"],
		[{ address: "Rua X" }, "Endereço"],
		[{ address: { zip: "123" } }, "CEP inválido"],
		[{ address: { state: "São Paulo" } }, "UF inválida"],
		[{ address: { state: "S1" } }, "UF inválida"],
		[{ address: { zip: 17012000 } }, "CEP"],
		[{ address: { street: 1 } }, "Endereço"],
		[{ address: { city: "x".repeat(81) } }, "até 80 caracteres"],
	])("erro: %j → %s", (body, msg) => {
		const r = parseClientProfile(body as Record<string, unknown>);
		expect("error" in r && r.error).toContain(msg);
	});
});
