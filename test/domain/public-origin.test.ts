/**
 * Testes para publicOrigin() helper.
 *
 * - Em dev/test: retorna a origem da requisição (localhost)
 * - Em produção: usa PUBLIC_BASE_URL (deve ser https://, fail fast se ausente/inválida)
 */

import { describe, expect, it } from "vitest";

describe("publicOrigin()", () => {
	it("dev mode: retorna origem da requisição", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

		process.env.NODE_ENV = "development";
		delete process.env.PUBLIC_BASE_URL;

		const { publicOrigin } = await import("../../src/domain/public-origin.js");
		const mockContext = {
			req: {
				url: "http://localhost:3200/p/slug/info",
			},
		} as never;

		expect(publicOrigin(mockContext)).toBe("http://localhost:3200");

		process.env.NODE_ENV = originalNodeEnv;
		process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
	});

	it("test mode: retorna origem da requisição", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

		process.env.NODE_ENV = "test";
		delete process.env.PUBLIC_BASE_URL;

		const { publicOrigin } = await import("../../src/domain/public-origin.js");
		const mockContext = {
			req: {
				url: "http://localhost:5433/p/slug/info",
			},
		} as never;

		expect(publicOrigin(mockContext)).toBe("http://localhost:5433");

		process.env.NODE_ENV = originalNodeEnv;
		process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
	});

	it("production mode: usa PUBLIC_BASE_URL quando válida", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

		process.env.NODE_ENV = "production";
		process.env.PUBLIC_BASE_URL = "https://api.agenva.com.br";

		const { publicOrigin } = await import("../../src/domain/public-origin.js");
		const mockContext = {
			req: {
				url: "http://fake-host:3200/p/slug/info",
			},
		} as never;

		expect(publicOrigin(mockContext)).toBe("https://api.agenva.com.br");

		process.env.NODE_ENV = originalNodeEnv;
		process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
	});

	it("production mode: falha se PUBLIC_BASE_URL ausente", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

		process.env.NODE_ENV = "production";
		delete process.env.PUBLIC_BASE_URL;

		const { publicOrigin } = await import("../../src/domain/public-origin.js");
		const mockContext = {
			req: {
				url: "http://localhost:3200/p/slug/info",
			},
		} as never;

		expect(() => publicOrigin(mockContext)).toThrow(
			"PUBLIC_BASE_URL não definida em produção — obrigatória",
		);

		process.env.NODE_ENV = originalNodeEnv;
		process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
	});

	it("production mode: falha se PUBLIC_BASE_URL não é https", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;

		process.env.NODE_ENV = "production";
		process.env.PUBLIC_BASE_URL = "http://insecure.com";

		const { publicOrigin } = await import("../../src/domain/public-origin.js");
		const mockContext = {
			req: {
				url: "http://localhost:3200/p/slug/info",
			},
		} as never;

		expect(() => publicOrigin(mockContext)).toThrow(
			"PUBLIC_BASE_URL deve usar https:// em produção",
		);

		process.env.NODE_ENV = originalNodeEnv;
		process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
	});

	it("isProduction() retorna true apenas em production", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "production";

		const { isProduction } = await import("../../src/domain/public-origin.js");
		expect(isProduction()).toBe(true);

		process.env.NODE_ENV = originalNodeEnv;
	});

	it("isProduction() retorna false em development", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "development";

		const { isProduction } = await import("../../src/domain/public-origin.js");
		expect(isProduction()).toBe(false);

		process.env.NODE_ENV = originalNodeEnv;
	});

	it("isProduction() retorna false em test", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "test";

		const { isProduction } = await import("../../src/domain/public-origin.js");
		expect(isProduction()).toBe(false);

		process.env.NODE_ENV = originalNodeEnv;
	});

	it("production mode: devolve só a origem (barra final e path removidos)", async () => {
		const originalNodeEnv = process.env.NODE_ENV;
		const originalPublicBaseUrl = process.env.PUBLIC_BASE_URL;
		process.env.NODE_ENV = "production";
		const { publicOrigin } = await import("../../src/domain/public-origin.js");
		const mockContext = { req: { url: "http://evil.test/x" } } as never;

		process.env.PUBLIC_BASE_URL = "https://api.agenva.com.br/";
		expect(publicOrigin(mockContext)).toBe("https://api.agenva.com.br");
		process.env.PUBLIC_BASE_URL = "https://api.agenva.com.br/v1/base?x=1";
		expect(publicOrigin(mockContext)).toBe("https://api.agenva.com.br");

		process.env.NODE_ENV = originalNodeEnv;
		if (originalPublicBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
		else process.env.PUBLIC_BASE_URL = originalPublicBaseUrl;
	});
});
