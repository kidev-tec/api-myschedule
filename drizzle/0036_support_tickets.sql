-- 0036: sistema de chamados (SPEC-tickets-mvp RF-01).
-- support_tickets + support_ticket_messages, RLS fail-closed (regra 0008:
-- toda tabela public tem RLS + FORCE; acesso só via API superuser).

CREATE TABLE IF NOT EXISTS "support_tickets" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "protocol_number" varchar(20) NOT NULL,
  "business_id" uuid NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "subject" varchar(140) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'open',
  "created_by_user_id" uuid NOT NULL REFERENCES "users"("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "support_tickets_status_check" CHECK
    ("status" IN ('open', 'in_progress', 'resolved', 'closed'))
);

-- lista do painel: filtro por status + ordem mais recente primeiro
CREATE INDEX IF NOT EXISTS "support_tickets_status_created_idx"
  ON "support_tickets" ("status", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "support_tickets_business_idx"
  ON "support_tickets" ("business_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "support_ticket_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "ticket_id" uuid NOT NULL REFERENCES "support_tickets"("id") ON DELETE CASCADE,
  "author_role" varchar(20) NOT NULL,
  "author_user_id" uuid REFERENCES "users"("id"),
  "body" varchar(2000) NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "support_ticket_messages_author_role_check" CHECK
    ("author_role" IN ('subscriber', 'staff'))
);

CREATE INDEX IF NOT EXISTS "support_ticket_messages_ticket_idx"
  ON "support_ticket_messages" ("ticket_id", "created_at", "id");

ALTER TABLE "support_tickets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "support_tickets" FORCE ROW LEVEL SECURITY;
ALTER TABLE "support_ticket_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "support_ticket_messages" FORCE ROW LEVEL SECURITY;

-- protocolo único global (SPEC-tickets-mvp v1.1.0 RF-01: AAAAMMDD-NNNNN)
CREATE UNIQUE INDEX IF NOT EXISTS "support_tickets_protocol_uq"
  ON "support_tickets" ("protocol_number");
