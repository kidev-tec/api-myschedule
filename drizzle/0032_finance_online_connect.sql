-- 0032: recebimento online — conectar conta Asaas já existente
-- (.planning/financas/SPEC-F5-CHECKOUT.md §10). Idempotente.
--
-- asaas_sub_mode: 'subaccount' (conta criada pelo Agenva) | 'connected'
-- (conta do profissional, conectada pela chave de API "Agenva" dele).
-- asaas_sub_webhook_id: webhook do Agenva na conta conectada (removido ao
-- desconectar).

ALTER TABLE businesses ADD COLUMN IF NOT EXISTS asaas_sub_mode varchar(20)
  NOT NULL DEFAULT 'subaccount'
  CHECK (asaas_sub_mode IN ('subaccount', 'connected'));
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS asaas_sub_webhook_id varchar(64);
