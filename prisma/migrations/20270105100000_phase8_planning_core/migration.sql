-- Phase 8 module 1 (PHASE8_CONTRACT §1–§2, §7): planning periods, plans, plan items, plan versions, change requests;
-- default `plan` + `issue` workflows; planning policy fields; default plan approval rules (core-object approvals);
-- permission catalogue: Phase 4 `bpl.plan.*` keys renamed to the §7 keys (every role mapped) + the new keys.
-- Generated parts: prisma migrate diff (tables), scripts/gen-phase8-sql.ts, scripts/gen-catalogue-delta-sql.ts --tag p8a.

-- ───────────────────────────── tables ─────────────────────────────
-- CreateTable
CREATE TABLE "planning_periods" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "parent_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "closed_at" TIMESTAMPTZ(3),
    "closed_by" UUID,
    "summary" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "planning_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plans" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "node_id" UUID,
    "owner_user_id" UUID,
    "parent_plan_id" UUID,
    "title" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL,
    "workflow_version" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "locked_at" TIMESTAMPTZ(3),
    "locked_reason" TEXT,
    "notes" TEXT,
    "custom_data" JSONB NOT NULL DEFAULT '{}',
    "submitted_by" UUID,
    "submitted_at" TIMESTAMPTZ(3),
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "published_by" UUID,
    "published_at" TIMESTAMPTZ(3),
    "approval_request_id" UUID,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "reason" TEXT,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plan_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_items" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "item_type" TEXT NOT NULL DEFAULT 'VISIT',
    "user_id" UUID,
    "customer_id" UUID,
    "beat_id" UUID,
    "date" DATE,
    "end_date" DATE,
    "sequence" INTEGER,
    "time_from" TEXT,
    "time_to" TEXT,
    "purpose" TEXT,
    "priority" TEXT,
    "expected_outcome" TEXT,
    "task_ref" TEXT,
    "target_ref" UUID,
    "metric_code" TEXT,
    "value" DECIMAL(18,2),
    "title" TEXT,
    "source" TEXT NOT NULL DEFAULT 'MANUAL',
    "origin_item_id" UUID,
    "source_item_id" UUID,
    "state" TEXT NOT NULL DEFAULT 'PLANNED',
    "visit_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "plan_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_change_requests" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "diff" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "requested_by" UUID NOT NULL,
    "approval_request_id" UUID,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_comment" TEXT,
    "applied_version" INTEGER,
    "plan_version" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plan_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "planning_periods_tenant_id_kind_end_date_idx" ON "planning_periods"("tenant_id", "kind", "end_date");

-- CreateIndex
CREATE UNIQUE INDEX "planning_periods_tenant_id_id_key" ON "planning_periods"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "planning_periods_tenant_id_kind_start_date_key" ON "planning_periods"("tenant_id", "kind", "start_date");

-- CreateIndex
CREATE INDEX "plans_tenant_id_period_id_idx" ON "plans"("tenant_id", "period_id");

-- CreateIndex
CREATE INDEX "plans_tenant_id_owner_user_id_updated_at_id_idx" ON "plans"("tenant_id", "owner_user_id", "updated_at", "id");

-- CreateIndex
CREATE INDEX "plans_tenant_id_node_id_idx" ON "plans"("tenant_id", "node_id");

-- CreateIndex
CREATE UNIQUE INDEX "plans_tenant_id_id_key" ON "plans"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "plan_versions_tenant_id_plan_id_created_at_idx" ON "plan_versions"("tenant_id", "plan_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "plan_versions_tenant_id_id_key" ON "plan_versions"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "plan_items_tenant_id_plan_id_date_sequence_idx" ON "plan_items"("tenant_id", "plan_id", "date", "sequence");

-- CreateIndex
CREATE INDEX "plan_items_tenant_id_user_id_date_idx" ON "plan_items"("tenant_id", "user_id", "date");

-- CreateIndex
CREATE INDEX "plan_items_tenant_id_visit_id_idx" ON "plan_items"("tenant_id", "visit_id");

-- CreateIndex
CREATE INDEX "plan_items_tenant_id_origin_item_id_idx" ON "plan_items"("tenant_id", "origin_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "plan_items_tenant_id_id_key" ON "plan_items"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "plan_change_requests_tenant_id_plan_id_idx" ON "plan_change_requests"("tenant_id", "plan_id");

-- CreateIndex
CREATE INDEX "plan_change_requests_tenant_id_status_created_at_idx" ON "plan_change_requests"("tenant_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "plan_change_requests_tenant_id_id_key" ON "plan_change_requests"("tenant_id", "id");


-- composite foreign keys (never across tenants)
ALTER TABLE "planning_periods" ADD CONSTRAINT "planning_periods_parent_fk" FOREIGN KEY ("tenant_id", "parent_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "planning_periods" ADD CONSTRAINT "planning_periods_kind_check" CHECK ("kind" IN ('MONTH', 'WEEK', 'DAY'));
ALTER TABLE "planning_periods" ADD CONSTRAINT "planning_periods_status_check" CHECK ("status" IN ('OPEN', 'CLOSED'));
ALTER TABLE "plans" ADD CONSTRAINT "plans_period_fk" FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "plans" ADD CONSTRAINT "plans_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "plans" ADD CONSTRAINT "plans_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "plans" ADD CONSTRAINT "plans_parent_fk" FOREIGN KEY ("tenant_id", "parent_plan_id") REFERENCES "plans"("tenant_id", "id");
ALTER TABLE "plans" ADD CONSTRAINT "plans_kind_check" CHECK ("kind" IN ('MONTH', 'WEEK', 'DAY'));
ALTER TABLE "plans" ADD CONSTRAINT "plans_owner_or_node_check" CHECK ("owner_user_id" IS NOT NULL OR "node_id" IS NOT NULL);
ALTER TABLE "plan_versions" ADD CONSTRAINT "plan_versions_plan_fk" FOREIGN KEY ("tenant_id", "plan_id") REFERENCES "plans"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_plan_fk" FOREIGN KEY ("tenant_id", "plan_id") REFERENCES "plans"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_beat_fk" FOREIGN KEY ("tenant_id", "beat_id") REFERENCES "beats"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_origin_fk" FOREIGN KEY ("tenant_id", "origin_item_id") REFERENCES "plan_items"("tenant_id", "id");
ALTER TABLE "plan_items" ADD CONSTRAINT "plan_items_type_check" CHECK ("item_type" IN ('VISIT', 'COMMITMENT', 'ACTIVITY'));
ALTER TABLE "plan_change_requests" ADD CONSTRAINT "plan_change_requests_plan_fk" FOREIGN KEY ("tenant_id", "plan_id") REFERENCES "plans"("tenant_id", "id");
ALTER TABLE "plan_change_requests" ADD CONSTRAINT "plan_change_requests_status_check" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'));
CREATE UNIQUE INDEX "plan_change_requests_one_pending" ON "plan_change_requests" ("tenant_id", "plan_id") WHERE "status" = 'PENDING';

-- RLS: FORCE + tenant isolation policy on every new tenant table
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['planning_periods', 'plans', 'plan_versions', 'plan_items', 'plan_change_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON "planning_periods", "plans", "plan_versions", "plan_items", "plan_change_requests" TO beatplan_app;
-- Plan versions are append-only for the API role; plans / items / periods are soft-deleted only.
REVOKE UPDATE, DELETE ON TABLE "plan_versions" FROM beatplan_app;
REVOKE DELETE ON TABLE "plans", "plan_items", "planning_periods" FROM beatplan_app;

-- ───────────────────────────── approval engine: core objects (plans, plan changes, …) ─────────────────────────────
-- approval_requests.record_id may name a core object: the FK to entity_records becomes a trigger that accepts the core
-- entity keys (src/planning/planning-defaults.ts CORE_APPROVAL_ENTITIES).
ALTER TABLE "approval_requests" DROP CONSTRAINT "approval_requests_record_fk";
CREATE OR REPLACE FUNCTION approval_request_record_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entity_key IN ('plan', 'plan_change', 'target', 'carry_forward') THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM entity_records r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.record_id) THEN
    RAISE EXCEPTION 'approval request record % does not exist', NEW.record_id USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER approval_requests_record_check BEFORE INSERT OR UPDATE OF record_id, entity_key ON "approval_requests"
  FOR EACH ROW EXECUTE FUNCTION approval_request_record_check();

-- ───────────────────────────── default workflows `plan` + `issue` (prisma/seed-workflows.ts) ─────────────────────────────
CREATE TEMP TABLE "_p8_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);
INSERT INTO "_p8_workflows" VALUES
  ('plan', '{"en":"Plan","hi":"प्लान","mr":"प्लॅन"}'::jsonb, '{"states":[{"code":"DRAFT","category":"OPEN","labels":{"en":"Draft","hi":"ड्राफ़्ट","mr":"मसुदा"},"color":"#64748B","initial":true},{"code":"SUBMITTED","category":"OPEN","labels":{"en":"Submitted","hi":"जमा किया","mr":"सादर केले"},"color":"#D97706"},{"code":"APPROVED","category":"IN_PROGRESS","labels":{"en":"Approved","hi":"स्वीकृत","mr":"मंजूर"},"color":"#2563EB"},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"},"color":"#0F766E"},{"code":"COMPLETED","category":"DONE","labels":{"en":"Completed","hi":"पूर्ण","mr":"पूर्ण"},"color":"#16A34A","terminal":true},{"code":"REJECTED","category":"CANCELLED","labels":{"en":"Rejected","hi":"अस्वीकृत","mr":"नाकारले"},"color":"#DC2626"},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"},"color":"#DC2626","terminal":true}],"transitions":[{"from":"DRAFT","to":"SUBMITTED","action":"submit","labels":{"en":"Submit","hi":"जमा करें","mr":"सादर करा"},"permissions":["plan.record.submit"]},{"from":"SUBMITTED","to":"DRAFT","action":"withdraw","labels":{"en":"Withdraw","hi":"वापस लें","mr":"मागे घ्या"},"permissions":["plan.record.submit"]},{"from":"SUBMITTED","to":"APPROVED","action":"approve","labels":{"en":"Approve","hi":"स्वीकृत करें","mr":"मंजूर करा"},"permissions":["plan.record.approve"]},{"from":"SUBMITTED","to":"REJECTED","action":"reject","labels":{"en":"Reject","hi":"अस्वीकार करें","mr":"नाकारा"},"permissions":["plan.record.approve"],"reasonRequired":true},{"from":"REJECTED","to":"DRAFT","action":"reopen","labels":{"en":"Correct and resubmit","hi":"सुधारें और फिर जमा करें","mr":"दुरुस्त करून पुन्हा सादर करा"},"permissions":["plan.record.edit","plan.record.submit"]},{"from":"DRAFT","to":"IN_PROGRESS","action":"publish","labels":{"en":"Publish","hi":"प्रकाशित करें","mr":"प्रकाशित करा"},"permissions":["plan.record.publish"]},{"from":"APPROVED","to":"IN_PROGRESS","action":"publish","labels":{"en":"Publish","hi":"प्रकाशित करें","mr":"प्रकाशित करा"},"permissions":["plan.record.publish"]},{"from":"APPROVED","to":"IN_PROGRESS","action":"start","labels":{"en":"Start","hi":"शुरू करें","mr":"सुरू करा"},"permissions":["plan.record.publish"]},{"from":"IN_PROGRESS","to":"COMPLETED","action":"complete","labels":{"en":"Complete","hi":"पूर्ण करें","mr":"पूर्ण करा"},"permissions":["period.record.close"]},{"from":"DRAFT","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"permissions":["plan.record.edit"],"reasonRequired":true},{"from":"SUBMITTED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"permissions":["plan.record.edit"],"reasonRequired":true},{"from":"APPROVED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"permissions":["plan.record.edit"],"reasonRequired":true}]}'::jsonb),
  ('issue', '{"en":"Issue","hi":"समस्या","mr":"अडचण"}'::jsonb, '{"states":[{"code":"OPEN","category":"OPEN","labels":{"en":"Open","hi":"खुला","mr":"उघडे"},"color":"#64748B","initial":true},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"},"color":"#2563EB"},{"code":"RESOLVED","category":"DONE","labels":{"en":"Resolved","hi":"हल हुआ","mr":"सुटले"},"color":"#16A34A"},{"code":"CLOSED","category":"DONE","labels":{"en":"Closed","hi":"बंद","mr":"बंद"},"color":"#16A34A","terminal":true}],"transitions":[{"from":"OPEN","to":"IN_PROGRESS","action":"start","labels":{"en":"Start work","hi":"काम शुरू करें","mr":"काम सुरू करा"},"permissions":["issue.record.respond"]},{"from":"OPEN","to":"RESOLVED","action":"resolve","labels":{"en":"Resolve","hi":"हल करें","mr":"सोडवा"},"permissions":["issue.record.respond"],"reasonRequired":true},{"from":"IN_PROGRESS","to":"RESOLVED","action":"resolve","labels":{"en":"Resolve","hi":"हल करें","mr":"सोडवा"},"permissions":["issue.record.respond"],"reasonRequired":true},{"from":"RESOLVED","to":"OPEN","action":"reopen","labels":{"en":"Reopen","hi":"फिर खोलें","mr":"पुन्हा उघडा"},"reasonRequired":true},{"from":"RESOLVED","to":"CLOSED","action":"close","labels":{"en":"Close","hi":"बंद करें","mr":"बंद करा"}}]}'::jsonb);
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key", 1, true, w."definition", w."labels", 'Phase 8 default workflow'
  FROM "tenants" t CROSS JOIN "_p8_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key");
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}',
         COALESCE(tt."bundle"->'workflows', '[]'::jsonb) || COALESCE((
           SELECT jsonb_agg(jsonb_build_object('key', w."key", 'labels', w."labels", 'definition', w."definition") ORDER BY w."key")
             FROM "_p8_workflows" w
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle"->'workflows', '[]'::jsonb)) e WHERE e->>'key' = w."key")
         ), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p8_workflows";

-- ───────────────────────────── default plan approval rules (src/planning/planning-defaults.ts) ─────────────────────────────
CREATE TEMP TABLE "_p8_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);
INSERT INTO "_p8_rules" VALUES
  ('plan_weekly_manager', '{"en":"Weekly plan — reporting manager approves","hi":"साप्ताहिक प्लान — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"साप्ताहिक प्लॅन — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'plan', '{"triggerActions":["submit"],"condition":{"==":[{"var":"kind"},"WEEK"]},"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":24,"reminderHours":[12],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb),
  ('plan_monthly_manager', '{"en":"Monthly commitments — reporting manager approves","hi":"मासिक प्रतिबद्धता — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"मासिक बांधिलकी — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'plan', '{"triggerActions":["submit"],"condition":{"==":[{"var":"kind"},"MONTH"]},"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":48,"reminderHours":[24],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb),
  ('plan_change_manager', '{"en":"Plan change — reporting manager approves","hi":"प्लान बदलाव — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"प्लॅन बदल — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'plan_change', '{"triggerActions":["request"],"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":8,"reminderHours":[4],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
ALTER TABLE "approval_rules" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "approval_rules" ("id", "tenant_id", "key", "labels", "entity_key", "status", "published_version", "draft", "draft_dirty", "updated_at")
SELECT gen_random_uuid(), t."id", r."key", r."labels", r."entity_key", 'ACTIVE', 1, r."definition", false, CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p8_rules" r
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rules" x WHERE x."tenant_id" = t."id" AND x."key" = r."key");
INSERT INTO "approval_rule_versions" ("id", "tenant_id", "rule_id", "rule_key", "version", "definition", "reason")
SELECT gen_random_uuid(), ar."tenant_id", ar."id", ar."key", 1, r."definition", 'Sumago default (Phase 8)'
  FROM "approval_rules" ar JOIN "_p8_rules" r ON r."key" = ar."key"
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rule_versions" v WHERE v."tenant_id" = ar."tenant_id" AND v."rule_key" = ar."key" AND v."version" = 1);
ALTER TABLE "approval_rules" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p8_rules";

-- ───────────────────────────── planning policy fields (prisma/seed-policy.ts planning.*) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('planning.maxVisitsPerDay', 'planning', 'number', ARRAY[]::TEXT[], 1, 100, true, NULL, '20'::jsonb, '{"en":"Planned visits per day (capacity)"}'::jsonb, NULL, false, 470, true, CURRENT_TIMESTAMP),
  ('planning.allowDuplicateVisits', 'planning', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Allow two visits to one customer a day"}'::jsonb, NULL, false, 480, true, CURRENT_TIMESTAMP),
  ('planning.reapproveOnEdit', 'planning', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Re-approval after an approved plan changes"}'::jsonb, NULL, false, 490, true, CURRENT_TIMESTAMP),
  ('planning.employeeCreatesWeeklyPlan', 'planning', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Employees may create their own weekly plan"}'::jsonb, NULL, false, 500, true, CURRENT_TIMESTAMP),
  ('planning.fieldCanProposeChanges', 'planning', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Field users may propose plan changes"}'::jsonb, NULL, false, 510, true, CURRENT_TIMESTAMP),
  ('planning.carryForwardEscalateAfter', 'planning', 'number', ARRAY[]::TEXT[], 1, 10, true, NULL, '3'::jsonb, '{"en":"Escalate after this many carry-forwards"}'::jsonb, NULL, true, 520, true, CURRENT_TIMESTAMP),
  ('planning.presentNoVisitCutoff', 'planning', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"14:00"'::jsonb, '{"en":"Present but no visit — check at"}'::jsonb, NULL, true, 530, true, CURRENT_TIMESTAMP),
  ('planning.weekCloseTime', 'planning', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"23:00"'::jsonb, '{"en":"Close the week at (last day)"}'::jsonb, NULL, true, 540, true, CURRENT_TIMESTAMP),
  ('planning.issueSlaHours', 'planning', 'number', ARRAY[]::TEXT[], 1, 720, true, 'h', '24'::jsonb, '{"en":"Issue reply due within"}'::jsonb, NULL, true, 550, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
UPDATE "feature_catalogue" SET "policy_sections" = ARRAY['beat', 'planning']::TEXT[] WHERE "key" = 'beat_planning';

-- ───────────────────────────── masters: target_type unit / aggregation / kpiKey, visit_outcome productive ─────────────────────────────
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
-- master value metadata (only where an organization still has the empty default metadata)
UPDATE "master_values" mv SET "metadata" = '{"productive":true}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'visit_outcome' AND mv."code" = 'ORDER'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"productive":true}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'visit_outcome' AND mv."code" = 'COLLECTION'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"unit":"CURRENCY","aggregation":"SUM","kpiKey":"sales_value"}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'target_type' AND mv."code" = 'SALES'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"unit":"COUNT","aggregation":"SUM","kpiKey":"completed_visits"}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'target_type' AND mv."code" = 'VISIT'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"unit":"CURRENCY","aggregation":"SUM","kpiKey":"collection_value"}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'target_type' AND mv."code" = 'COLLECTION'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"unit":"COUNT","aggregation":"SUM","kpiKey":"new_customers"}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'target_type' AND mv."code" = 'NEW_CUSTOMER'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"unit":"PERCENT","aggregation":"AVG","kpiKey":"coverage_pct"}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'target_type' AND mv."code" = 'COVERAGE'
   AND mv."metadata" = '{}'::jsonb;
UPDATE "master_values" mv SET "metadata" = '{"unit":"COUNT","aggregation":"SUM","kpiKey":"activities_done"}'::jsonb, "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" ml WHERE ml."id" = mv."list_id" AND ml."key" = 'target_type' AND mv."code" = 'ACTIVITY'
   AND mv."metadata" = '{}'::jsonb;
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── permission catalogue: rename bpl.plan.* (LEGACY_PLAN_PERMISSION_MAP) ─────────────────────────────
INSERT INTO "permission_groups" ("key", "labels", "sort_order", "updated_at") VALUES
  ('target', '{"en":"Targets & KPIs","hi":"लक्ष्य और KPI","mr":"लक्ष्य आणि KPI"}'::jsonb, 200, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
-- ───────── permission catalogue: new keys (appended; existing sort orders unchanged) ─────────
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('plan.record.view', 'bpl', 'beat_planning', '{"en":"View plans","hi":"प्लान देखें","mr":"प्लॅन पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 460, 1, CURRENT_TIMESTAMP),
  ('plan.record.create', 'bpl', 'beat_planning', '{"en":"Create plans","hi":"प्लान बनाएँ","mr":"प्लॅन तयार करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 470, 1, CURRENT_TIMESTAMP),
  ('plan.record.submit', 'bpl', 'beat_planning', '{"en":"Submit plans","hi":"प्लान जमा करें","mr":"प्लॅन सादर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 480, 1, CURRENT_TIMESTAMP),
  ('plan.record.approve', 'bpl', 'beat_planning', '{"en":"Approve plans","hi":"प्लान स्वीकृत करें","mr":"प्लॅन मंजूर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 490, 1, CURRENT_TIMESTAMP),
  ('exception.record.action', 'bpl', 'beat_planning', '{"en":"Act on missed / pending work (reschedule, reassign, carry forward, cancel, escalate)","hi":"छूटे / लंबित काम पर कार्रवाई (पुनर्निर्धारण, पुनः सौंपना, आगे बढ़ाना, रद्द, आगे भेजना)","mr":"चुकलेल्या / प्रलंबित कामावर कृती (पुन्हा वेळ, पुन्हा सोपवणे, पुढे नेणे, रद्द, वरिष्ठांकडे)"}'::jsonb, '{}'::jsonb, 'BOTH', false, 500, 1, CURRENT_TIMESTAMP),
  ('plan.record.edit', 'bpl', 'beat_planning', '{"en":"Edit plans","hi":"प्लान संपादित करें","mr":"प्लॅन संपादित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1140, 1, CURRENT_TIMESTAMP),
  ('plan.record.publish', 'bpl', 'beat_planning', '{"en":"Publish daily plans","hi":"दैनिक प्लान प्रकाशित करें","mr":"दैनंदिन प्लॅन प्रकाशित करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1150, 1, CURRENT_TIMESTAMP),
  ('plan.change.request', 'bpl', 'beat_planning', '{"en":"Request changes to approved plans","hi":"स्वीकृत प्लान में बदलाव का अनुरोध","mr":"मंजूर प्लॅनमध्ये बदलाची विनंती"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1160, 1, CURRENT_TIMESTAMP),
  ('plan.change.approve', 'bpl', 'beat_planning', '{"en":"Approve plan changes","hi":"प्लान बदलाव स्वीकृत करें","mr":"प्लॅन बदल मंजूर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1170, 1, CURRENT_TIMESTAMP),
  ('plan.template.manage', 'bpl', 'beat_planning', '{"en":"Manage plan templates & recurrences","hi":"प्लान टेम्पलेट और आवर्तन","mr":"प्लॅन साचे आणि पुनरावृत्ती"}'::jsonb, '{}'::jsonb, 'WEB', false, 1180, 1, CURRENT_TIMESTAMP),
  ('target.record.view', 'target', 'targets', '{"en":"View targets & achievement","hi":"लक्ष्य और उपलब्धि देखें","mr":"लक्ष्य आणि साध्य पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1190, 1, CURRENT_TIMESTAMP),
  ('target.record.edit', 'target', 'targets', '{"en":"Set targets","hi":"लक्ष्य तय करें","mr":"लक्ष्य ठरवणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1200, 1, CURRENT_TIMESTAMP),
  ('target.record.allocate', 'target', 'targets', '{"en":"Allocate targets down the tree","hi":"लक्ष्य नीचे बाँटें","mr":"लक्ष्य खाली वाटप करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1210, 1, CURRENT_TIMESTAMP),
  ('target.record.publish', 'target', 'targets', '{"en":"Publish targets","hi":"लक्ष्य प्रकाशित करें","mr":"लक्ष्य प्रकाशित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1220, 1, CURRENT_TIMESTAMP),
  ('exception.record.view', 'bpl', 'beat_planning', '{"en":"View missed / pending work","hi":"छूटा / लंबित काम देखें","mr":"चुकलेले / प्रलंबित काम पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1230, 1, CURRENT_TIMESTAMP),
  ('replan.record.manage', 'bpl', 'beat_planning', '{"en":"Absence replanning","hi":"अनुपस्थिति पुनर्योजना","mr":"गैरहजेरी पुनर्नियोजन"}'::jsonb, '{}'::jsonb, 'WEB', false, 1240, 1, CURRENT_TIMESTAMP),
  ('issue.record.view', 'bpl', 'beat_planning', '{"en":"View issues","hi":"समस्याएँ देखें","mr":"अडचणी पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1250, 1, CURRENT_TIMESTAMP),
  ('issue.record.create', 'bpl', 'beat_planning', '{"en":"Raise issues","hi":"समस्या उठाएँ","mr":"अडचण मांडणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1260, 1, CURRENT_TIMESTAMP),
  ('issue.record.respond', 'bpl', 'beat_planning', '{"en":"Respond to / escalate issues","hi":"समस्याओं का उत्तर / आगे भेजें","mr":"अडचणींना उत्तर / वरिष्ठांकडे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1270, 1, CURRENT_TIMESTAMP),
  ('period.record.close', 'bpl', 'beat_planning', '{"en":"Close planning weeks","hi":"योजना सप्ताह बंद करें","mr":"नियोजन आठवडा बंद करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1280, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
CREATE TEMP TABLE "_p8_legacy_map" ("old_key" TEXT NOT NULL, "new_key" TEXT NOT NULL);
INSERT INTO "_p8_legacy_map" ("old_key", "new_key") VALUES
  ('bpl.plan.view', 'plan.record.view'),
  ('bpl.plan.create', 'plan.record.create'),
  ('bpl.plan.create', 'plan.record.edit'),
  ('bpl.plan.create', 'plan.template.manage'),
  ('bpl.plan.submit', 'plan.record.submit'),
  ('bpl.plan.submit', 'plan.change.request'),
  ('bpl.plan.approve', 'plan.record.approve'),
  ('bpl.plan.approve', 'plan.change.approve'),
  ('bpl.plan.reassign', 'exception.record.action');
CREATE FUNCTION pg_temp.p8_map_keys(keys TEXT[]) RETURNS TEXT[] LANGUAGE sql STABLE AS $$
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[]) FROM (
    SELECT k0 AS k FROM unnest(keys) AS k0 WHERE NOT EXISTS (SELECT 1 FROM "_p8_legacy_map" m WHERE m."old_key" = k0)
    UNION
    SELECT m."new_key" FROM unnest(keys) AS k0 JOIN "_p8_legacy_map" m ON m."old_key" = k0
  ) s
$$;
CREATE FUNCTION pg_temp.p8_map_roles_json(roles JSONB) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(
           CASE WHEN jsonb_typeof(r -> 'permissionKeys') = 'array'
                THEN jsonb_set(r, '{permissionKeys}', to_jsonb(pg_temp.p8_map_keys(
                       ARRAY(SELECT jsonb_array_elements_text(r -> 'permissionKeys')))))
                ELSE r END ORDER BY ord), '[]'::jsonb)
    FROM jsonb_array_elements(roles) WITH ORDINALITY AS t(r, ord)
$$;
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p8_mapped" ("role_id" UUID PRIMARY KEY);
INSERT INTO "_p8_mapped" SELECT "id" FROM "roles" WHERE "permission_keys" && ARRAY(SELECT "old_key" FROM "_p8_legacy_map");
UPDATE "roles" r SET "permission_keys" = pg_temp.p8_map_keys(r."permission_keys"), "version" = r."version" + 1,
       "updated_at" = CURRENT_TIMESTAMP
  FROM "_p8_mapped" m WHERE m."role_id" = r."id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Phase 8: beat-plan permission keys renamed (bpl.plan.* → plan.record.* / exception.record.action)'
  FROM "roles" r JOIN "_p8_mapped" m ON m."role_id" = r."id";
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "roles" r JOIN "_p8_mapped" m ON m."role_id" = r."id" WHERE r."tenant_id" = t."id");
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p8_mapped";
ALTER TABLE "tenant_config_snapshots" NO FORCE ROW LEVEL SECURITY;
UPDATE "tenant_config_snapshots"
   SET "snapshot_data" = jsonb_set("snapshot_data", '{roles}', pg_temp.p8_map_roles_json("snapshot_data" -> 'roles'))
 WHERE jsonb_typeof("snapshot_data" -> 'roles') = 'array';
ALTER TABLE "tenant_config_snapshots" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates"
   SET "bundle" = jsonb_set("bundle", '{roles}', pg_temp.p8_map_roles_json("bundle" -> 'roles'))
 WHERE jsonb_typeof("bundle" -> 'roles') = 'array';
UPDATE "navigation_items" SET "permission_keys" = pg_temp.p8_map_keys("permission_keys")
 WHERE "permission_keys" && ARRAY(SELECT "old_key" FROM "_p8_legacy_map");
UPDATE "permission_gates" SET "any_of" = pg_temp.p8_map_keys("any_of")
 WHERE "any_of" && ARRAY(SELECT "old_key" FROM "_p8_legacy_map");
DELETE FROM "permission_catalogue" WHERE "key" IN (SELECT "old_key" FROM "_p8_legacy_map");
DROP TABLE "_p8_legacy_map";

-- role templates follow the seed
UPDATE "role_templates" SET "permission_keys" = ARRAY['platform.tenant.view', 'platform.tenant.manage', 'platform.subscription.manage', 'platform.quota.manage', 'platform.release.manage', 'platform.settings.manage', 'platform.user.manage', 'platform.support.access', 'platform.audit.view']::TEXT[], "calculated_channel" = 'WEB', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'SUPER_ADMIN';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'employee.record.view', 'report.standard.view']::TEXT[], "calculated_channel" = 'WEB', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'PARTNER_ADMIN';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'org.hierarchy.backdate', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'form.submission.view', 'form.submission.create', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'plan.record.view', 'plan.record.create', 'plan.record.submit', 'plan.record.approve', 'exception.record.action', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'approval.request.bulk_act', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view', 'audit.log.export', 'org.calendar.view', 'employee.record.transfer', 'team.record.view', 'team.record.manage', 'customer.record.import', 'customer.record.reassign', 'customer.record.deactivate', 'customer.duplicate.review', 'territory.boundary.manage', 'geofence.record.view', 'geofence.record.manage', 'beat.record.view', 'beat.record.manage', 'beat.assignment.manage', 'org.module.manage', 'customer.note.create', 'plan.record.edit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.edit', 'target.record.allocate', 'target.record.publish', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'ORG_ADMIN';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'plan.record.view', 'plan.record.approve', 'exception.record.action', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'beat.record.view', 'team.record.view', 'geofence.record.view', 'customer.record.verify', 'org.calendar.view', 'plan.record.create', 'plan.record.edit', 'plan.record.submit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.allocate', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close', 'portal.org.access', 'dashboard.org.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'customer.record.export', 'target.record.edit', 'target.record.publish', 'portal.mobile.access']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'BUSINESS_HEAD';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'plan.record.view', 'plan.record.approve', 'exception.record.action', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'beat.record.view', 'team.record.view', 'geofence.record.view', 'customer.record.verify', 'org.calendar.view', 'plan.record.create', 'plan.record.edit', 'plan.record.submit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.allocate', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close', 'report.standard.view', 'portal.mobile.access']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'REGIONAL_MANAGER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'plan.record.view', 'plan.record.approve', 'exception.record.action', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'beat.record.view', 'team.record.view', 'geofence.record.view', 'customer.record.verify', 'org.calendar.view', 'plan.record.create', 'plan.record.edit', 'plan.record.submit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.allocate', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close', 'portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'report.standard.view']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'MANAGER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'portal.manager.access', 'dashboard.team.view', 'visit.record.view', 'att.record.view', 'task.record.create', 'plan.record.view', 'plan.record.publish', 'exception.record.view', 'issue.record.view', 'issue.record.create', 'issue.record.respond']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'TEAM_LEADER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit']::TEXT[], "calculated_channel" = 'MOBILE', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'FIELD_EMPLOYEE';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.employee.access', 'portal.mobile.access', 'customer.record.view', 'plan.record.view', 'visit.record.view', 'notify.center.view']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'DEALER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'config.version.view', 'employee.record.view', 'role.record.view', 'device.record.view', 'hierarchy.node.view', 'report.standard.view', 'audit.log.view', 'team.record.view', 'org.calendar.view']::TEXT[], "calculated_channel" = 'WEB', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'AUDITOR';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'config.version.view', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'hierarchy.node.view', 'role.record.view']::TEXT[], "calculated_channel" = 'WEB', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'CONFIGURATOR';
-- ───────── permission gates + navigation (upsert: the seed is the source) ─────────
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.customers', ARRAY['customer.record.view', 'customer.field.create', 'visit.record.create']::TEXT[], 'Outlets list / customers pull'),
  ('mobile.visits', ARRAY['visit.record.view', 'visit.record.create']::TEXT[], 'Today / visits pull'),
  ('mobile.attendance', ARRAY['att.record.view', 'att.record.mark']::TEXT[], 'Attendance / pull'),
  ('mobile.customer.create', ARRAY['customer.field.create', 'customer.record.create']::TEXT[], 'Add outlet (push CREATE)'),
  ('mobile.customer.edit', ARRAY['customer.record.edit', 'customer.field.create']::TEXT[], 'Edit outlet (push UPDATE / DELETE / ACTION)'),
  ('mobile.visit.create', ARRAY['visit.record.create', 'visit.unplanned.create']::TEXT[], 'Start a visit (push CREATE)'),
  ('mobile.visit.edit', ARRAY['visit.record.create']::TEXT[], 'Visit steps (push UPDATE / ACTION)'),
  ('mobile.attendance.mark', ARRAY['att.record.mark']::TEXT[], 'Mark attendance (push)'),
  ('mobile.beats', ARRAY['beat.record.view', 'visit.record.create']::TEXT[], 'Beat tab (assigned beats)'),
  ('mobile.plans', ARRAY['plan.record.view', 'visit.record.create']::TEXT[], 'My plans (pull + read)'),
  ('mobile.targets', ARRAY['target.record.view', 'visit.record.create']::TEXT[], 'My targets and achievement (read-only)'),
  ('mobile.issues', ARRAY['issue.record.create', 'issue.record.view', 'visit.record.create']::TEXT[], 'Raise issues to my manager and read the replies'),
  ('mobile.plan.change', ARRAY['plan.change.request', 'visit.record.create']::TEXT[], 'Propose a change to my approved plan (online; organization policy planning.fieldCanProposeChanges)'),
  ('hierarchy.tree.TERRITORY.view', ARRAY['hierarchy.node.view', 'territory.node.view']::TEXT[], 'Territory tree reads (/admin/hierarchy trees, levels, nodes, traversal, history, quotas)'),
  ('hierarchy.tree.TERRITORY.manage', ARRAY['hierarchy.node.manage', 'territory.node.manage']::TEXT[], 'Territory tree node writes (create, edit, move, delete)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "updated_at") VALUES
  ('org.overview', 'WEB_ORG', NULL, '{"en":"Overview","hi":"अवलोकन","mr":"आढावा"}'::jsonb, NULL, NULL, 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-dash', 'WEB_ORG', 'org.overview', '{"en":"Dashboard","hi":"डैशबोर्ड","mr":"डॅशबोर्ड"}'::jsonb, 'LayoutDashboard', '/org', 10, ARRAY['dashboard.org.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-approvals', 'WEB_ORG', 'org.overview', '{"en":"Approvals","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 'Inbox', '/org/approvals', 20, ARRAY['approval.inbox.view', 'approval.request.act']::TEXT[], NULL, 'approvals', CURRENT_TIMESTAMP),
  ('org-approval-delegations', 'WEB_ORG', 'org.overview', '{"en":"Approval delegations","hi":"अनुमोदन प्रतिनिधिमंडल","mr":"मंजुरी प्रतिनिधित्व"}'::jsonb, 'UserCheck', '/org/approvals/delegations', 30, ARRAY['approval.delegation.manage']::TEXT[], NULL, 'approvals', CURRENT_TIMESTAMP),
  ('org-notifications', 'WEB_ORG', 'org.overview', '{"en":"Notifications","hi":"सूचनाएँ","mr":"सूचना"}'::jsonb, 'Bell', '/org/notifications', 40, ARRAY['notify.center.view', 'notify.template.manage', 'notify.channel.manage']::TEXT[], NULL, 'notifications', CURRENT_TIMESTAMP),
  ('org.field', 'WEB_ORG', NULL, '{"en":"Field operations","hi":"फ़ील्ड संचालन","mr":"फील्ड कामकाज"}'::jsonb, NULL, NULL, 20, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-beat', 'WEB_ORG', 'org.field', '{"en":"Beat plans","hi":"बीट प्लान","mr":"बीट प्लॅन"}'::jsonb, 'Route', '/org/beat-plans', 10, ARRAY['plan.record.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('org-targets', 'WEB_ORG', 'org.field', '{"en":"Targets","hi":"लक्ष्य","mr":"लक्ष्य"}'::jsonb, 'Target', '/org/targets', 20, ARRAY['target.record.view', 'target.record.edit']::TEXT[], NULL, 'targets', CURRENT_TIMESTAMP),
  ('org-exceptions', 'WEB_ORG', 'org.field', '{"en":"Exceptions centre","hi":"अपवाद केंद्र","mr":"अपवाद केंद्र"}'::jsonb, 'AlertTriangle', '/org/exceptions', 30, ARRAY['exception.record.view', 'exception.record.action']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('org-issues', 'WEB_ORG', 'org.field', '{"en":"Issues","hi":"समस्याएँ","mr":"अडचणी"}'::jsonb, 'MessageSquareWarning', '/org/issues', 40, ARRAY['issue.record.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('org-week-closure', 'WEB_ORG', 'org.field', '{"en":"Week closure","hi":"सप्ताह समापन","mr":"आठवडा समाप्ती"}'::jsonb, 'CalendarCheck2', '/org/week-closure', 50, ARRAY['period.record.close']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('org-tracking', 'WEB_ORG', 'org.field', '{"en":"Live tracking","hi":"लाइव ट्रैकिंग","mr":"थेट ट्रॅकिंग"}'::jsonb, 'MapPin', '/org/tracking', 60, ARRAY['gps.live.view', 'gps.timeline.view']::TEXT[], NULL, 'gps_tracking', CURRENT_TIMESTAMP),
  ('org-attendance', 'WEB_ORG', 'org.field', '{"en":"Attendance & leave","hi":"उपस्थिति और छुट्टी","mr":"उपस्थिती आणि रजा"}'::jsonb, 'CalendarCheck', '/org/attendance', 70, ARRAY['att.record.view']::TEXT[], NULL, 'attendance', CURRENT_TIMESTAMP),
  ('org-visits', 'WEB_ORG', 'org.field', '{"en":"Visits","hi":"विज़िट","mr":"भेटी"}'::jsonb, 'ClipboardCheck', '/org/visits', 80, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', CURRENT_TIMESTAMP),
  ('org-tasks', 'WEB_ORG', 'org.field', '{"en":"Tasks","hi":"कार्य","mr":"कामे"}'::jsonb, 'ListTodo', '/org/tasks', 90, ARRAY['task.record.view']::TEXT[], NULL, 'tasks', CURRENT_TIMESTAMP),
  ('org-expenses', 'WEB_ORG', 'org.field', '{"en":"Expenses & claims","hi":"खर्च और दावे","mr":"खर्च आणि दावे"}'::jsonb, 'Receipt', '/org/expenses', 100, ARRAY['exp.claim.view']::TEXT[], NULL, 'expenses', CURRENT_TIMESTAMP),
  ('org.customers', 'WEB_ORG', NULL, '{"en":"Customers & territory","hi":"ग्राहक और क्षेत्र","mr":"ग्राहक आणि क्षेत्र"}'::jsonb, NULL, NULL, 30, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-customers', 'WEB_ORG', 'org.customers', '{"en":"Customers","hi":"ग्राहक","mr":"ग्राहक"}'::jsonb, 'Store', '/org/customers', 10, ARRAY['customer.record.view']::TEXT[], NULL, 'customers', CURRENT_TIMESTAMP),
  ('org-territories', 'WEB_ORG', 'org.customers', '{"en":"Territories","hi":"क्षेत्र","mr":"क्षेत्रे"}'::jsonb, 'Waypoints', '/org/territories', 20, ARRAY['hierarchy.node.view', 'territory.node.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-territory-map', 'WEB_ORG', 'org.customers', '{"en":"Territory map","hi":"क्षेत्र नक्शा","mr":"क्षेत्र नकाशा"}'::jsonb, 'Map', '/org/territories/map', 30, ARRAY['territory.node.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-geofences', 'WEB_ORG', 'org.customers', '{"en":"Geofences","hi":"जियोफ़ेंस","mr":"जिओफेन्स"}'::jsonb, 'CircleDot', '/org/territories/geofences', 40, ARRAY['geofence.record.view', 'geofence.record.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-customer-verification', 'WEB_ORG', 'org.customers', '{"en":"Customer verification","hi":"ग्राहक सत्यापन","mr":"ग्राहक पडताळणी"}'::jsonb, 'BadgeCheck', '/org/customers/verification', 50, ARRAY['customer.record.verify']::TEXT[], NULL, 'customers', CURRENT_TIMESTAMP),
  ('org-customer-duplicates', 'WEB_ORG', 'org.customers', '{"en":"Duplicate review","hi":"डुप्लिकेट समीक्षा","mr":"प्रत पुनरावलोकन"}'::jsonb, 'Copy', '/org/customers/duplicates', 60, ARRAY['customer.duplicate.review']::TEXT[], NULL, 'customers', CURRENT_TIMESTAMP),
  ('org-beats', 'WEB_ORG', 'org.customers', '{"en":"Beats","hi":"बीट","mr":"बीट"}'::jsonb, 'Route', '/org/beats', 70, ARRAY['beat.record.view', 'beat.record.manage']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('org.people', 'WEB_ORG', NULL, '{"en":"People & hierarchy","hi":"लोग और पदानुक्रम","mr":"लोक आणि पदानुक्रम"}'::jsonb, NULL, NULL, 40, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-employees', 'WEB_ORG', 'org.people', '{"en":"Employees","hi":"कर्मचारी","mr":"कर्मचारी"}'::jsonb, 'Users', '/org/employees', 10, ARRAY['employee.record.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-teams', 'WEB_ORG', 'org.people', '{"en":"Teams","hi":"टीमें","mr":"टीम"}'::jsonb, 'UsersRound', '/org/teams', 20, ARRAY['team.record.view', 'team.record.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-imports', 'WEB_ORG', 'org.people', '{"en":"Bulk import","hi":"बल्क इम्पोर्ट","mr":"एकत्रित आयात"}'::jsonb, 'Upload', '/org/imports', 30, ARRAY['employee.record.import', 'customer.record.import', 'org.calendar.manage', 'beat.record.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-hierarchy', 'WEB_ORG', 'org.people', '{"en":"Hierarchy builder","hi":"पदानुक्रम बिल्डर","mr":"पदानुक्रम बिल्डर"}'::jsonb, 'Network', '/org/hierarchy', 40, ARRAY['hierarchy.node.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-assign', 'WEB_ORG', 'org.people', '{"en":"Node assignments","hi":"नोड असाइनमेंट","mr":"नोड नेमणुका"}'::jsonb, 'UserCog', '/org/hierarchy/assignments', 50, ARRAY['hierarchy.assignment.manage', 'hierarchy.node.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-restructure', 'WEB_ORG', 'org.people', '{"en":"Restructuring","hi":"पुनर्गठन","mr":"पुनर्रचना"}'::jsonb, 'GitFork', '/org/hierarchy/restructure', 60, ARRAY['hierarchy.restructure.execute']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-roles', 'WEB_ORG', 'org.people', '{"en":"Roles","hi":"भूमिकाएँ","mr":"भूमिका"}'::jsonb, 'ShieldCheck', '/org/roles', 70, ARRAY['role.record.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-perms', 'WEB_ORG', 'org.people', '{"en":"Permissions","hi":"अनुमतियाँ","mr":"परवानग्या"}'::jsonb, 'KeyRound', '/org/permissions', 80, ARRAY['role.record.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-devices', 'WEB_ORG', 'org.people', '{"en":"Devices","hi":"डिवाइस","mr":"डिव्हाइस"}'::jsonb, 'Cpu', '/org/devices', 90, ARRAY['device.record.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org.studio', 'WEB_ORG', NULL, '{"en":"Metadata studio","hi":"मेटाडेटा स्टूडियो","mr":"मेटाडेटा स्टुडिओ"}'::jsonb, NULL, NULL, 50, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-entities', 'WEB_ORG', 'org.studio', '{"en":"Entity builder","hi":"एंटिटी बिल्डर","mr":"एंटिटी बिल्डर"}'::jsonb, 'Database', '/org/studio/entities', 10, ARRAY['studio.entity.manage']::TEXT[], NULL, 'dynamic_entities', CURRENT_TIMESTAMP),
  ('org-forms', 'WEB_ORG', 'org.studio', '{"en":"Form builder","hi":"फ़ॉर्म बिल्डर","mr":"फॉर्म बिल्डर"}'::jsonb, 'FormInput', '/org/studio/forms', 20, ARRAY['studio.form.manage']::TEXT[], NULL, 'dynamic_entities', CURRENT_TIMESTAMP),
  ('org-workflows', 'WEB_ORG', 'org.studio', '{"en":"Workflow builder","hi":"वर्कफ़्लो बिल्डर","mr":"वर्कफ्लो बिल्डर"}'::jsonb, 'Workflow', '/org/studio/workflows', 30, ARRAY['studio.workflow.manage']::TEXT[], NULL, 'dynamic_entities', CURRENT_TIMESTAMP),
  ('org-rules', 'WEB_ORG', 'org.studio', '{"en":"Approval rules","hi":"अनुमोदन नियम","mr":"मंजुरी नियम"}'::jsonb, 'GitBranch', '/org/studio/approval-rules', 40, ARRAY['approval.rule.manage']::TEXT[], NULL, 'approvals', CURRENT_TIMESTAMP),
  ('org-masters', 'WEB_ORG', 'org.studio', '{"en":"Master lists","hi":"मास्टर सूचियाँ","mr":"मास्टर याद्या"}'::jsonb, 'ListTree', '/org/studio/masters', 50, ARRAY['masters.list.view', 'masters.list.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-terminology', 'WEB_ORG', 'org.studio', '{"en":"Terminology","hi":"शब्दावली","mr":"संज्ञा"}'::jsonb, 'Languages', '/org/studio/terminology', 60, ARRAY['terminology.term.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-custom-fields', 'WEB_ORG', 'org.studio', '{"en":"Custom fields","hi":"कस्टम फ़ील्ड","mr":"कस्टम फील्ड"}'::jsonb, 'SlidersHorizontal', '/org/studio/custom-fields', 70, ARRAY['org.custom_field.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-form-submissions', 'WEB_ORG', 'org.studio', '{"en":"Form submissions","hi":"फ़ॉर्म सबमिशन","mr":"फॉर्म सबमिशन"}'::jsonb, 'ClipboardList', '/org/studio/submissions', 80, ARRAY['form.submission.view']::TEXT[], NULL, 'dynamic_entities', CURRENT_TIMESTAMP),
  ('org.records', 'WEB_ORG', NULL, '{"en":"Records","hi":"रिकॉर्ड","mr":"नोंदी"}'::jsonb, NULL, NULL, 60, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org.insights', 'WEB_ORG', NULL, '{"en":"Insights","hi":"इनसाइट","mr":"माहिती"}'::jsonb, NULL, NULL, 70, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-reports', 'WEB_ORG', 'org.insights', '{"en":"Reports & analytics","hi":"रिपोर्ट और विश्लेषण","mr":"अहवाल आणि विश्लेषण"}'::jsonb, 'FileBarChart', '/org/reports', 10, ARRAY['report.standard.view', 'dashboard.org.view']::TEXT[], NULL, 'reports', CURRENT_TIMESTAMP),
  ('org-builder', 'WEB_ORG', 'org.insights', '{"en":"Report builder","hi":"रिपोर्ट बिल्डर","mr":"अहवाल बिल्डर"}'::jsonb, 'BarChart3', '/org/reports/builder', 20, ARRAY['report.builder.use']::TEXT[], NULL, 'report_builder', CURRENT_TIMESTAMP),
  ('org.admin', 'WEB_ORG', NULL, '{"en":"Administration","hi":"प्रशासन","mr":"प्रशासन"}'::jsonb, NULL, NULL, 80, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-subscription', 'WEB_ORG', 'org.admin', '{"en":"Subscription & usage","hi":"सदस्यता और उपयोग","mr":"सदस्यता आणि वापर"}'::jsonb, 'Gauge', '/org/subscription', 10, ARRAY['org.profile.view', 'org.profile.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-users', 'WEB_ORG', 'org.admin', '{"en":"Users & licences","hi":"उपयोगकर्ता और लाइसेंस","mr":"वापरकर्ते आणि परवाने"}'::jsonb, 'UserPlus', '/org/users', 20, ARRAY['employee.record.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-calendars', 'WEB_ORG', 'org.admin', '{"en":"Calendars, shifts & holidays","hi":"कैलेंडर, शिफ्ट और छुट्टियाँ","mr":"दिनदर्शिका, शिफ्ट आणि सुट्ट्या"}'::jsonb, 'CalendarDays', '/org/settings/calendars', 30, ARRAY['org.calendar.view', 'org.calendar.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-settings', 'WEB_ORG', 'org.admin', '{"en":"Organization settings","hi":"संगठन सेटिंग","mr":"संस्था सेटिंग्ज"}'::jsonb, 'Settings', '/org/settings', 40, ARRAY['org.profile.view', 'org.profile.manage', 'org.policy.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-modules', 'WEB_ORG', 'org.admin', '{"en":"Module settings","hi":"मॉड्यूल सेटिंग","mr":"मॉड्यूल सेटिंग्ज"}'::jsonb, 'ToggleRight', '/org/settings/modules', 50, ARRAY['org.module.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-integrations', 'WEB_ORG', 'org.admin', '{"en":"Webhooks & API","hi":"वेबहुक और API","mr":"वेबहुक आणि API"}'::jsonb, 'Plug', '/org/integrations', 60, ARRAY['integration.webhook.manage', 'integration.apikey.manage']::TEXT[], NULL, 'integrations', CURRENT_TIMESTAMP),
  ('org-audit', 'WEB_ORG', 'org.admin', '{"en":"Audit logs","hi":"ऑडिट लॉग","mr":"लेखापरीक्षण नोंदी"}'::jsonb, 'ScrollText', '/org/audit', 70, ARRAY['audit.log.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-config', 'WEB_ORG', 'org.admin', '{"en":"Config history","hi":"कॉन्फ़िगरेशन इतिहास","mr":"संरचना इतिहास"}'::jsonb, 'FileClock', '/org/config-history', 80, ARRAY['config.version.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr.team', 'WEB_MANAGER', NULL, '{"en":"My team","hi":"मेरी टीम","mr":"माझी टीम"}'::jsonb, NULL, NULL, 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-dash', 'WEB_MANAGER', 'mgr.team', '{"en":"Dashboard","hi":"डैशबोर्ड","mr":"डॅशबोर्ड"}'::jsonb, 'LayoutDashboard', '/mgr', 10, ARRAY['dashboard.team.view', 'portal.manager.access']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-team', 'WEB_MANAGER', 'mgr.team', '{"en":"Team live status","hi":"टीम की लाइव स्थिति","mr":"टीमची थेट स्थिती"}'::jsonb, 'Activity', '/mgr/team', 20, ARRAY['gps.live.view']::TEXT[], NULL, 'gps_tracking', CURRENT_TIMESTAMP),
  ('mgr-location', 'WEB_MANAGER', 'mgr.team', '{"en":"Team location","hi":"टीम लोकेशन","mr":"टीमचे स्थान"}'::jsonb, 'MapPin', '/mgr/location', 30, ARRAY['gps.live.view', 'gps.timeline.view']::TEXT[], NULL, 'gps_tracking', CURRENT_TIMESTAMP),
  ('mgr-attendance', 'WEB_MANAGER', 'mgr.team', '{"en":"Attendance","hi":"उपस्थिति","mr":"उपस्थिती"}'::jsonb, 'CalendarCheck', '/mgr/attendance', 40, ARRAY['att.record.view']::TEXT[], NULL, 'attendance', CURRENT_TIMESTAMP),
  ('mgr.work', 'WEB_MANAGER', NULL, '{"en":"Work","hi":"काम","mr":"काम"}'::jsonb, NULL, NULL, 20, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-approvals', 'WEB_MANAGER', 'mgr.work', '{"en":"Approvals inbox","hi":"अनुमोदन इनबॉक्स","mr":"मंजुरी इनबॉक्स"}'::jsonb, 'Inbox', '/mgr/approvals', 10, ARRAY['approval.inbox.view', 'approval.request.act']::TEXT[], NULL, 'approvals', CURRENT_TIMESTAMP),
  ('mgr-beat', 'WEB_MANAGER', 'mgr.work', '{"en":"Beat plan approval","hi":"बीट प्लान अनुमोदन","mr":"बीट प्लॅन मंजुरी"}'::jsonb, 'Route', '/mgr/beat-plans', 20, ARRAY['plan.record.approve', 'plan.record.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-plan-builder', 'WEB_MANAGER', 'mgr.work', '{"en":"Plan builder","hi":"प्लान बिल्डर","mr":"प्लॅन बिल्डर"}'::jsonb, 'CalendarRange', '/mgr/plan-builder', 30, ARRAY['plan.record.create', 'plan.record.edit']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-daily-publish', 'WEB_MANAGER', 'mgr.work', '{"en":"Daily plan publish","hi":"दैनिक प्लान प्रकाशन","mr":"दैनंदिन प्लॅन प्रकाशन"}'::jsonb, 'Send', '/mgr/daily-plans', 40, ARRAY['plan.record.publish']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-targets', 'WEB_MANAGER', 'mgr.work', '{"en":"Team targets","hi":"टीम लक्ष्य","mr":"टीम लक्ष्य"}'::jsonb, 'Target', '/mgr/targets', 50, ARRAY['target.record.view', 'target.record.allocate']::TEXT[], NULL, 'targets', CURRENT_TIMESTAMP),
  ('mgr-exceptions', 'WEB_MANAGER', 'mgr.work', '{"en":"Exceptions","hi":"अपवाद","mr":"अपवाद"}'::jsonb, 'AlertTriangle', '/mgr/exceptions', 60, ARRAY['exception.record.view', 'exception.record.action']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-replanning', 'WEB_MANAGER', 'mgr.work', '{"en":"Absence replanning","hi":"अनुपस्थिति पुनर्योजना","mr":"गैरहजेरी पुनर्नियोजन"}'::jsonb, 'UserX', '/mgr/replanning', 70, ARRAY['replan.record.manage']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-issues', 'WEB_MANAGER', 'mgr.work', '{"en":"Issues","hi":"समस्याएँ","mr":"अडचणी"}'::jsonb, 'MessageSquareWarning', '/mgr/issues', 80, ARRAY['issue.record.view', 'issue.record.respond']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-week-closure', 'WEB_MANAGER', 'mgr.work', '{"en":"Week closure","hi":"सप्ताह समापन","mr":"आठवडा समाप्ती"}'::jsonb, 'CalendarCheck2', '/mgr/week-closure', 90, ARRAY['period.record.close']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-visits', 'WEB_MANAGER', 'mgr.work', '{"en":"Visit monitoring","hi":"विज़िट निगरानी","mr":"भेटींचे निरीक्षण"}'::jsonb, 'ClipboardCheck', '/mgr/visits', 100, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', CURRENT_TIMESTAMP),
  ('mgr-tasks', 'WEB_MANAGER', 'mgr.work', '{"en":"Task assignment","hi":"कार्य असाइनमेंट","mr":"काम सोपवणी"}'::jsonb, 'ListTodo', '/mgr/tasks', 110, ARRAY['task.record.create', 'task.record.view']::TEXT[], NULL, 'tasks', CURRENT_TIMESTAMP),
  ('mgr.performance', 'WEB_MANAGER', NULL, '{"en":"Performance","hi":"प्रदर्शन","mr":"कामगिरी"}'::jsonb, NULL, NULL, 30, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-perf', 'WEB_MANAGER', 'mgr.performance', '{"en":"Employee performance","hi":"कर्मचारी प्रदर्शन","mr":"कर्मचारी कामगिरी"}'::jsonb, 'TrendingUp', '/mgr/performance', 10, ARRAY['dashboard.team.view', 'report.standard.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-reports', 'WEB_MANAGER', 'mgr.performance', '{"en":"Team reports","hi":"टीम रिपोर्ट","mr":"टीम अहवाल"}'::jsonb, 'FileBarChart', '/mgr/reports', 20, ARRAY['report.standard.view']::TEXT[], NULL, 'reports', CURRENT_TIMESTAMP),
  ('me.work', 'WEB_EMPLOYEE', NULL, '{"en":"My work","hi":"मेरा काम","mr":"माझे काम"}'::jsonb, NULL, NULL, 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('me-dash', 'WEB_EMPLOYEE', 'me.work', '{"en":"My dashboard","hi":"मेरा डैशबोर्ड","mr":"माझा डॅशबोर्ड"}'::jsonb, 'LayoutDashboard', '/me', 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('me-beat', 'WEB_EMPLOYEE', 'me.work', '{"en":"My beat plan","hi":"मेरा बीट प्लान","mr":"माझा बीट प्लॅन"}'::jsonb, 'Route', '/me/beat-plan', 20, ARRAY['plan.record.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('me-targets', 'WEB_EMPLOYEE', 'me.work', '{"en":"My targets","hi":"मेरे लक्ष्य","mr":"माझे लक्ष्य"}'::jsonb, 'Target', '/me/targets', 30, ARRAY['target.record.view']::TEXT[], NULL, 'targets', CURRENT_TIMESTAMP),
  ('me-visits', 'WEB_EMPLOYEE', 'me.work', '{"en":"My visits","hi":"मेरी विज़िट","mr":"माझ्या भेटी"}'::jsonb, 'ClipboardCheck', '/me/visits', 40, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', CURRENT_TIMESTAMP),
  ('me-tasks', 'WEB_EMPLOYEE', 'me.work', '{"en":"My tasks","hi":"मेरे कार्य","mr":"माझी कामे"}'::jsonb, 'ListTodo', '/me/tasks', 50, ARRAY['task.record.view']::TEXT[], NULL, 'tasks', CURRENT_TIMESTAMP),
  ('me.me', 'WEB_EMPLOYEE', NULL, '{"en":"Me","hi":"मैं","mr":"मी"}'::jsonb, NULL, NULL, 20, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('me-attendance', 'WEB_EMPLOYEE', 'me.me', '{"en":"My attendance","hi":"मेरी उपस्थिति","mr":"माझी उपस्थिती"}'::jsonb, 'CalendarCheck', '/me/attendance', 10, ARRAY['att.record.view']::TEXT[], NULL, 'attendance', CURRENT_TIMESTAMP),
  ('me-leave', 'WEB_EMPLOYEE', 'me.me', '{"en":"Leave","hi":"छुट्टी","mr":"रजा"}'::jsonb, 'CalendarDays', '/me/leave', 20, ARRAY['leave.request.create']::TEXT[], NULL, 'attendance', CURRENT_TIMESTAMP),
  ('me-expenses', 'WEB_EMPLOYEE', 'me.me', '{"en":"My expenses","hi":"मेरे खर्च","mr":"माझे खर्च"}'::jsonb, 'Receipt', '/me/expenses', 30, ARRAY['exp.claim.submit']::TEXT[], NULL, 'expenses', CURRENT_TIMESTAMP),
  ('me-profile', 'WEB_EMPLOYEE', 'me.me', '{"en":"My profile","hi":"मेरी प्रोफ़ाइल","mr":"माझी प्रोफाइल"}'::jsonb, 'UserRound', '/me/profile', 40, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('home', 'MOBILE_TAB', NULL, '{"en":"Home","hi":"होम","mr":"मुख्यपृष्ठ"}'::jsonb, 'home', 'home', 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('today', 'MOBILE_TAB', NULL, '{"en":"Today","hi":"आज","mr":"आज"}'::jsonb, 'today', 'today', 20, ARRAY[]::TEXT[], 'mobile.visits', 'visits', CURRENT_TIMESTAMP),
  ('outlets', 'MOBILE_TAB', NULL, '{"en":"Outlets","hi":"आउटलेट","mr":"आउटलेट"}'::jsonb, 'storefront', 'outlets', 30, ARRAY[]::TEXT[], 'mobile.customers', 'customers', CURRENT_TIMESTAMP),
  ('sync', 'MOBILE_TAB', NULL, '{"en":"Sync","hi":"सिंक","mr":"सिंक"}'::jsonb, 'sync', 'sync', 40, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('profile', 'MOBILE_DRAWER', NULL, '{"en":"Profile","hi":"प्रोफ़ाइल","mr":"प्रोफाइल"}'::jsonb, 'person', 'profile', 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('attendance', 'MOBILE_DRAWER', NULL, '{"en":"Attendance","hi":"उपस्थिति","mr":"उपस्थिती"}'::jsonb, 'calendar', 'attendance', 20, ARRAY[]::TEXT[], 'mobile.attendance', 'attendance', CURRENT_TIMESTAMP),
  ('approvals', 'MOBILE_DRAWER', NULL, '{"en":"Approvals","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 'checkmark-done', 'approvals', 30, ARRAY['approval.inbox.view']::TEXT[], NULL, 'approvals', CURRENT_TIMESTAMP),
  ('beats', 'MOBILE_DRAWER', NULL, '{"en":"My beats","hi":"मेरे बीट","mr":"माझे बीट"}'::jsonb, 'map', 'beats', 40, ARRAY[]::TEXT[], 'mobile.beats', 'beat_planning', CURRENT_TIMESTAMP),
  ('plans', 'MOBILE_DRAWER', NULL, '{"en":"My plan","hi":"मेरा प्लान","mr":"माझा प्लॅन"}'::jsonb, 'calendar-outline', 'plans', 50, ARRAY[]::TEXT[], 'mobile.plans', 'beat_planning', CURRENT_TIMESTAMP),
  ('targets', 'MOBILE_DRAWER', NULL, '{"en":"My targets","hi":"मेरे लक्ष्य","mr":"माझे लक्ष्य"}'::jsonb, 'trophy', 'targets', 60, ARRAY[]::TEXT[], 'mobile.targets', 'targets', CURRENT_TIMESTAMP),
  ('issues', 'MOBILE_DRAWER', NULL, '{"en":"Issues","hi":"समस्याएँ","mr":"अडचणी"}'::jsonb, 'chatbubbles', 'issues', 70, ARRAY[]::TEXT[], 'mobile.issues', 'beat_planning', CURRENT_TIMESTAMP),
  ('language', 'MOBILE_DRAWER', NULL, '{"en":"Language","hi":"भाषा","mr":"भाषा"}'::jsonb, 'language', 'language', 80, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('security', 'MOBILE_DRAWER', NULL, '{"en":"Security","hi":"सुरक्षा","mr":"सुरक्षा"}'::jsonb, 'shield', 'security', 90, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('updates', 'MOBILE_DRAWER', NULL, '{"en":"Updates","hi":"अपडेट","mr":"अपडेट"}'::jsonb, 'download', 'updates', 100, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('about', 'MOBILE_DRAWER', NULL, '{"en":"About","hi":"जानकारी","mr":"माहिती"}'::jsonb, 'info', 'about', 110, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('logout', 'MOBILE_DRAWER', NULL, '{"en":"Log out","hi":"लॉग आउट","mr":"लॉग आउट"}'::jsonb, 'logout', 'logout', 120, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET "order" = EXCLUDED."order", "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key", "updated_at" = CURRENT_TIMESTAMP;
-- ───────── existing organizations: system roles gain their template's new keys ─────────
CREATE TEMP TABLE "_p8a_tpl" ("key" TEXT PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_p8a_tpl" VALUES
  ('ORG_ADMIN', ARRAY['plan.record.view', 'plan.record.create', 'plan.record.submit', 'plan.record.approve', 'exception.record.action', 'plan.record.edit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.edit', 'target.record.allocate', 'target.record.publish', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close']::TEXT[]),
  ('BUSINESS_HEAD', ARRAY['plan.record.view', 'plan.record.approve', 'exception.record.action', 'plan.record.create', 'plan.record.edit', 'plan.record.submit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.allocate', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close', 'target.record.edit', 'target.record.publish']::TEXT[]),
  ('REGIONAL_MANAGER', ARRAY['plan.record.view', 'plan.record.approve', 'exception.record.action', 'plan.record.create', 'plan.record.edit', 'plan.record.submit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.allocate', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close']::TEXT[]),
  ('MANAGER', ARRAY['plan.record.view', 'plan.record.approve', 'exception.record.action', 'plan.record.create', 'plan.record.edit', 'plan.record.submit', 'plan.record.publish', 'plan.change.request', 'plan.change.approve', 'plan.template.manage', 'target.record.view', 'target.record.allocate', 'exception.record.view', 'replan.record.manage', 'issue.record.view', 'issue.record.create', 'issue.record.respond', 'period.record.close']::TEXT[]),
  ('TEAM_LEADER', ARRAY['plan.record.view', 'plan.record.publish', 'exception.record.view', 'issue.record.view', 'issue.record.create', 'issue.record.respond']::TEXT[]),
  ('DEALER', ARRAY['plan.record.view']::TEXT[]);
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p8a_role_add" ("role_id" UUID PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_p8a_role_add"
SELECT r."id", ARRAY(SELECT k FROM unnest(t."add_keys") k WHERE NOT k = ANY (r."permission_keys"))
  FROM "roles" r JOIN "_p8a_tpl" t ON t."key" = r."key"
 WHERE r."is_system_role" AND r."deleted_at" IS NULL;
DELETE FROM "_p8a_role_add" WHERE cardinality("add_keys") = 0;
UPDATE "roles" r
   SET "permission_keys" = r."permission_keys" || c."add_keys", "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p8a_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Phase 8 planning permissions'
  FROM "roles" r JOIN "_p8a_role_add" c ON c."role_id" = r."id";
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "roles" r JOIN "_p8a_role_add" c ON c."role_id" = r."id" WHERE r."tenant_id" = t."id");
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p8a_role_add";
DROP TABLE "_p8a_tpl";
UPDATE "tenants" t SET "config_version" = t."config_version" + 1;
