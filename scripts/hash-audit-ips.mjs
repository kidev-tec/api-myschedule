#!/usr/bin/env node
/**
 * RF-S2 (SPEC-seguranca-lgpd) — converte admin_audit_log.ip existente
 * (plaintext) em hash SHA-256(ip + IP_HASH_SALT) 16 hex, one-way.
 *
 * Por que script e não migration SQL:
 * 1. O trigger append-only (0033) rejeita UPDATE — precisa desativar e
 *    recriar dentro de uma transação.
 * 2. O salt NUNCA vai para arquivo SQL commitado (vira segredo no git);
 *    aqui ele entra como PARÂMETRO da query.
 * 3. Determinístico: usa exatamente a mesma hashIp de src/domain/hash-ip.ts.
 *
 * PRÉ-REQUISITO (inegociável): dump de backup do dia já tirado
 * (cron PLAN-devops §6) — a conversão é irreversível.
 *
 * Uso: set -a && source .env && set +a && node scripts/hash-audit-ips.mjs
 * Roda em staging primeiro (AC do card release).
 */
import { createHash } from "node:crypto";
import pg from "pg";

const salt = process.env.IP_HASH_SALT;
if (!salt) {
	console.error("IP_HASH_SALT ausente — configure antes de converter.");
	process.exit(1);
}

const hashIp = (ip) =>
	ip === ""
		? ""
		: createHash("sha256").update(ip + salt).digest("hex").slice(0, 16);

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const { rows } = await client.query(
	"SELECT id, ip FROM admin_audit_log WHERE ip !~ '^[0-9a-f]{16}$'",
);
console.log(`linhas para converter: ${rows.length}`);

if (rows.length > 0) {
	await client.query("BEGIN");
	await client.query(
		"ALTER TABLE admin_audit_log DISABLE TRIGGER admin_audit_log_append_only",
	);
	try {
		for (const r of rows) {
			await client.query(
				"UPDATE admin_audit_log SET ip = $2 WHERE id = $1",
				[r.id, hashIp(r.ip)],
			);
		}
		await client.query(
			"ALTER TABLE admin_audit_log ENABLE TRIGGER admin_audit_log_append_only",
		);
		await client.query("COMMIT");
		console.log(`convertidas: ${rows.length} (one-way — dump prévio exigido)`);
	} catch (e) {
		await client.query("ROLLBACK");
		console.error(`falhou (rollback): ${e.message}`);
		process.exitCode = 1;
	}
}
await client.end();
