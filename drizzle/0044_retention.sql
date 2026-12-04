-- 0044: retenção (SPEC-retencao v1.0.0, RF-R1).
-- retention_notices = carimbo de idempotência (insert antes de enviar, padrão
-- billing_notices). users.retention_opt_in = consentimento LGPD (default FALSE).
-- Idempotente. RLS fail-closed: ENABLE + FORCE sem policies (regra da casa, 0008).
CREATE TABLE IF NOT EXISTS "retention_notices" (
  "business_id" uuid NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "kind" varchar(12) NOT NULL,
  "ref" varchar(10) NOT NULL,
  "step" integer NOT NULL,
  "sent_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("business_id", "kind", "ref", "step")
);
ALTER TABLE "retention_notices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "retention_notices" FORCE ROW LEVEL SECURITY;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "retention_opt_in" boolean NOT NULL DEFAULT false;
