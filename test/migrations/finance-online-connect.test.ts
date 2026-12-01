/**
 * 0032 — conta Asaas conectada (F5, RF-F13). SQL real em transação desfeita.
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:dev@localhost:5433/minha_agenda_dev";
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
const MIGRATION = fs.readFileSync(
	path.resolve("drizzle", "0032_finance_online_connect.sql"),
	"utf8",
);

class Rollback extends Error {}

afterAll(async () => {
	await sql.end();
});

describe("RF-F13 — 0032", () => {
	it("idempotente; modo padrão subaccount; só subaccount|connected", async () => {
		await sql
			.begin(async (tx) => {
				await tx.unsafe(`ALTER TABLE businesses
          DROP COLUMN IF EXISTS asaas_sub_mode,
          DROP COLUMN IF EXISTS asaas_sub_webhook_id;`);
				await tx.unsafe(MIGRATION);
				await tx.unsafe(MIGRATION);
				const [b] = await tx<{ id: string; mode: string }[]>`
          INSERT INTO businesses (name, slug) VALUES ('Con', ${`con-${Date.now()}`})
          RETURNING id, asaas_sub_mode AS mode`;
				if (!b) throw new Error("negócio");
				expect(b.mode).toBe("subaccount");
				await tx`UPDATE businesses SET asaas_sub_mode = 'connected', asaas_sub_webhook_id = 'wh_1' WHERE id = ${b.id}`;
				await expect(
					tx.savepoint(
						(sp) =>
							sp`UPDATE businesses SET asaas_sub_mode = 'x' WHERE id = ${b.id}`,
					),
				).rejects.toThrow(/check constraint/);
				throw new Rollback();
			})
			.catch((e) => {
				if (!(e instanceof Rollback)) throw e;
			});
	});
});
