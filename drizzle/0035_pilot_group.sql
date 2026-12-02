-- 0035 (era 0029; renumerada para não colidir com 0029_finance_goals) — fim da gratuidade (SPEC v1.0.0, ADR-2/ADR-3)
-- Toda a base atual em 'trial' vira 'pilot' (grupo piloto: acesso total,
-- sem cobrança). Default do column muda para 'incomplete' (novo usuário).
-- Idempotente: UPDATE sem cláusula de guarda e ALTER de default.
ALTER TABLE businesses ALTER COLUMN subscription_status SET DEFAULT 'incomplete';
UPDATE businesses SET subscription_status = 'pilot' WHERE subscription_status = 'trial';
