-- Phase 8 module 3 (PHASE8_CONTRACT §4 / §11.3): targets cascaded down the reporting tree, allocation history, KPI
-- definitions (BUILD_GUIDE I.7.1 catalogue) with versions, KPI snapshots.

-- CreateTable
CREATE TABLE "targets" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "node_id" UUID NOT NULL,
    "type_code" TEXT NOT NULL,
    "value" DECIMAL(18,2) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "notes" TEXT,
    "approval_request_id" UUID,
    "published_by" UUID,
    "published_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "target_allocations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "target_id" UUID NOT NULL,
    "parent_allocation_id" UUID,
    "node_id" UUID,
    "user_id" UUID,
    "value" DECIMAL(18,2) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "target_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "target_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "target_id" UUID NOT NULL,
    "allocation_id" UUID,
    "action" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" TEXT,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "target_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_definitions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "unit" TEXT NOT NULL,
    "aggregation" TEXT NOT NULL,
    "definition" JSONB NOT NULL DEFAULT '{}',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kpi_definitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kpi_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kpi_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_snapshots" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "subject_kind" TEXT NOT NULL,
    "subject_id" UUID NOT NULL,
    "kpi_code" TEXT NOT NULL,
    "target_value" DECIMAL(18,2),
    "planned_value" DECIMAL(18,2),
    "actual_value" DECIMAL(18,2),
    "gap" DECIMAL(18,2),
    "achievement_pct" DECIMAL(9,2),
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kpi_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "targets_tenant_id_period_id_idx" ON "targets"("tenant_id", "period_id");

-- CreateIndex
CREATE UNIQUE INDEX "targets_tenant_id_id_key" ON "targets"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "target_allocations_tenant_id_target_id_idx" ON "target_allocations"("tenant_id", "target_id");

-- CreateIndex
CREATE INDEX "target_allocations_tenant_id_user_id_idx" ON "target_allocations"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "target_allocations_tenant_id_id_key" ON "target_allocations"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "target_history_tenant_id_target_id_created_at_idx" ON "target_history"("tenant_id", "target_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_definitions_tenant_id_code_key" ON "kpi_definitions"("tenant_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_definitions_tenant_id_id_key" ON "kpi_definitions"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_versions_tenant_id_kpi_id_version_key" ON "kpi_versions"("tenant_id", "kpi_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_snapshots_tenant_id_period_id_subject_kind_subject_id_k_key" ON "kpi_snapshots"("tenant_id", "period_id", "subject_kind", "subject_id", "kpi_code");


-- composite tenant FKs + shape checks
ALTER TABLE "targets" ADD CONSTRAINT "targets_period_fk" FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "targets" ADD CONSTRAINT "targets_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "targets" ADD CONSTRAINT "targets_value_check" CHECK ("value" >= 0);
ALTER TABLE "targets" ADD CONSTRAINT "targets_status_check" CHECK ("status" IN ('DRAFT', 'PENDING_APPROVAL', 'PUBLISHED'));
CREATE UNIQUE INDEX "targets_one_live" ON "targets"("tenant_id", "period_id", "node_id", "type_code") WHERE "deleted_at" IS NULL;
ALTER TABLE "target_allocations" ADD CONSTRAINT "target_allocations_target_fk" FOREIGN KEY ("tenant_id", "target_id") REFERENCES "targets"("tenant_id", "id");
ALTER TABLE "target_allocations" ADD CONSTRAINT "target_allocations_parent_fk" FOREIGN KEY ("tenant_id", "parent_allocation_id") REFERENCES "target_allocations"("tenant_id", "id");
ALTER TABLE "target_allocations" ADD CONSTRAINT "target_allocations_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "target_allocations" ADD CONSTRAINT "target_allocations_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "target_allocations" ADD CONSTRAINT "target_allocations_subject_check" CHECK (("node_id" IS NULL) <> ("user_id" IS NULL));
ALTER TABLE "target_allocations" ADD CONSTRAINT "target_allocations_value_check" CHECK ("value" >= 0);
CREATE UNIQUE INDEX "target_allocations_one_node" ON "target_allocations"("tenant_id", "target_id", "node_id") WHERE "deleted_at" IS NULL AND "node_id" IS NOT NULL;
CREATE UNIQUE INDEX "target_allocations_one_user" ON "target_allocations"("tenant_id", "target_id", "user_id") WHERE "deleted_at" IS NULL AND "user_id" IS NOT NULL;
ALTER TABLE "target_history" ADD CONSTRAINT "target_history_target_fk" FOREIGN KEY ("tenant_id", "target_id") REFERENCES "targets"("tenant_id", "id");
ALTER TABLE "kpi_versions" ADD CONSTRAINT "kpi_versions_kpi_fk" FOREIGN KEY ("tenant_id", "kpi_id") REFERENCES "kpi_definitions"("tenant_id", "id");
ALTER TABLE "kpi_snapshots" ADD CONSTRAINT "kpi_snapshots_period_fk" FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "kpi_snapshots" ADD CONSTRAINT "kpi_snapshots_subject_check" CHECK ("subject_kind" IN ('NODE', 'USER'));

-- RLS: FORCE + tenant isolation policy
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['targets', 'target_allocations', 'target_history', 'kpi_definitions', 'kpi_versions', 'kpi_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON "targets", "target_allocations", "kpi_definitions" TO beatplan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "kpi_snapshots" TO beatplan_app;
-- history tables are append-only for the API role
GRANT SELECT, INSERT ON "target_history", "kpi_versions" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "target_history", "kpi_versions" FROM beatplan_app;
REVOKE DELETE ON TABLE "targets", "target_allocations", "kpi_definitions" FROM beatplan_app;

-- ───────────────────────────── KPI catalogue back-fill (scripts/gen-phase8-sql.ts --part kpis) ─────────────────────────────
CREATE TEMP TABLE "_p8_kpis" ("code" TEXT PRIMARY KEY, "labels" JSONB, "unit" TEXT, "aggregation" TEXT, "definition" JSONB, "sort_order" INT);
INSERT INTO "_p8_kpis" VALUES
  ('attendance_pct', '{"en":"Attendance %","hi":"उपस्थिति %","mr":"उपस्थिती %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"ATTENDANCE","numerator":"present_days","denominator":"working_days","phase":9}'::jsonb, 10),
  ('planned_visits', '{"en":"Planned visits","hi":"नियोजित विज़िट","mr":"नियोजित भेटी"}'::jsonb, 'COUNT', 'SUM', '{"source":"PLAN_ITEMS","itemType":"VISIT","planStates":"APPROVED_OR_RUNNING"}'::jsonb, 20),
  ('completed_visits', '{"en":"Completed visits","hi":"पूर्ण विज़िट","mr":"पूर्ण भेटी"}'::jsonb, 'COUNT', 'SUM', '{"source":"VISITS","category":"DONE"}'::jsonb, 30),
  ('visit_adherence_pct', '{"en":"Visit adherence %","hi":"विज़िट अनुपालन %","mr":"भेट अनुपालन %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"RATIO","numerator":"completed_planned_visits","denominator":"planned_visits"}'::jsonb, 40),
  ('productive_visit_pct', '{"en":"Productive visit %","hi":"उत्पादक विज़िट %","mr":"उत्पादक भेटी %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"RATIO","numerator":"productive_visits","denominator":"completed_visits","productive":"visit_outcome.metadata.productive"}'::jsonb, 50),
  ('coverage_pct', '{"en":"Coverage %","hi":"कवरेज %","mr":"कव्हरेज %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"RATIO","numerator":"customers_visited","denominator":"customers_in_scope"}'::jsonb, 60),
  ('missed_visits', '{"en":"Missed visits","hi":"छूटी विज़िट","mr":"चुकलेल्या भेटी"}'::jsonb, 'COUNT', 'SUM', '{"source":"PLAN_ITEMS","state":"MISSED"}'::jsonb, 70),
  ('pending_visits', '{"en":"Pending visits","hi":"लंबित विज़िट","mr":"प्रलंबित भेटी"}'::jsonb, 'COUNT', 'SUM', '{"source":"PLAN_ITEMS","state":"PENDING"}'::jsonb, 80),
  ('carry_forward_count', '{"en":"Carry-forward count","hi":"आगे बढ़ाई गई विज़िट","mr":"पुढे ढकललेल्या भेटी"}'::jsonb, 'COUNT', 'SUM', '{"source":"PLAN_ITEMS","state":"CARRIED_FORWARD"}'::jsonb, 90),
  ('unplanned_visits', '{"en":"Unplanned visits","hi":"अनियोजित विज़िट","mr":"अनियोजित भेटी"}'::jsonb, 'COUNT', 'SUM', '{"source":"VISITS","category":"DONE","planned":false}'::jsonb, 100),
  ('sales_value', '{"en":"Sales value","hi":"बिक्री मूल्य","mr":"विक्री मूल्य"}'::jsonb, 'CURRENCY', 'SUM', '{"source":"VISIT_FORM_FIELD","field":"orderValue","laterSource":"orders (Phase 13)"}'::jsonb, 110),
  ('order_count', '{"en":"Order count","hi":"ऑर्डर संख्या","mr":"ऑर्डर संख्या"}'::jsonb, 'COUNT', 'SUM', '{"source":"VISIT_OUTCOME","outcome":"ORDER"}'::jsonb, 120),
  ('collection_value', '{"en":"Collection value","hi":"वसूली राशि","mr":"वसुली रक्कम"}'::jsonb, 'CURRENCY', 'SUM', '{"source":"VISIT_FORM_FIELD","field":"collectionAmount","laterSource":"collections (Phase 13)"}'::jsonb, 130),
  ('new_customers', '{"en":"New customers","hi":"नए ग्राहक","mr":"नवीन ग्राहक"}'::jsonb, 'COUNT', 'SUM', '{"source":"CUSTOMERS","verified":true}'::jsonb, 140),
  ('activities_done', '{"en":"Activities done","hi":"पूर्ण गतिविधियाँ","mr":"पूर्ण उपक्रम"}'::jsonb, 'COUNT', 'SUM', '{"source":"PLAN_ITEMS","itemType":"ACTIVITY","state":"EXECUTED"}'::jsonb, 150),
  ('target_achievement_pct', '{"en":"Target achievement %","hi":"लक्ष्य उपलब्धि %","mr":"लक्ष्य साध्य %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"TARGET","numerator":"actual","denominator":"target"}'::jsonb, 160),
  ('gap', '{"en":"Gap","hi":"अंतर","mr":"तफावत"}'::jsonb, 'COUNT', 'SUM', '{"source":"TARGET","formula":"target - actual"}'::jsonb, 170),
  ('task_completion_pct', '{"en":"Task completion %","hi":"कार्य पूर्णता %","mr":"कार्य पूर्णता %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"TASKS","phase":9}'::jsonb, 180),
  ('approval_turnaround', '{"en":"Approval turnaround","hi":"स्वीकृति समय","mr":"मंजुरी वेळ"}'::jsonb, 'DURATION', 'AVG', '{"source":"APPROVALS","phase":11}'::jsonb, 190),
  ('distance_travelled', '{"en":"Distance travelled","hi":"तय दूरी","mr":"प्रवास अंतर"}'::jsonb, 'DISTANCE', 'SUM', '{"source":"TRACKING","phase":9}'::jsonb, 200),
  ('tracking_compliance_pct', '{"en":"Tracking compliance %","hi":"ट्रैकिंग अनुपालन %","mr":"ट्रॅकिंग अनुपालन %"}'::jsonb, 'PERCENT', 'RATIO', '{"source":"TRACKING","phase":9}'::jsonb, 210),
  ('expense_per_visit', '{"en":"Expense per visit","hi":"प्रति विज़िट खर्च","mr":"प्रति भेट खर्च"}'::jsonb, 'CURRENCY', 'RATIO', '{"source":"CLAIMS","phase":9}'::jsonb, 220);
INSERT INTO "kpi_definitions" ("id", "tenant_id", "code", "labels", "unit", "aggregation", "definition", "sort_order")
SELECT gen_random_uuid(), t."id", k."code", k."labels", k."unit", k."aggregation", k."definition", k."sort_order"
  FROM "tenants" t CROSS JOIN "_p8_kpis" k
 WHERE NOT EXISTS (SELECT 1 FROM "kpi_definitions" d WHERE d."tenant_id" = t."id" AND d."code" = k."code");
INSERT INTO "kpi_versions" ("id", "tenant_id", "kpi_id", "version", "definition")
SELECT gen_random_uuid(), d."tenant_id", d."id", 1,
       jsonb_build_object('unit', d."unit", 'aggregation', d."aggregation") || d."definition"
  FROM "kpi_definitions" d
 WHERE NOT EXISTS (SELECT 1 FROM "kpi_versions" v WHERE v."kpi_id" = d."id");
DROP TABLE "_p8_kpis";
