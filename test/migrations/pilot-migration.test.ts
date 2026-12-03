/**
 * 0029 — grupo piloto (SPEC v1.0.0, ADR-2): toda a base atual em 'trial'
 * vira 'pilot' (acesso liberado, sem cobrança). Roda o SQL real da migration
 * sobre uma tabela TEMPORÁRIA businesses (pg_temp vem antes de public no
 * search_path), sem tocar nos dados do banco de teste.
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

async function status(): Promise<Record<string, string>> {
	const rows = await sql<
		{ id: string; subscription_status: string }[]
	>`SELECT id, subscription_status FROM pg_temp.businesses ORDER BY id`;
	return Object.fromEntries(rows.map((r) => [r.id, r.subscription_status]));
}

afterEach(async () => {
	await sql`DROP TABLE IF EXISTS pg_temp.businesses`;
});

afterAll(async () => {
	await sql.end();
});

describe("0029 — migration piloto (trial → pilot)", () => {
	it("'trial' vira 'pilot'; 'active'/'incomplete'/'canceled' não mudam; idempotente", async () => {
		await sql`CREATE TEMP TABLE businesses (id text PRIMARY KEY, subscription_status varchar(20) NOT NULL)`;
		await sql`
      INSERT INTO businesses (id, subscription_status) VALUES
        ('a-trial', 'trial'),
        ('b-trial', 'trial'),
        ('c-active', 'active'),
        ('d-incomplete', 'incomplete'),
        ('e-canceled', 'canceled')`;

		const expected = {
			"a-trial": "pilot",
			"b-trial": "pilot",
			"c-active": "active",
			"d-incomplete": "incomplete",
			"e-canceled": "canceled",
		};
		await sql.unsafe(migration("0035_pilot_group.sql"));
		expect(await status()).toEqual(expected);
		// 2x sem erro (regra da casa: migrations idempotentes)
		await sql.unsafe(migration("0035_pilot_group.sql"));
		expect(await status()).toEqual(expected);
	});
});

describe("0039 — grupo piloto antigo não vence", () => {
	it("limpa a data só de quem é 'pilot'", async () => {
		await sql`CREATE TEMP TABLE businesses (id text PRIMARY KEY, subscription_status varchar(20) NOT NULL, trial_ends_at timestamptz)`;
		await sql`
      INSERT INTO businesses VALUES
        ('a', 'pilot', '2026-01-01'), ('b', 'active', '2026-01-01')`;
		await sql.unsafe(migration("0039_pilot_sem_prazo.sql"));
		const rows =
			await sql`SELECT id FROM pg_temp.businesses WHERE trial_ends_at IS NULL`;
		expect(rows.map((r) => r.id)).toEqual(["a"]);
	});
});
