-- 0040: planos mensal/anual, promoções e validade da assinatura.
-- Preço, mensagem e juros saem do código e passam a vir do painel.
-- RODAR ANTES de subir a API nova. Idempotente.

CREATE TABLE IF NOT EXISTS "billing_settings" (
  "id" integer PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
  "monthly_cents" integer NOT NULL CHECK ("monthly_cents" >= 500),
  "annual_cents" integer NOT NULL CHECK ("annual_cents" >= 500),
  -- nº de parcelas → acréscimo total em centésimos de % ({"12": 1250} = 12,5%)
  -- parcela fora do mapa não é oferecida
  "installment_rates" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
INSERT INTO "billing_settings" ("id", "monthly_cents", "annual_cents")
VALUES (1, 6499, 64990) ON CONFLICT ("id") DO NOTHING;

CREATE TABLE IF NOT EXISTS "billing_promotions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" varchar(80) NOT NULL,
  "message" varchar(120) NOT NULL,
  "monthly_cents" integer CHECK ("monthly_cents" >= 500),
  "annual_cents" integer CHECK ("annual_cents" >= 500),
  -- NULL = o preço mensal promocional não acaba para quem assinou
  "monthly_cycles" integer CHECK ("monthly_cycles" BETWEEN 1 AND 36),
  "starts_at" timestamptz NOT NULL,
  "ends_at" timestamptz,
  "enabled" boolean NOT NULL DEFAULT false,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "billing_promotions_price_check"
    CHECK ("monthly_cents" IS NOT NULL OR "annual_cents" IS NOT NULL),
  CONSTRAINT "billing_promotions_dates_check"
    CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at")
);
-- O preço de hoje continua valendo até alguém desligar no painel.
INSERT INTO "billing_promotions" ("id", "name", "message", "monthly_cents", "starts_at", "enabled")
VALUES ('00000000-0000-4000-8000-000000000040', 'Lançamento',
  'Preço promocional de lançamento — por tempo limitado', 2990, now(), true)
ON CONFLICT ("id") DO NOTHING;

CREATE TABLE IF NOT EXISTS "billing_payments" (
  "asaas_payment_id" varchar(64) PRIMARY KEY,
  "business_id" uuid NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "plan" varchar(10) NOT NULL CHECK ("plan" IN ('monthly', 'annual')),
  -- assinatura, parcelamento ou a própria cobrança à vista
  "ref" varchar(64) NOT NULL,
  -- 'paid' | 'overdue' | 'refunded'
  "status" varchar(12) NOT NULL CHECK ("status" IN ('paid', 'overdue', 'refunded')),
  "value_cents" integer,
  "due_date" date,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "billing_payments_business_idx"
  ON "billing_payments" ("business_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "billing_notices" (
  "business_id" uuid NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "paid_until" timestamptz NOT NULL,
  "step" integer NOT NULL,
  "sent_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("business_id", "paid_until", "step")
);

ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "plan" varchar(10);
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "paid_until" timestamptz;
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "plan_price_cents" integer;
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "plan_regular_cents" integer;
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "promo_cycles" integer;
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "annual_ref" varchar(64);
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "annual_installments" integer;

ALTER TABLE "billing_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_settings" FORCE ROW LEVEL SECURITY;
ALTER TABLE "billing_promotions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_promotions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "billing_payments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_payments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "billing_notices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "billing_notices" FORCE ROW LEVEL SECURITY;
