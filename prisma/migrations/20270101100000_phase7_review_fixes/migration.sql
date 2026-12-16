-- Phase 7 review fixes (PHASE7_CONTRACT §11.8, 2026-12-16)

-- Security L7 / review L6: the uploader stays in created_by; the committer is recorded separately.
ALTER TABLE "import_jobs" ADD COLUMN "committed_by" UUID;

-- Review M4: customer codes are unique per organization ignoring case and surrounding spaces (soft-deleted rows
-- included, as the exact unique key always did). Replaces the non-unique normalized index.
DROP INDEX IF EXISTS "customers_code_norm_idx";
CREATE UNIQUE INDEX "customers_code_norm_key" ON "customers"("tenant_id", upper(btrim("code")));


-- Review M12: GPS evidence of the transition that closes a visit (DONE / MISSED / …)
ALTER TABLE "visits" ADD COLUMN "check_out_at" TIMESTAMPTZ(3), ADD COLUMN "check_out_lat" DOUBLE PRECISION,
  ADD COLUMN "check_out_lng" DOUBLE PRECISION;

-- Review M15: the beat code pattern is an organization setting (default = the former hard-coded BEAT-{SEQ:4})
ALTER TABLE "org_settings" ADD COLUMN "beat_code" JSONB NOT NULL DEFAULT '{}';
UPDATE "org_settings" SET "beat_code" = '{"enabled": true, "pattern": "{PREFIX}-{SEQ:4}", "prefix": "BEAT", "reset": "NEVER"}'::jsonb;

-- Review M13: weekly offs effective-dated; default-calendar history (past days keep their answer)
ALTER TABLE "weekly_offs" ADD COLUMN "effective_from" DATE NOT NULL DEFAULT '1900-01-01', ADD COLUMN "effective_to" DATE;
DROP INDEX "weekly_offs_tenant_id_calendar_id_weekday_key";
CREATE UNIQUE INDEX "weekly_offs_tenant_id_calendar_id_weekday_effective_from_key"
  ON "weekly_offs"("tenant_id", "calendar_id", "weekday", "effective_from");
ALTER TABLE "weekly_offs" ADD CONSTRAINT "weekly_offs_period_chk"
  CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from" - 1);

CREATE TABLE "default_calendar_periods" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "calendar_id" UUID NOT NULL,
  "effective_from" DATE NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "default_calendar_periods_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "default_calendar_periods_tenant_id_effective_from_key"
  ON "default_calendar_periods"("tenant_id", "effective_from");
ALTER TABLE "default_calendar_periods"
  ADD CONSTRAINT "default_calendar_periods_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "default_calendar_periods_calendar_fk" FOREIGN KEY ("tenant_id", "calendar_id")
    REFERENCES "calendars"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "default_calendar_periods" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "default_calendar_periods" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "default_calendar_periods"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON "default_calendar_periods" TO beatplan_app;
INSERT INTO "default_calendar_periods" ("tenant_id", "calendar_id", "effective_from")
SELECT c.tenant_id, c.id, DATE '1900-01-01' FROM "calendars" c WHERE c.is_default AND c.deleted_at IS NULL
ON CONFLICT DO NOTHING;

-- Security L8: trigram indexes for the contains-search of the customer and beat lists (ILIKE '%…%')
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS "customers_name_trgm_idx" ON "customers" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "customers_code_trgm_idx" ON "customers" USING gin ("code" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "customers_phone_trgm_idx" ON "customers" USING gin ("phone" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "customers_city_trgm_idx" ON "customers" USING gin ("city" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "beats_name_trgm_idx" ON "beats" USING gin ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "beats_code_trgm_idx" ON "beats" USING gin ("code" gin_trgm_ops);

-- ───────────────────────────── terminology: tax_id term (customer tax identifier, e.g. "GSTIN") ─────────────────────────────
INSERT INTO "terminology_terms" ("key", "labels", "group_key", "sort_order") VALUES
  ('tax_id', '{"en":"Tax ID","hi":"टैक्स आईडी","mr":"कर क्रमांक"}'::jsonb, 'field', 240)
ON CONFLICT ("key") DO NOTHING;
