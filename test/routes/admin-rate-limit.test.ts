/**
 * RF-S10 (SPEC-seguranca-lgpd v1.0.0, ADR-4) — rate limit /v1/admin/* não-GET.
 *
 * 60 req/min/IP; a 61ª escreve com o mesmo IP → 429 JSON padrão.
 * Middleware roda ANTES do guard platform_admin (401 sem token, nunca 429
 * antes de bater o limite).
 */
import postgres from "postgres";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const verifyMock = vi.hoisted(() => vi.fn());
vi.mock("firebase-admin/auth", () => ({
	getAuth: () => ({ verifyIdToken: verifyMock }),
}));
vi.mock("firebase-admin/app", () => ({
	getApps: vi.fn(() => [{} as never]),
}));

import { resetRateLimit } from "../../src/routes/public-booking.js";
import { createAppActive } from "../setup/active-sync.js";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:postgres@localhost:5433/minha_agenda_dev";
const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

const UUID = "00000000-0000-4000-8000-000000000000";

beforeEach(() => {
	resetRateLimit();
});

afterAll(async () => {
	await sql.end();
});

describe("RF-S10: rate limit 60/min/IP nas /v1/admin/* não-GET", () => {
	it("61ª POST do mesmo IP → 429; as 60 primeiras passam pelo middleware", async () => {
		const statuses: number[] = [];
		for (let i = 0; i < 61; i++) {
			// rota inexistente: middleware roda antes do 404 — só o limite interessa
			const res = await app.request(`/v1/admin/tenants/${UUID}/export`, {
				method: "POST",
				headers: { "x-forwarded-for": "203.0.113.9" },
			});
			statuses.push(res.status);
		}
		// 60 primeiras: não-429 (401/404 — passaram pelo rate limiter)
		expect(statuses.slice(0, 60)).not.toContain(429);
		// 61ª: 429 com JSON padrão
		expect(statuses[60]).toBe(429);
		const body = (await (
			await app.request(`/v1/admin/tenants/${UUID}/export`, {
				method: "POST",
				headers: { "x-forwarded-for": "203.0.113.9" },
			})
		).json()) as { error: string };
		expect(body.error).toBeTruthy();
	});

	it("GET não conta (mesmo IP, outra rota GET segue normal)", async () => {
		for (let i = 0; i < 5; i++) {
			await app.request(`/v1/admin/tenants/${UUID}/export`, {
				method: "POST",
				headers: { "x-forwarded-for": "198.51.100.7" },
			});
		}
		// 61 GETs do mesmo IP — nenhum 429 (GET é isento)
		for (let i = 0; i < 61; i++) {
			const res = await app.request(`/v1/admin/tenants/${UUID}/export`, {
				headers: { "x-forwarded-for": "198.51.100.7" },
			});
			expect(res.status).not.toBe(429);
		}
	});

	it("IP diferente tem contador próprio", async () => {
		for (let i = 0; i < 61; i++) {
			await app.request(`/v1/admin/tenants/${UUID}/export`, {
				method: "POST",
				headers: { "x-forwarded-for": "192.0.2.1" },
			});
		}
		const other = await app.request(`/v1/admin/tenants/${UUID}/export`, {
			method: "POST",
			headers: { "x-forwarded-for": "192.0.2.2" },
		});
		expect(other.status).not.toBe(429);
	});
});
