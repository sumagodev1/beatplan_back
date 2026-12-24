-- Phase 11 (PHASE11_CONTRACT §13.B7a-2, P11-K37 / K38): what a phone that was offline sends late or twice.
-- Additive and safe to run twice.

-- 1. The moment of a consent / confirmation on the phone's own clock, beside the server's time (which stays the official
--    one). NULL = not sent, or not believable (the audit entry then holds what was sent and why it was not taken).
ALTER TABLE "location_disclosure_acceptances" ADD COLUMN IF NOT EXISTS "device_accepted_at" TIMESTAMPTZ(3);
COMMENT ON COLUMN "location_disclosure_acceptances"."device_accepted_at" IS 'Clock of the phone, unverified; official time: accepted_at';
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "profile_confirmed_device_at" TIMESTAMPTZ(3);
COMMENT ON COLUMN "users"."profile_confirmed_device_at" IS 'Clock of the phone, unverified; official time: profile_confirmed_at';

-- 2. Ids the clients gave to what they sent. A row outlives the record it stands for: a repetition is recognised after
--    any time, and what was deleted or replaced in the meantime does not come back. Append-only.
CREATE TABLE IF NOT EXISTS "client_requests" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "client_id" UUID NOT NULL,
    "record_id" UUID NOT NULL,
    "content_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "client_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "client_requests_kind_check" CHECK ("kind" IN ('TASK_COMMENT', 'PROFILE_CONFIRM'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "client_requests_tenant_id_user_id_kind_client_id_key"
  ON "client_requests"("tenant_id", "user_id", "kind", "client_id");
CREATE INDEX IF NOT EXISTS "client_requests_tenant_id_record_id_idx" ON "client_requests"("tenant_id", "record_id");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_requests_user_fk') THEN
    ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_user_fk"
      FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE;
  END IF;
END
$$;
ALTER TABLE "client_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "client_requests" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "client_requests";
CREATE POLICY tenant_isolation_policy ON "client_requests"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON "client_requests" TO beatplan_app;
REVOKE UPDATE, DELETE ON "client_requests" FROM beatplan_app;
