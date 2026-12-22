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

-- ───────────── M13: core workflows the code cannot run (customized task / expense_claim versions) ─────────────
-- An organization that published its own expense_claim version keeps it only when it still carries the actions the
-- code runs by name (submit, withdraw, approve, reject, mark_paid). Otherwise the current Sumago default (STANDARD
-- template) is published as its next version (the customized one stays in the history) and a NOTICE names the
-- organization. Records in a state the published definition no longer has are moved to the equivalent state
-- (claims RETURNED → DRAFT, EXPORTED → PAID; tasks RETURNED → IN_PROGRESS), anything else is reported. Re-runnable
-- (owner only; scripts/upgrade-check.mjs calls it again for the customized scenario).
CREATE FUNCTION phase9_core_workflow_guard() RETURNS INTEGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
  def JSONB;
  lbl JSONB;
  v INTEGER;
BEGIN
  ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "expense_claims" NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "tasks" NO FORCE ROW LEVEL SECURITY;
  SELECT e -> 'definition', e -> 'labels' INTO def, lbl
    FROM "tenant_templates" tt, jsonb_array_elements(tt."bundle" -> 'workflows') e
   WHERE tt."key" = 'STANDARD' AND e ->> 'key' = 'expense_claim';
  FOR r IN
    SELECT d."id", d."tenant_id", t."tenant_code", d."definition"
      FROM "workflow_definitions" d JOIN "tenants" t ON t."id" = d."tenant_id"
     WHERE d."key" = 'expense_claim' AND d."is_published"
       AND EXISTS (SELECT 1 FROM unnest(ARRAY['submit', 'withdraw', 'approve', 'reject', 'mark_paid']) a(action)
                    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."definition" -> 'transitions') x
                                       WHERE x ->> 'action' = a.action))
  LOOP
    IF def IS NULL THEN
      RAISE NOTICE 'expense_claim workflow of % lacks required actions (no STANDARD default to publish)', r."tenant_code";
      CONTINUE;
    END IF;
    UPDATE "workflow_definitions" SET "is_published" = false WHERE "id" = r."id";
    SELECT max("version") + 1 INTO v FROM "workflow_definitions" WHERE "tenant_id" = r."tenant_id" AND "key" = 'expense_claim';
    INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
    VALUES (gen_random_uuid(), r."tenant_id", 'expense_claim', v, true, def, lbl,
            'Phase 9 review M13: the customized version lacked actions the expense module runs (kept in the history)');
    RAISE NOTICE 'expense_claim workflow of % replaced by the default (v%)', r."tenant_code", v;
    n := n + 1;
  END LOOP;
  -- records in states the published definition does not have
  UPDATE "expense_claims" c
     SET "status" = CASE c."status" WHEN 'RETURNED' THEN 'DRAFT' WHEN 'EXPORTED' THEN 'PAID' END,
         "workflow_version" = d."version"
    FROM "workflow_definitions" d
   WHERE d."tenant_id" = c."tenant_id" AND d."key" = 'expense_claim' AND d."is_published"
     AND c."status" IN ('RETURNED', 'EXPORTED')
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."definition" -> 'states') s WHERE s ->> 'code' = c."status");
  UPDATE "tasks" k
     SET "status" = 'IN_PROGRESS', "workflow_version" = d."version"
    FROM "workflow_definitions" d
   WHERE d."tenant_id" = k."tenant_id" AND d."key" = 'task' AND d."is_published" AND k."status" = 'RETURNED'
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."definition" -> 'states') s WHERE s ->> 'code' = 'RETURNED');
  FOR r IN
    SELECT 'expense_claim' AS key, c."status", count(*) AS n FROM "expense_claims" c
      JOIN "workflow_definitions" d ON d."tenant_id" = c."tenant_id" AND d."key" = 'expense_claim' AND d."is_published"
     WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."definition" -> 'states') s WHERE s ->> 'code' = c."status")
     GROUP BY 1, 2
    UNION ALL
    SELECT 'task', k."status", count(*) FROM "tasks" k
      JOIN "workflow_definitions" d ON d."tenant_id" = k."tenant_id" AND d."key" = 'task' AND d."is_published"
     WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."definition" -> 'states') s WHERE s ->> 'code' = k."status")
     GROUP BY 1, 2
  LOOP
    RAISE NOTICE '% records in state % unknown to the published workflow: %', r.key, r.status, r.n;
  END LOOP;
  ALTER TABLE "tasks" FORCE ROW LEVEL SECURITY;
  ALTER TABLE "expense_claims" FORCE ROW LEVEL SECURITY;
  ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION phase9_core_workflow_guard() FROM PUBLIC;
SELECT phase9_core_workflow_guard();

-- ───────────── M16: leave year end re-balanced by later postings to a closed year ─────────────
ALTER TABLE "leave_balances" ADD COLUMN "closed_at" TIMESTAMPTZ(3);
ALTER TABLE "leave_balances" NO FORCE ROW LEVEL SECURITY;
UPDATE "leave_balances" b SET "closed_at" = CURRENT_TIMESTAMP
 WHERE EXISTS (SELECT 1 FROM "leave_accruals" a
                WHERE a."tenant_id" = b."tenant_id" AND a."user_id" = b."user_id" AND a."type_code" = b."type_code"
                  AND a."period_key" = 'YEAR_END:' || b."year")
    OR EXISTS (SELECT 1 FROM "leave_balances" n
                WHERE n."tenant_id" = b."tenant_id" AND n."user_id" = b."user_id" AND n."type_code" = b."type_code"
                  AND n."year" > b."year");
ALTER TABLE "leave_balances" FORCE ROW LEVEL SECURITY;

-- ───────────── L3: orphan files removed after (policy data) ─────────────
-- generated: npx tsx scripts/gen-phase9-sql.ts --part policy --paths files.orphanDays
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('files.orphanDays', 'files', 'number', ARRAY[]::TEXT[], 1, 90, true, 'days', '7'::jsonb, '{"en":"Files attached to no record are removed after"}'::jsonb, NULL, true, 830, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────── web ask: default task due time (policy data) ─────────────
-- generated: npx tsx scripts/gen-phase9-sql.ts --part policy --paths task.defaultDueTime
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('task.defaultDueTime', 'task', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"18:00"'::jsonb, '{"en":"New tasks are due by default at (next day)"}'::jsonb, NULL, true, 840, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
