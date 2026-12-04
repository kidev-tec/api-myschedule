-- 0043: quanto tempo (em segundos) cada pagamento somou ao acesso.
-- Usado para desfazer exatamente esse tempo se o pagamento for devolvido.
-- RODAR ANTES de subir a API nova. Idempotente.
-- NULL = pagamento antigo, de antes desta coluna (a API estima)
ALTER TABLE "billing_payments" ADD COLUMN IF NOT EXISTS "added_secs" integer;
