/**
 * RF-S2 (SPEC-seguranca-lgpd) — hashIp determinístico com salt.
 */
import { afterEach, describe, expect, it } from "vitest";
import { hashIp } from "../../src/domain/hash-ip.js";

describe("hashIp", () => {
	afterEach(() => {
		delete process.env.IP_HASH_SALT;
	});

	it("determinístico para o mesmo ip+salt, 16 hex", () => {
		process.env.IP_HASH_SALT = "salt-fixo-test";
		const a = hashIp("192.168.0.1");
		const b = hashIp("192.168.0.1");
		expect(a).toBe(b);
		expect(a).toMatch(/^[0-9a-f]{16}$/);
	});

	it("ip diferente → hash diferente; salt diferente → hash diferente", () => {
		process.env.IP_HASH_SALT = "s1";
		const x = hashIp("10.0.0.1");
		const y = hashIp("10.0.0.2");
		expect(x).not.toBe(y);
		process.env.IP_HASH_SALT = "s2";
		expect(hashIp("10.0.0.1")).not.toBe(x);
	});

	it("vazio → ''", () => {
		expect(hashIp("")).toBe("");
	});

	it("'local' (sem XFF) também vira hash", () => {
		process.env.IP_HASH_SALT = "s";
		expect(hashIp("local")).toMatch(/^[0-9a-f]{16}$/);
	});
});
