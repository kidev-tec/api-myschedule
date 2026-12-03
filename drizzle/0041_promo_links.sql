-- 0041: links de promoção avulsa (plano e preço próprios, criados no painel).
-- RODAR ANTES de subir a API nova. Idempotente.

CREATE TABLE IF NOT EXISTS "promo_links" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "code" varchar(12) NOT NULL UNIQUE,
  "name" varchar(80) NOT NULL,
  "message" varchar(120) NOT NULL,
  "plan" varchar(10) NOT NULL CHECK ("plan" IN ('monthly', 'annual')),
  "price_cents" integer NOT NULL CHECK ("price_cents" >= 500),
  -- só mensal; NULL = o preço não acaba
  "monthly_cycles" integer CHECK ("monthly_cycles" BETWEEN 1 AND 36),
  -- só anual
  "allow_installments" boolean NOT NULL DEFAULT false,
  -- vazio = qualquer pessoa com o link
  "emails" jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- NULL = sem limite de assinaturas pagas
  "max_paid" integer CHECK ("max_paid" >= 1),
  "starts_at" timestamptz NOT NULL,
  "ends_at" timestamptz,
  "enabled" boolean NOT NULL DEFAULT false,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "promo_links_dates_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at")
);

CREATE TABLE IF NOT EXISTS "promo_link_uses" (
  "link_id" uuid NOT NULL REFERENCES "promo_links"("id") ON DELETE CASCADE,
  "business_id" uuid NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "opened_at" timestamptz NOT NULL DEFAULT now(),
  "checkout_at" timestamptz,
  "paid_at" timestamptz,
  PRIMARY KEY ("link_id", "business_id")
);

-- link que originou a cobrança atual
ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "promo_link_id" uuid
  REFERENCES "promo_links"("id") ON DELETE SET NULL;

ALTER TABLE "promo_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "promo_links" FORCE ROW LEVEL SECURITY;
ALTER TABLE "promo_link_uses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "promo_link_uses" FORCE ROW LEVEL SECURITY;
