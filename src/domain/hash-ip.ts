/**
 * RF-S2 (SPEC-seguranca-lgpd) — IP com hash.
 *
 * O admin_audit_log nunca guarda IP legível: grava SHA-256(ip + salt)
 * truncado em 16 hex (one-way, art.6º IV LGPD / Marco Civil art.15).
 * Salt vem de IP_HASH_SALT; sem salt o hash ainda é one-way, mas a env é
 * obrigatória em staging/prod (ver .env.example e docs/SEGURANCA.md).
 *
 * Import no TOPO do arquivo (Turbopack): node:crypto é builtin —
 * import dinâmico quebra o bundle; import estático único aqui.
 */

import { createHash } from "node:crypto";

/** IP vazio → '' (coluna NOT NULL; 'local' vira hash como qualquer outro). */
export function hashIp(ip: string): string {
	if (ip === "") return "";
	const salt = process.env.IP_HASH_SALT ?? "";
	return createHash("sha256")
		.update(ip + salt)
		.digest("hex")
		.slice(0, 16);
}
