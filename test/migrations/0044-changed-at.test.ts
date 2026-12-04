/**
 * 0044 — carimbo subscription_status_changed_at (SPEC-metrics-dashboard
 * ADR-M4/RF-02). Roda o SQL real da migration sobre uma tabela TEMPORÁRIA
 * businesses (pg_temp vem antes de public no search_path), sem tocar nos
 * dados do banco de teste — padrão do pilot-migration.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";
// max 1: a tabela temporária só existe na mesma conexão
const sql = postgres(DATABASE_URL, { max: 1 });

const migration = (name: string) =>
	fs.readFileSync(path.resolve("drizzle", name), "utf8");

afterEach(async () => {
	await sql`DROP TABLE IF EXISTS pg_temp.businesses`;
});

afterAll(async () => {
	await sql.end();
});

describe("0044 — migration carimbo de transição", () => {
	it("adiciona a coluna; idempotente (re-run sem erro)", async () => {
		await sql`CREATE TEMP TABLE businesses (id text PRIMARY KEY, subscription_status varchar(20))`;
		await sql`INSERT INTO pg_temp.businesses VALUES ('a', 'active')`;
		await sql.unsafe(migration("0044_subscription_status_changed_at.sql"));
		// information_schema não lista pg_temp — prova direta: a coluna existe
		// (e é NULL, sem default) e o INSERT não a exige.
		const rows = await sql`
			SELECT subscription_status_changed_at FROM pg_temp.businesses LIMIT 1`;
		expect(rows[0]!.subscription_status_changed_at).toBeNull();
		// 2x sem erro (regra da casa: migrations idempotentes)
		await sql.unsafe(migration("0044_subscription_status_changed_at.sql"));
		expect(true).toBe(true);
	});
});
