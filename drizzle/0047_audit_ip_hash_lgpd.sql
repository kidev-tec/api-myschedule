-- 0045_audit_ip_hash_lgpd — RF-S2 (SPEC-seguranca-lgpd v1.0.0, ADR-2).
-- admin_audit_log.ip passa a guardar SHA-256(ip || IP_HASH_SALT) em 16 hex
-- (one-way). A partir desta migration TODA escrita nova já grava hash
-- (src/domain/hash-ip.ts — lib única, salt NUNCA vai para SQL).
--
-- CONVERSÃO das linhas existentes: NÃO é feita aqui. O trigger append-only
-- (0033) rejeita UPDATE, e o salt não pode ficar embutido no arquivo SQL
-- (vira segredo commitado). A conversão one-way roda via script dedicado
-- `scripts/hash-audit-ips.mjs` — determinístico (mesma hashIp da lib),
-- desativa/recria o trigger em transação e exige dump de backup do dia
-- ANTES (cron PLAN-devops §6). Execução: card release (t_b14114de), em
-- staging primeiro, depois prod.
--
-- Esta migration apenas registra a mudança de semântica da coluna:

COMMENT ON COLUMN "admin_audit_log"."ip" IS 'LGPD/Marco Civil art.15: SHA-256(ip + IP_HASH_SALT) 16 hex — one-way, nunca IP legível. Conversão das linhas pré-existentes via scripts/hash-audit-ips.mjs (dump prévio obrigatório)';
