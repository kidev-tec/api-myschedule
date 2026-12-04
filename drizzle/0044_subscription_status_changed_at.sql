-- 0044: carimbo da última transição de subscription_status
-- (SPEC-metrics-dashboard, ADR-M4). O churn mensal precisa saber QUANDO o
-- status mudou; antes disto só existia o estado atual. Backfill NULL =
-- histórico desconhecido (honesto — contagens de churn só valem pós-deploy).
-- Aditiva e idempotente.

ALTER TABLE "businesses"
	ADD COLUMN IF NOT EXISTS "subscription_status_changed_at" timestamptz;
