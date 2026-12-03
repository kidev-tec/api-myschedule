-- 0037: QA F3 — coluna body em support_tickets (SPEC RF-01 modela o body
-- no ticket; até aqui vivia só como 1ª mensagem seed). Backfill idempotente
-- a partir da mensagem seed existente.

ALTER TABLE "support_tickets"
  ADD COLUMN IF NOT EXISTS "body" varchar(2000) NOT NULL DEFAULT '';

UPDATE "support_tickets"
SET "body" = sub.body
FROM (
  SELECT DISTINCT ON (ticket_id) ticket_id, body
  FROM "support_ticket_messages"
  ORDER BY ticket_id, created_at, id
) AS sub
WHERE "support_tickets"."id" = sub.ticket_id
  AND "support_tickets"."body" = '';
