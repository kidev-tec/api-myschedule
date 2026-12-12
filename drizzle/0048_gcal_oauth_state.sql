-- 0048_gcal_oauth_state — SEC-01 (SPEC-gcal-oauth-state v1.0.0, card t_804a8383).
-- OAuth GCAL: state passa a ser aleatório de uso único com TTL, vinculado ao
-- usuário (sha256 do state como PK — vazamento do banco não permite forjar).
-- Antes: state=<firebaseUid> no callback público → forja/CSRF/replay.
-- Aditiva e idempotente (CREATE TABLE IF NOT EXISTS + ALTER ... RLS re-executável).
CREATE TABLE IF NOT EXISTS "gcal_oauth_states" (
	"state_hash" text PRIMARY KEY,
	"user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
	"expires_at" timestamptz NOT NULL,
	"used_at" timestamptz,
	"created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "gcal_oauth_states_expires_idx" ON "gcal_oauth_states" ("expires_at");
ALTER TABLE "gcal_oauth_states" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "gcal_oauth_states" FORCE ROW LEVEL SECURITY;
COMMENT ON TABLE "gcal_oauth_states" IS 'SEC-01: state OAuth GCAL de uso único — hash sha256, TTL 10 min, vinculado ao usuário; secret de curta duração, descartável';
