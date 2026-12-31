-- Phase 11 B10 (PHASE11_CONTRACT §8.6, GAPS P9-B2): target shortfall notices, once per target and period.
-- A row is written in the same transaction as the outbox row of its notification: a crash neither loses nor doubles a
-- notice. No figures are stored here. Rows go with their period and with the organization.

CREATE TABLE IF NOT EXISTS "target_shortfall_notices" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE,
    "period_id" UUID NOT NULL,
    "subject_kind" TEXT NOT NULL,
    "subject_id" UUID NOT NULL,
    "type_code" TEXT NOT NULL,
    "recipient_user_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "target_shortfall_notices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "target_shortfall_notices_kind_chk" CHECK ("subject_kind" IN ('NODE', 'USER'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "target_shortfall_notices_once_key"
  ON "target_shortfall_notices" ("tenant_id", "period_id", "subject_kind", "subject_id", "type_code", "recipient_user_id");
CREATE INDEX IF NOT EXISTS "target_shortfall_notices_tenant_id_recipient_user_id_idx"
  ON "target_shortfall_notices" ("tenant_id", "recipient_user_id");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'target_shortfall_notices_period_fk') THEN
    ALTER TABLE "target_shortfall_notices" ADD CONSTRAINT "target_shortfall_notices_period_fk"
      FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id") ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'target_shortfall_notices_recipient_fk') THEN
    ALTER TABLE "target_shortfall_notices" ADD CONSTRAINT "target_shortfall_notices_recipient_fk"
      FOREIGN KEY ("tenant_id", "recipient_user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE;
  END IF;
END
$$;
ALTER TABLE "target_shortfall_notices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "target_shortfall_notices" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "target_shortfall_notices";
CREATE POLICY tenant_isolation_policy ON "target_shortfall_notices"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "target_shortfall_notices" TO beatplan_app;

-- the organization day whose 08:00 look is done (insights.facts step `shortfall`)
ALTER TABLE "kpi_fact_state" ADD COLUMN IF NOT EXISTS "shortfall_day" DATE;
ALTER TABLE "kpi_fact_state" ADD COLUMN IF NOT EXISTS "shortfall_after" TEXT;

-- B10 review: the manager's notice names the person or node (`name`, optional; empty in the owner's own notice). Only the
-- default texts as seeded are changed; a text an administrator has edited stays as it is. PUSH texts stay without names.
UPDATE "notification_template_catalogue" SET "variables" = ARRAY['metric', 'achieved', 'target', 'name']::TEXT[]
 WHERE "template_key" = 'target.shortfall' AND NOT ('name' = ANY ("variables"));
UPDATE "notification_templates" SET "body" = '{{name}} ' || "body", "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'target.shortfall' AND "channel" = 'IN_APP' AND ("locale", "body") IN (
   ('en', '{{metric}}: {{achieved}} of {{target}} so far'),
   ('hi', '{{metric}}: अब तक {{target}} में से {{achieved}}'),
   ('mr', '{{metric}}: आतापर्यंत {{target}} पैकी {{achieved}}'));
