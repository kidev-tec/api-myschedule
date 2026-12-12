-- 0044_clients_sem_cpf_lgpd — RF-S1 (SPEC-seguranca-lgpd v1.0.0, ADR-1).
-- CPF do cliente REMOVIDO do MVP: minimização (LGPD art.6º III). Nenhum fluxo
-- busca por CPF; a coluna só acumulava dado sensível sem finalidade.
-- Idempotente: DROP COLUMN IF EXISTS + COMMENT ON (re-executável).

ALTER TABLE "clients" DROP COLUMN IF EXISTS "cpf";

-- Marcação LGPD (art.37) nas colunas PII restantes de clients:
COMMENT ON COLUMN "clients"."phone_e164" IS 'PII LGPD: telefone do cliente — finalidade agenda/contato; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."email" IS 'PII LGPD: e-mail do cliente — finalidade agenda/contato; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."birthday" IS 'PII LGPD: data de nascimento — finalidade agenda; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."notes" IS 'PII LGPD: anotações do prestador sobre o cliente — finalidade agenda; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_zip" IS 'PII LGPD: CEP — finalidade deslocamento/atendimento; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_street" IS 'PII LGPD: logradouro — finalidade atendimento; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_number" IS 'PII LGPD: número — finalidade atendimento; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_complement" IS 'PII LGPD: complemento — finalidade atendimento; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_district" IS 'PII LGPD: bairro — finalidade atendimento; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_city" IS 'PII LGPD: cidade — finalidade atendimento; base legal contrato (art.7º V)';
COMMENT ON COLUMN "clients"."address_state" IS 'PII LGPD: UF — finalidade atendimento; base legal contrato (art.7º V)';
