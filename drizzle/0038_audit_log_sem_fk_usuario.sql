-- 0038: a auditoria guarda o ID de quem agiu, sem FK para users.
-- Motivo: o assinante também gera auditoria (ticket.create). A tabela é
-- append-only, então a FK impediria para sempre a exclusão da conta dele.
-- O registro continua; só deixa de exigir que o usuário ainda exista.

ALTER TABLE "admin_audit_log"
  DROP CONSTRAINT IF EXISTS "admin_audit_log_who_user_id_fkey";
