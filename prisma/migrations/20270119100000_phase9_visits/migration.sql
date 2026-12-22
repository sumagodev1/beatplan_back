-- Phase 9 module 6 (PHASE9_CONTRACT §6): visit execution — purpose, source, plan item link, check-in evidence, radius,
-- duration, productive, form submission, custom data, flags, unplanned approval; append-only visit_events,
-- visit_outcomes, visit_participants (joint visits).

ALTER TABLE "visits"
  ADD COLUMN "purpose_code" TEXT,
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'PLANNED',
  ADD COLUMN "plan_item_id" UUID,
  ADD COLUMN "check_in_accuracy_m" DOUBLE PRECISION,
  ADD COLUMN "check_in_distance_m" DOUBLE PRECISION,
  ADD COLUMN "radius_result" TEXT,
  ADD COLUMN "client_check_in_at" TIMESTAMPTZ(3),
  ADD COLUMN "client_check_out_at" TIMESTAMPTZ(3),
  ADD COLUMN "duration_min" INTEGER,
  ADD COLUMN "productive" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "form_submission_id" UUID,
  ADD COLUMN "custom_data" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "unplanned_approval_request_id" UUID;
ALTER TABLE "visits" ADD CONSTRAINT "visits_source_check" CHECK ("source" IN ('PLANNED', 'UNPLANNED'));
ALTER TABLE "visits" ADD CONSTRAINT "visits_radius_result_check"
  CHECK ("radius_result" IS NULL OR "radius_result" IN ('INSIDE', 'OUTSIDE', 'NO_CUSTOMER_LOCATION', 'NO_FIX'));
-- back-fills run as the owner: FORCE RLS lifted for the statements, restored below
ALTER TABLE "visits" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "plan_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
-- back-fill: the plan item a visit was created for, and the unplanned entry state of the Phase 7 workflow
UPDATE "visits" v SET "plan_item_id" = i."id" FROM "plan_items" i
 WHERE i."visit_id" = v."id" AND i."tenant_id" = v."tenant_id" AND i."deleted_at" IS NULL AND v."plan_item_id" IS NULL;
UPDATE "visits" SET "source" = 'UNPLANNED' WHERE "status" = 'UNPLANNED';
UPDATE "visits" v SET "productive" = true
 WHERE v."outcome" IS NOT NULL AND EXISTS (
   SELECT 1 FROM "master_values" mv JOIN "master_lists" ml ON ml."id" = mv."list_id"
    WHERE ml."key" = 'visit_outcome' AND mv."code" = v."outcome" AND mv."tenant_id" = v."tenant_id"
      AND (mv."metadata" ->> 'productive') = 'true');

-- ───────────────────────────── follow-up visits (§6.2): carry-forward records with decision FOLLOW_UP ─────────────────────────────
ALTER TABLE "carry_forward_records" ALTER COLUMN "origin_item_id" DROP NOT NULL, ALTER COLUMN "from_item_id" DROP NOT NULL,
  ADD COLUMN "from_visit_id" UUID, ADD COLUMN "purpose_code" TEXT;
ALTER TABLE "carry_forward_records" DROP CONSTRAINT "carry_forward_records_decision_check";
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_decision_check"
  CHECK ("decision" IN ('RESCHEDULE', 'REASSIGN', 'CARRY_FORWARD', 'FOLLOW_UP'));
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_from_visit_fk" FOREIGN KEY ("tenant_id", "from_visit_id") REFERENCES "visits"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_source_check"
  CHECK ("from_item_id" IS NOT NULL OR "from_visit_id" IS NOT NULL);

-- ───────────────────────────── visit_events (append-only) ─────────────────────────────
CREATE TABLE "visit_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "visit_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "client_at" TIMESTAMPTZ(3),
  "lat" DOUBLE PRECISION,
  "lng" DOUBLE PRECISION,
  "accuracy_m" DOUBLE PRECISION,
  "from_state" TEXT,
  "to_state" TEXT,
  "actor_user_id" UUID,
  "source" TEXT NOT NULL DEFAULT 'SYNC',
  "operation_id" UUID,
  "data" JSONB NOT NULL DEFAULT '{}',
  CONSTRAINT "visit_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "visit_events_kind_check" CHECK ("kind" IN ('CREATED', 'CHECK_IN', 'FORM_SUBMITTED', 'EVIDENCE_ADDED',
    'TRANSITION', 'JOINED', 'LEFT', 'COMPLETED', 'MISSED', 'CANCELLED', 'FLAGGED', 'FOLLOW_UP_CREATED',
    'APPROVAL_DECIDED', 'CONFLICT')),
  CONSTRAINT "visit_events_source_check" CHECK ("source" IN ('SYNC', 'WEB', 'JOB', 'SYSTEM'))
);
CREATE INDEX "visit_events_tenant_id_visit_id_at_idx" ON "visit_events"("tenant_id", "visit_id", "at");
ALTER TABLE "visit_events" ADD CONSTRAINT "visit_events_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");

-- ───────────────────────────── visit_outcomes ─────────────────────────────
CREATE TABLE "visit_outcomes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "visit_id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "value" DECIMAL(14,2),
  "note" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "visit_outcomes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "visit_outcomes_tenant_id_visit_id_idx" ON "visit_outcomes"("tenant_id", "visit_id");
ALTER TABLE "visit_outcomes" ADD CONSTRAINT "visit_outcomes_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");
INSERT INTO "visit_outcomes" ("tenant_id", "visit_id", "code", "created_at")
SELECT "tenant_id", "id", "outcome", COALESCE("completed_at", "updated_at") FROM "visits" WHERE "outcome" IS NOT NULL;

-- ───────────────────────────── visit_participants ─────────────────────────────
CREATE TABLE "visit_participants" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "visit_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "role" TEXT NOT NULL,
  "joined_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "left_at" TIMESTAMPTZ(3),
  "lat" DOUBLE PRECISION,
  "lng" DOUBLE PRECISION,
  CONSTRAINT "visit_participants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "visit_participants_role_check" CHECK ("role" IN ('PRIMARY', 'JOINT'))
);
CREATE INDEX "visit_participants_tenant_id_visit_id_idx" ON "visit_participants"("tenant_id", "visit_id");
CREATE INDEX "visit_participants_tenant_id_user_id_joined_at_idx" ON "visit_participants"("tenant_id", "user_id", "joined_at");
-- one live participation per visit and user
CREATE UNIQUE INDEX "visit_participants_one_live" ON "visit_participants"("tenant_id", "visit_id", "user_id") WHERE "left_at" IS NULL;
ALTER TABLE "visit_participants" ADD CONSTRAINT "visit_participants_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");
ALTER TABLE "visit_participants" ADD CONSTRAINT "visit_participants_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['visit_events', 'visit_outcomes', 'visit_participants'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
REVOKE UPDATE, DELETE ON "visit_events" FROM beatplan_app;
REVOKE UPDATE ON "visit_outcomes" FROM beatplan_app;
REVOKE DELETE ON "visit_participants" FROM beatplan_app;

ALTER TABLE "visits" FORCE ROW LEVEL SECURITY;
ALTER TABLE "plan_items" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;

-- generated: npx tsx scripts/gen-phase9-sql.ts --part policy --paths visit.requireAttendance,visit.productiveRule
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('visit.requireAttendance', 'visit', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Check in to attendance before a visit"}'::jsonb, NULL, false, 770, true, CURRENT_TIMESTAMP),
  ('visit.productiveRule', 'visit', 'select', ARRAY['OUTCOME', 'OUTCOME_OR_FORM', 'OUTCOME_OR_TASK']::TEXT[], NULL, NULL, false, NULL, '"OUTCOME"'::jsonb, '{"en":"A visit is productive when"}'::jsonb, NULL, true, 780, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- generated: npx tsx scripts/gen-phase9-sql.ts --part rules --keys visit_unplanned_manager
CREATE TEMP TABLE "_p9_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);
INSERT INTO "_p9_rules" VALUES
  ('visit_unplanned_manager', '{"en":"Unplanned visit — reporting manager approves","hi":"अनियोजित विज़िट — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"अनियोजित भेट — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'visit', '{"triggerActions":["unplanned"],"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":24,"reminderHours":[12],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
ALTER TABLE "approval_rules" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "approval_rules" ("id", "tenant_id", "key", "labels", "entity_key", "status", "published_version", "draft", "draft_dirty", "updated_at")
SELECT gen_random_uuid(), t."id", r."key", r."labels", r."entity_key", 'ACTIVE', 1, r."definition", false, CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p9_rules" r
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rules" x WHERE x."tenant_id" = t."id" AND x."key" = r."key");
INSERT INTO "approval_rule_versions" ("id", "tenant_id", "rule_id", "rule_key", "version", "definition", "reason")
SELECT gen_random_uuid(), ar."tenant_id", ar."id", ar."key", 1, r."definition", 'Sumago default (Phase 9)'
  FROM "approval_rules" ar JOIN "_p9_rules" r ON r."key" = ar."key"
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rule_versions" v WHERE v."tenant_id" = ar."tenant_id" AND v."rule_key" = ar."key" AND v."version" = 1);
ALTER TABLE "approval_rules" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p9_rules";

-- web visit detail shows positions → location access audit kind VISIT_DETAIL (§6.4)
ALTER TABLE "location_access_audit" DROP CONSTRAINT "location_access_audit_kind_check";
ALTER TABLE "location_access_audit" ADD CONSTRAINT "location_access_audit_kind_check"
  CHECK ("kind" IN ('LIVE_VIEW', 'TIMELINE_VIEW', 'DISTANCE_VIEW', 'DAY_DETAIL', 'EXPORT', 'VISIT_DETAIL'));
