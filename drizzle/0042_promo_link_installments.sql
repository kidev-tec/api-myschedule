-- 0042: parcelamento próprio de cada link de promoção (só plano anual).
-- RODAR ANTES de subir a API nova. Idempotente.
-- max_installments NULL = até 12x
ALTER TABLE "promo_links" ADD COLUMN IF NOT EXISTS "max_installments" integer
  CHECK ("max_installments" BETWEEN 2 AND 12);
-- sem juros: as taxas do cartão ficam por conta do AGENVA
ALTER TABLE "promo_links" ADD COLUMN IF NOT EXISTS "interest_free" boolean NOT NULL DEFAULT false;
