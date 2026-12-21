-- Phase 8 review fixes (docs/generated/PHASE8_CODE_REVIEW_BACK.md, PHASE8_CONTRACT §11.9).

-- ───────────────────────────── H8: indexes for weekly generation (last visit / last planned per customer) ─────────────────────────────
CREATE INDEX IF NOT EXISTS "visits_tenant_customer_planned_live_idx"
  ON "visits" ("tenant_id", "customer_id", "planned_date") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "plan_items_tenant_customer_date_live_idx"
  ON "plan_items" ("tenant_id", "customer_id", "date") WHERE "deleted_at" IS NULL;
-- H1: waiting carry-forward records of an employee (generation input, impact count)
CREATE INDEX IF NOT EXISTS "carry_forward_records_waiting_idx"
  ON "carry_forward_records" ("tenant_id", "new_user_id", "new_date") WHERE "to_item_id" IS NULL;

-- ───────────────────────────── H4: frozen KPI snapshots (week closure) are never rewritten ─────────────────────────────
ALTER TABLE "kpi_snapshots" ADD COLUMN "frozen" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "kpi_snapshots" NO FORCE ROW LEVEL SECURITY;
UPDATE "kpi_snapshots" k SET "frozen" = true
  FROM "week_summaries" s
 WHERE k."subject_kind" = 'USER' AND s."tenant_id" = k."tenant_id" AND s."period_id" = k."period_id"
   AND s."user_id" = k."subject_id";
ALTER TABLE "kpi_snapshots" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── M1: one live DAY plan per owner and day ─────────────────────────────
-- plans.live = not deleted and not in a CANCELLED-category state of its workflow version (kept by a trigger: workflow
-- states are data, so a generated column cannot express it).
ALTER TABLE "plans" ADD COLUMN "live" BOOLEAN NOT NULL DEFAULT true;
CREATE OR REPLACE FUNCTION plan_live_flag() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."live" := NEW."deleted_at" IS NULL AND NOT EXISTS (
    SELECT 1 FROM "workflow_definitions" wd, jsonb_array_elements(wd."definition" -> 'states') s
     WHERE wd."tenant_id" = NEW."tenant_id" AND wd."key" = 'plan' AND wd."version" = NEW."workflow_version"
       AND s ->> 'code' = NEW."status" AND s ->> 'category' = 'CANCELLED');
  RETURN NEW;
END
$$;
CREATE TRIGGER "plans_live_flag" BEFORE INSERT OR UPDATE OF "status", "deleted_at", "workflow_version" ON "plans"
  FOR EACH ROW EXECUTE FUNCTION plan_live_flag();
ALTER TABLE "plans" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
UPDATE "plans" p SET "live" = p."deleted_at" IS NULL AND NOT EXISTS (
    SELECT 1 FROM "workflow_definitions" wd, jsonb_array_elements(wd."definition" -> 'states') s
     WHERE wd."tenant_id" = p."tenant_id" AND wd."key" = 'plan' AND wd."version" = p."workflow_version"
       AND s ->> 'code' = p."status" AND s ->> 'category' = 'CANCELLED');
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "plans" FORCE ROW LEVEL SECURITY;
-- Backstop of the advisory locks: created only when the data has no duplicate live DAY plan (an older race may have
-- left one; the planning job then keeps working under the lock and DECISIONS_LOG explains how to clean up).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "plans" WHERE "kind" = 'DAY' AND "live" AND "owner_user_id" IS NOT NULL
     GROUP BY "tenant_id", "period_id", "owner_user_id" HAVING count(*) > 1) THEN
    CREATE UNIQUE INDEX "plans_one_live_day_per_owner"
      ON "plans" ("tenant_id", "period_id", "owner_user_id") WHERE "kind" = 'DAY' AND "live" AND "owner_user_id" IS NOT NULL;
  ELSE
    RAISE NOTICE 'plans_one_live_day_per_owner not created: duplicate live DAY plans exist';
  END IF;
END
$$;

-- ───────────────────────────── H6: commit-ordered sync cursor (sync_xid + snapshot xmin gating) ─────────────────────────────
-- Every row served by GET /mobile/sync/pull carries the id of the transaction that last wrote it. The pull serves rows
-- whose transaction is older than the oldest transaction still running (pg_snapshot_xmin), ordered by (sync_xid, id):
-- a long transaction (daily publish, week closure) can no longer commit rows "behind" a phone's cursor.
CREATE OR REPLACE FUNCTION set_sync_xid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."sync_xid" := pg_current_xact_id()::text::bigint;
  RETURN NEW;
END
$$;
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['customers', 'visits', 'attendance_days', 'master_values', 'tenant_terminology', 'beats',
                           'plans', 'plan_items'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN "sync_xid" BIGINT NOT NULL DEFAULT 0', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_sync_xid()',
                   t || '_sync_xid', t);
  END LOOP;
END
$$;
CREATE INDEX "customers_tenant_sync_idx" ON "customers" ("tenant_id", "sync_xid", "id");
CREATE INDEX "visits_tenant_sync_idx" ON "visits" ("tenant_id", "sync_xid", "id");
CREATE INDEX "attendance_days_tenant_sync_idx" ON "attendance_days" ("tenant_id", "sync_xid", "id");
CREATE INDEX "master_values_tenant_sync_idx" ON "master_values" ("tenant_id", "sync_xid", "id");
CREATE INDEX "tenant_terminology_tenant_sync_idx" ON "tenant_terminology" ("tenant_id", "sync_xid", "id");
CREATE INDEX "beats_tenant_sync_idx" ON "beats" ("tenant_id", "sync_xid", "id");
CREATE INDEX "plans_tenant_owner_sync_idx" ON "plans" ("tenant_id", "owner_user_id", "sync_xid", "id");
CREATE INDEX "plan_items_plan_sync_idx" ON "plan_items" ("plan_id", "sync_xid");

-- ───────────────────────────── M9: target statuses = published workflow `target` (organization data) ─────────────────────────────
ALTER TABLE "targets" DROP CONSTRAINT IF EXISTS "targets_status_check";
ALTER TABLE "targets" ADD COLUMN "workflow_version" INTEGER NOT NULL DEFAULT 1;
CREATE TEMP TABLE "_p8r_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);
INSERT INTO "_p8r_workflows" VALUES
  ('target', '{"en":"Target","hi":"लक्ष्य","mr":"लक्ष्य"}'::jsonb, '{"states":[{"code":"DRAFT","category":"OPEN","labels":{"en":"Draft","hi":"ड्राफ़्ट","mr":"मसुदा"},"color":"#64748B","initial":true},{"code":"PENDING_APPROVAL","category":"OPEN","labels":{"en":"Waiting for approval","hi":"अनुमोदन की प्रतीक्षा","mr":"मंजुरीच्या प्रतीक्षेत"},"color":"#D97706"},{"code":"PUBLISHED","category":"IN_PROGRESS","labels":{"en":"Published","hi":"प्रकाशित","mr":"प्रकाशित"},"color":"#16A34A"}],"transitions":[{"from":"DRAFT","to":"PUBLISHED","action":"publish","labels":{"en":"Publish","hi":"प्रकाशित करें","mr":"प्रकाशित करा"},"permissions":["target.record.publish"]},{"from":"DRAFT","to":"PENDING_APPROVAL","action":"submit","labels":{"en":"Send for approval","hi":"अनुमोदन के लिए भेजें","mr":"मंजुरीसाठी पाठवा"},"permissions":["target.record.publish"]},{"from":"PENDING_APPROVAL","to":"PUBLISHED","action":"approve","labels":{"en":"Approve","hi":"स्वीकृत करें","mr":"मंजूर करा"}},{"from":"PENDING_APPROVAL","to":"DRAFT","action":"reject","labels":{"en":"Reject","hi":"अस्वीकार करें","mr":"नाकारा"}},{"from":"PUBLISHED","to":"DRAFT","action":"unpublish","labels":{"en":"Unpublish","hi":"अप्रकाशित करें","mr":"अप्रकाशित करा"},"permissions":["target.record.publish"],"reasonRequired":false}]}'::jsonb);
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key", 1, true, w."definition", w."labels", 'Phase 8 review: target workflow'
  FROM "tenants" t CROSS JOIN "_p8r_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key");
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}',
         COALESCE(tt."bundle"->'workflows', '[]'::jsonb) || COALESCE((
           SELECT jsonb_agg(jsonb_build_object('key', w."key", 'labels', w."labels", 'definition', w."definition") ORDER BY w."key")
             FROM "_p8r_workflows" w
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle"->'workflows', '[]'::jsonb)) e WHERE e->>'key' = w."key")
         ), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p8r_workflows";

-- ───────────────────────────── M9: exception actions = master `exception_action` (organization data) ─────────────────────────────
-- code = the technical action (RESCHEDULE | REASSIGN | CARRY_FORWARD | CANCEL | ESCALATE | CLOSE); labels, order,
-- active, and metadata { enabled, kinds[], reasonRequired, dateRequired, userRequired } are organization data.
CREATE TEMP TABLE "_p8r_values" ("code" TEXT, "sort_order" INT, "labels" JSONB, "metadata" JSONB);
INSERT INTO "_p8r_values" VALUES
  ('RESCHEDULE', 1, '{"en":"Reschedule","hi":"दूसरे दिन करें","mr":"दुसऱ्या दिवशी करा"}'::jsonb, '{"enabled":true,"kinds":["MISSED","PENDING","ABSENCE"],"dateRequired":true,"userRequired":false,"reasonRequired":false}'::jsonb),
  ('REASSIGN', 2, '{"en":"Reassign","hi":"दूसरे को सौंपें","mr":"दुसऱ्याला सोपवा"}'::jsonb, '{"enabled":true,"kinds":["MISSED","PENDING","ABSENCE"],"dateRequired":false,"userRequired":true,"reasonRequired":false}'::jsonb),
  ('CARRY_FORWARD', 3, '{"en":"Carry forward","hi":"आगे बढ़ाएँ","mr":"पुढे न्या"}'::jsonb, '{"enabled":true,"kinds":["MISSED","PENDING","ABSENCE"],"dateRequired":true,"userRequired":false,"reasonRequired":false}'::jsonb),
  ('CANCEL', 4, '{"en":"Cancel the work","hi":"काम रद्द करें","mr":"काम रद्द करा"}'::jsonb, '{"enabled":true,"kinds":["MISSED","PENDING","ABSENCE"],"dateRequired":false,"userRequired":false,"reasonRequired":true}'::jsonb),
  ('ESCALATE', 5, '{"en":"Escalate","hi":"ऊपर भेजें","mr":"वरिष्ठांकडे पाठवा"}'::jsonb, '{"enabled":true,"kinds":["MISSED","PENDING","ABSENCE","PRESENT_NO_VISIT"],"dateRequired":false,"userRequired":false,"reasonRequired":false}'::jsonb),
  ('CLOSE', 6, '{"en":"Close","hi":"बंद करें","mr":"बंद करा"}'::jsonb, '{"enabled":true,"kinds":["MISSED","PENDING","ABSENCE","PRESENT_NO_VISIT"],"dateRequired":false,"userRequired":false,"reasonRequired":true}'::jsonb);
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), t."id", 'exception_action',
       '{"en":"Exception action","hi":"अपवाद कार्रवाई","mr":"अपवाद कृती"}'::jsonb, true, false, 300, CURRENT_TIMESTAMP
  FROM "tenants" t
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = t."id" AND l."key" = 'exception_action');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", NULL, v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p8r_values" v
 WHERE l."key" = 'exception_action' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE(tt."bundle"->'masters', '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'exception_action',
           'labels', '{"en":"Exception action","hi":"अपवाद कार्रवाई","mr":"अपवाद कृती"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order")
                        FROM "_p8r_values" v))))
 WHERE tt."key" = 'STANDARD'
   AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' = 'exception_action');
DROP TABLE "_p8r_values";

-- ───────────────────────────── SEC8-H1: weekly / monthly plans cannot be published from DRAFT (skip approval) ─────────────────────────────
-- Guard on the seeded DRAFT → publish transition (organization data; the service also refuses publish / start of a
-- non-DAY plan that never passed `approve`).
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
UPDATE "workflow_definitions" wd
   SET "definition" = jsonb_set(wd."definition", '{transitions}', (
         SELECT jsonb_agg(CASE WHEN t ->> 'from' = 'DRAFT' AND t ->> 'action' = 'publish' AND NOT (t ? 'guard')
                               THEN t || '{"guard":{"==":[{"var":"kind"},"DAY"]}}'::jsonb ELSE t END ORDER BY o)
           FROM jsonb_array_elements(wd."definition" -> 'transitions') WITH ORDINALITY x(t, o)))
 WHERE wd."key" = 'plan' AND jsonb_typeof(wd."definition" -> 'transitions') = 'array';
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}', (
         SELECT jsonb_agg(CASE WHEN w ->> 'key' = 'plan' THEN jsonb_set(w, '{definition,transitions}', (
                  SELECT jsonb_agg(CASE WHEN t ->> 'from' = 'DRAFT' AND t ->> 'action' = 'publish' AND NOT (t ? 'guard')
                                        THEN t || '{"guard":{"==":[{"var":"kind"},"DAY"]}}'::jsonb ELSE t END ORDER BY o2)
                    FROM jsonb_array_elements(w -> 'definition' -> 'transitions') WITH ORDINALITY y(t, o2)))
                ELSE w END ORDER BY o)
           FROM jsonb_array_elements(tt."bundle" -> 'workflows') WITH ORDINALITY x(w, o)))
 WHERE tt."key" = 'STANDARD' AND jsonb_typeof(tt."bundle" -> 'workflows') = 'array';

-- ───────────────────────────── SEC8-L7: change requests are part of the approval trail ─────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beatplan_app') THEN
    EXECUTE 'REVOKE DELETE ON "plan_change_requests" FROM beatplan_app';
  END IF;
END
$$;

-- ── L10: the "planned" side of a KPI is data (definition.plannedSource), not a code literal ──
ALTER TABLE "kpi_definitions" NO FORCE ROW LEVEL SECURITY;
UPDATE "kpi_definitions" SET "definition" = "definition" || '{"plannedSource":"PLANNED_VISITS"}'::jsonb
 WHERE "code" = 'completed_visits' AND NOT ("definition" ? 'plannedSource');
UPDATE "kpi_definitions" SET "definition" = "definition" || '{"plannedSource":"CUSTOMERS_PLANNED_PCT"}'::jsonb
 WHERE "code" = 'coverage_pct' AND NOT ("definition" ? 'plannedSource');
UPDATE "kpi_definitions" SET "definition" = "definition" || '{"plannedSource":"PLANNED_ACTIVITIES"}'::jsonb
 WHERE "code" = 'activities_done' AND NOT ("definition" ? 'plannedSource');
ALTER TABLE "kpi_definitions" FORCE ROW LEVEL SECURITY;
