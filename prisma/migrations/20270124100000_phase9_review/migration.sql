-- Phase 9 review fixes (PHASE9_CODE_REVIEW_BACK.md, PHASE9_SECURITY_AUDIT.md; PHASE9_CONTRACT §11.12)

-- ───────────── M8: GPS dedupe on the phone's raw timestamp ─────────────
ALTER TABLE "location_samples" ADD COLUMN "client_recorded_at" TIMESTAMPTZ(3);
UPDATE "location_samples" SET "client_recorded_at" = "recorded_at" WHERE "client_recorded_at" IS NULL;
CREATE UNIQUE INDEX "location_samples_user_client_key"
  ON "location_samples"("tenant_id", "user_id", "recorded_on", "client_recorded_at");

-- ───────────── M9: (employee, day) summaries to recompute after a late upload ─────────────
CREATE TABLE "location_summary_dirty" (
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "location_summary_dirty_pkey" PRIMARY KEY ("tenant_id", "user_id", "date")
);
ALTER TABLE "location_summary_dirty" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "location_summary_dirty" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "location_summary_dirty"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, DELETE ON "location_summary_dirty" TO beatplan_app;

-- ───────────── SEC9-L4: partitions are never dropped younger than 395 days ─────────────
CREATE OR REPLACE FUNCTION drop_location_partitions_before(p_before DATE)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
  -- longest possible retention (365 days) + one month: a later date from the caller is clamped
  lim DATE := LEAST(p_before, (CURRENT_DATE - 395));
BEGIN
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'location_samples'::regclass AND c.relname ~ '^location_samples_p[0-9]{6}$' LOOP
    IF (to_date(substr(r.relname, 19), 'YYYYMM') + INTERVAL '1 month')::date <= lim THEN
      EXECUTE format('DROP TABLE %I', r.relname);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION drop_location_partitions_before(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION drop_location_partitions_before(DATE) TO beatplan_app;

-- ───────────── M15: SLA reminder instant + due-work indexes ─────────────
ALTER TABLE "sla_timers" ADD COLUMN "remind_at" TIMESTAMPTZ(3);
UPDATE "sla_timers" SET "remind_at" = "started_at" + ("due_at" - "started_at") / 2 WHERE "remind_at" IS NULL;
CREATE INDEX "sla_timers_tenant_id_stopped_at_due_at_idx" ON "sla_timers"("tenant_id", "stopped_at", "due_at");
CREATE INDEX "sla_timers_tenant_id_stopped_at_remind_at_idx" ON "sla_timers"("tenant_id", "stopped_at", "remind_at");

-- ───────────── M18: tasks pull — tasks reassigned away from me ─────────────
CREATE INDEX "task_history_reassigned_from_idx" ON "task_history"("tenant_id", ((data ->> 'fromUserId')))
  WHERE "kind" = 'REASSIGNED';

-- ───────────── web L5: carry-forward record version (optimistic concurrency of the reassign) ─────────────
ALTER TABLE "carry_forward_records" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
CREATE FUNCTION carry_forward_records_bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER carry_forward_records_version BEFORE UPDATE ON "carry_forward_records"
  FOR EACH ROW EXECUTE FUNCTION carry_forward_records_bump_version();

-- ───────────── M4: visit evidence / duration actions (policy data) ─────────────
-- generated: npx tsx scripts/gen-phase9-sql.ts --part policy --paths visit.evidenceMissingAction,visit.shortDurationAction
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('visit.evidenceMissingAction', 'visit', 'select', ARRAY['BLOCK', 'FLAG']::TEXT[], NULL, NULL, false, NULL, '"BLOCK"'::jsonb, '{"en":"Missing photo / signature on completion"}'::jsonb, NULL, false, 800, true, CURRENT_TIMESTAMP),
  ('visit.shortDurationAction', 'visit', 'select', ARRAY['BLOCK', 'FLAG']::TEXT[], NULL, NULL, false, NULL, '"BLOCK"'::jsonb, '{"en":"Visit shorter than the minimum duration"}'::jsonb, NULL, false, 810, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────── UI M5: approving above the claimed amount (policy data) ─────────────
-- generated: npx tsx scripts/gen-phase9-sql.ts --part policy --paths expense.approveAboveClaimed
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('expense.approveAboveClaimed', 'expense', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Approver may approve more than the claimed amount"}'::jsonb, NULL, true, 820, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
