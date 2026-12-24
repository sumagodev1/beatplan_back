-- Phase 10 step N.5 (PHASE10_CONTRACT §7.4, module B4): field-work rules.
-- 1. "Start field work" (S04-457): attendance day column + event kind FIELD_WORK_STARTED (kind is free text).
ALTER TABLE "attendance_days" ADD COLUMN IF NOT EXISTS "field_work_started_at" TIMESTAMPTZ(3);
ALTER TABLE "attendance_events" DROP CONSTRAINT IF EXISTS "attendance_events_kind_check";
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_kind_check" CHECK ("kind" IN ('CHECK_IN', 'CHECK_OUT',
  'BREAK_START', 'BREAK_END', 'AUTO_CHECKOUT', 'CORRECTION_APPLIED', 'STATUS_RECOMPUTED', 'DAY_CLOSED', 'LEAVE_APPLIED',
  'LEAVE_REMOVED', 'FIELD_WORK_STARTED'));

-- 2. Tracking batch receipts (D-9): one row per accepted GPS batch with the phone's own drop count and provider,
--    shown in tracking compliance. Never updated; deleted only by the raw-retention job step (gps.rawRetentionDays);
--    tenant isolated (FORCE RLS).
CREATE TABLE IF NOT EXISTS "tracking_batches" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "batch_id" UUID NOT NULL,
  "device_id" UUID,
  "received" INTEGER NOT NULL,
  "stored" INTEGER NOT NULL,
  "dropped_on_device" INTEGER,
  "provider" TEXT,
  "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "tracking_batches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tracking_batches_dropped_check" CHECK ("dropped_on_device" IS NULL OR "dropped_on_device" >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS "tracking_batches_tenant_id_batch_id_key" ON "tracking_batches"("tenant_id", "batch_id");
CREATE INDEX IF NOT EXISTS "tracking_batches_tenant_id_user_id_received_at_idx" ON "tracking_batches"("tenant_id", "user_id", "received_at");
DO $$ BEGIN
  ALTER TABLE "tracking_batches" ADD CONSTRAINT "tracking_batches_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE "tracking_batches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tracking_batches" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "tracking_batches";
CREATE POLICY tenant_isolation_policy ON "tracking_batches"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, DELETE ON "tracking_batches" TO beatplan_app;
REVOKE UPDATE ON "tracking_batches" FROM beatplan_app;

-- 3. Plannable INSTRUCTION issues (D-13, P8-D5 second half): plan item link + issue_type metadata `plannable`.
ALTER TABLE "plan_items" ADD COLUMN IF NOT EXISTS "origin_issue_id" UUID;
CREATE INDEX IF NOT EXISTS "plan_items_tenant_id_origin_issue_id_idx" ON "plan_items"("tenant_id", "origin_issue_id");
-- default INSTRUCTION type becomes plannable only where an organization never set the key itself
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
UPDATE "master_values" v
   SET "metadata" = COALESCE(v."metadata", '{}'::jsonb) || '{"plannable":true}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l
 WHERE l."id" = v."list_id" AND l."key" = 'issue_type' AND v."code" = 'INSTRUCTION' AND v."is_system"
   AND NOT (COALESCE(v."metadata", '{}'::jsonb) ? 'plannable');
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
