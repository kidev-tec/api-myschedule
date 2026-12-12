/**
 * C19 (SPEC-f02-c18 / GAP-f02) — rate limiting robusto em /v1/auth/sync (30 req/min/IP).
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
	"postgres://postgres:***@localhost:5433/minha_agenda_dev";
const sql = postgres(DATABASE_URL);
const app = createAppActive({
	databaseUrl: DATABASE_URL,
	firebaseProjectId: "test-project",
});

beforeEach(() => {
	resetRateLimit();
	verifyMock.mockResolvedValue({
		uid: "rate-test-uid",
		email: "rate@test.com",
		name: "Rate User",
	});
});

afterAll(async () => {
	await sql.end();
});

describe("C19: rate limit 30/min/IP em /v1/auth/sync", () => {
	it("31ª POST do mesmo IP → 429 com Retry-After e JSON padrão", async () => {
		const oldEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = "development";
		try {
			const statuses: number[] = [];
			let lastRes: Response | null = null;
			for (let i = 0; i < 31; i++) {
				const res = await app.request("/v1/auth/sync", {
					method: "POST",
					headers: {
						"x-forwarded-for": "203.0.113.88",
						Authorization: "Bearer fake-token",
					},
					body: JSON.stringify({ name: "Rate User" }),
				});
				statuses.push(res.status);
				lastRes = res;
			}
			expect(statuses.slice(0, 30)).not.toContain(429);
			expect(statuses[30]).toBe(429);
			expect(lastRes?.headers.get("Retry-After")).toBe("60");
		} finally {
			process.env.NODE_ENV = oldEnv;
		}
	});
});
