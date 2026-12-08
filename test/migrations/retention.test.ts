/**
 * 0044 — migration de retenção: tabela + coluna + RLS FORCE (RF-R1/AC1).
 * Roda o SQL real sobre tabelas TEMPORÁRIAS (mesma conexão) p/ idempotência,
 * e confere o catálogo da base de teste (migrada pelo setup do CI/local).
 */
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const DATABASE_URL =
	process.env.TEST_DATABASE_URL ??
	"postgres://postgres:***@localhost:5433/minha_agenda_dev";
// max 1: tabelas temporárias só existem na mesma conexão
const sql = postgres(DATABASE_URL, { max: 1 });

const migration = fs.readFileSync(
	path.resolve("drizzle", "0044_retention.sql"),
	"utf8",
);

afterEach(async () => {
	await sql`DROP TABLE IF EXISTS pg_temp.retention_notices`;
	await sql`DROP TABLE IF EXISTS pg_temp.users`;
	await sql`DROP TABLE IF EXISTS pg_temp.businesses`;
});

afterAll(async () => {
	await sql.end();
});

describe("0044 — SQL da migration (pg_temp)", () => {
	it("aplica 2× sem erro; coluna nasce com default false", async () => {
		await sql`CREATE TEMP TABLE businesses (id uuid PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`;
		await sql`CREATE TEMP TABLE users (id uuid PRIMARY KEY, business_id uuid NOT NULL REFERENCES businesses(id), created_at timestamptz NOT NULL DEFAULT now())`;
		await sql.unsafe(migration);
		await sql.unsafe(migration); // idempotente
		// information_schema não lista pg_temp: catálogo direto
		const col = await sql`SELECT attname FROM pg_attribute
			WHERE attrelid = 'pg_temp.users'::regclass AND attname = 'retention_opt_in'
			AND NOT attisdropped`;
		expect(col).toHaveLength(1);
		const [d] =
			await sql`SELECT pg_get_expr(adbin, adrelid) AS def FROM pg_attrdef
			WHERE adrelid = 'pg_temp.users'::regclass AND adnum = (
				SELECT attnum FROM pg_attribute
				WHERE attrelid = 'pg_temp.users'::regclass AND attname = 'retention_opt_in')`;
		expect((d as { def: string }).def).toBe("false");
	});
});

describe("0044 — catálogo da base de teste (real)", () => {
	it("retention_notices: RLS ENABLE+FORCE, zero policies, PK composta", async () => {
		const [t] = await sql`SELECT relrowsecurity, relforcerowsecurity
			FROM pg_class WHERE relname = 'retention_notices'`;
		expect(t).toMatchObject({
			relrowsecurity: true,
			relforcerowsecurity: true,
		});
		const policies = await sql`SELECT * FROM pg_policies
			WHERE tablename = 'retention_notices'`;
		expect(policies).toHaveLength(0);
		const pk =
			await sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
			WHERE conrelid = 'retention_notices'::regclass AND contype = 'p'`;
		expect((pk[0] as { def: string }).def).toBe(
			"PRIMARY KEY (business_id, kind, ref, step)",
		);
	});

	it("users.retention_opt_in boolean NOT NULL default false", async () => {
		const [c] = await sql`SELECT data_type, is_nullable, column_default
			FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'users'
				AND column_name = 'retention_opt_in'`;
		expect(c).toMatchObject({
			data_type: "boolean",
			is_nullable: "NO",
			column_default: "false",
		});
	});
});
