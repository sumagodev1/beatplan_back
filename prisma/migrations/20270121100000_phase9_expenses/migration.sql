-- Phase 9 module 8 (PHASE9_CONTRACT §8): expense policies (versioned), claims + items + append-only history, exports,
-- workflow `expense_claim` v2 (draft → submit → approve → mark_paid; reject / return / withdraw), approval rules
-- expense_claim_over_5000 (two levels) / expense_claim_manager, masters expense_type metadata + expense_export_profile,
-- policy field expense.submitWithinDays, gates mobile.expenses / mobile.expense.submit.

CREATE TABLE "expense_policies" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type_code" TEXT NOT NULL,
  "applies_to" JSONB NOT NULL DEFAULT '{}',
  "period" TEXT NOT NULL,
  "cap_amount" DECIMAL(14,2),
  "rate_per_km" DECIMAL(10,2),
  "receipt_required_above" DECIMAL(14,2),
  "distance_tolerance_pct" INTEGER NOT NULL DEFAULT 10,
  "effective_from" DATE NOT NULL,
  "effective_to" DATE,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expense_policies_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_policies_period_check" CHECK ("period" IN ('PER_ITEM', 'PER_DAY', 'PER_MONTH')),
  CONSTRAINT "expense_policies_dates_check" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from")
);
CREATE UNIQUE INDEX "expense_policies_tenant_id_id_key" ON "expense_policies"("tenant_id", "id");
CREATE UNIQUE INDEX "expense_policies_tenant_id_code_key" ON "expense_policies"("tenant_id", "code");
CREATE INDEX "expense_policies_tenant_id_type_code_active_idx" ON "expense_policies"("tenant_id", "type_code", "active");
ALTER TABLE "expense_policies" ADD CONSTRAINT "expense_policies_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");

CREATE TABLE "expense_policy_versions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "policy_id" UUID NOT NULL,
  "version" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "action" TEXT NOT NULL,
  "reason" TEXT,
  "actor_user_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expense_policy_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "expense_policy_versions_tenant_id_policy_id_version_key" ON "expense_policy_versions"("tenant_id", "policy_id", "version");
ALTER TABLE "expense_policy_versions" ADD CONSTRAINT "expense_policy_versions_policy_fk" FOREIGN KEY ("tenant_id", "policy_id") REFERENCES "expense_policies"("tenant_id", "id");

CREATE TABLE "expense_claims" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "number" TEXT NOT NULL,
  "user_id" UUID NOT NULL,
  "period_from" DATE NOT NULL,
  "period_to" DATE NOT NULL,
  "title" TEXT,
  "status" TEXT NOT NULL,
  "workflow_version" INTEGER NOT NULL DEFAULT 1,
  "currency" TEXT NOT NULL,
  "total_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "approved_amount" DECIMAL(14,2),
  "violation_count" INTEGER NOT NULL DEFAULT 0,
  "approval_request_id" UUID,
  "submitted_at" TIMESTAMPTZ(3),
  "decided_at" TIMESTAMPTZ(3),
  "paid_at" TIMESTAMPTZ(3),
  "exported_at" TIMESTAMPTZ(3),
  "custom_data" JSONB NOT NULL DEFAULT '{}',
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deleted_at" TIMESTAMPTZ(3),
  "sync_xid" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "expense_claims_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_claims_period_check" CHECK ("period_to" >= "period_from")
);
CREATE UNIQUE INDEX "expense_claims_tenant_id_id_key" ON "expense_claims"("tenant_id", "id");
CREATE UNIQUE INDEX "expense_claims_tenant_id_number_key" ON "expense_claims"("tenant_id", "number");
CREATE INDEX "expense_claims_tenant_id_user_id_period_from_idx" ON "expense_claims"("tenant_id", "user_id", "period_from");
CREATE INDEX "expense_claims_tenant_id_status_idx" ON "expense_claims"("tenant_id", "status");
CREATE INDEX "expense_claims_tenant_id_user_id_sync_xid_id_idx" ON "expense_claims"("tenant_id", "user_id", "sync_xid", "id");
ALTER TABLE "expense_claims" ADD CONSTRAINT "expense_claims_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "expense_claims" ADD CONSTRAINT "expense_claims_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
CREATE TRIGGER "expense_claims_sync_xid" BEFORE INSERT OR UPDATE ON "expense_claims" FOR EACH ROW EXECUTE FUNCTION set_sync_xid();

CREATE TABLE "expense_items" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "claim_id" UUID NOT NULL,
  "type_code" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "description" TEXT,
  "distance_km" DECIMAL(10,2),
  "auto_distance_km" DECIMAL(10,2),
  "rate_per_km" DECIMAL(10,2),
  "customer_id" UUID,
  "visit_id" UUID,
  "violations" JSONB NOT NULL DEFAULT '[]',
  "approved_amount" DECIMAL(14,2),
  "comment" TEXT,
  "custom_data" JSONB NOT NULL DEFAULT '{}',
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expense_items_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_items_amount_check" CHECK ("amount" >= 0 AND ("approved_amount" IS NULL OR "approved_amount" >= 0))
);
CREATE UNIQUE INDEX "expense_items_tenant_id_id_key" ON "expense_items"("tenant_id", "id");
CREATE INDEX "expense_items_tenant_id_claim_id_idx" ON "expense_items"("tenant_id", "claim_id");
ALTER TABLE "expense_items" ADD CONSTRAINT "expense_items_claim_fk" FOREIGN KEY ("tenant_id", "claim_id") REFERENCES "expense_claims"("tenant_id", "id");
ALTER TABLE "expense_items" ADD CONSTRAINT "expense_items_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "expense_items" ADD CONSTRAINT "expense_items_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");

CREATE TABLE "expense_claim_history" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "claim_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "action" TEXT,
  "from_state" TEXT,
  "to_state" TEXT,
  "comment" TEXT,
  "data" JSONB NOT NULL DEFAULT '{}',
  "actor_user_id" UUID,
  "source" TEXT NOT NULL DEFAULT 'WEB',
  "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expense_claim_history_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "expense_claim_history_kind_check" CHECK ("kind" IN ('CREATED', 'SAVED', 'TRANSITION', 'ADJUSTED', 'EXPORTED')),
  CONSTRAINT "expense_claim_history_source_check" CHECK ("source" IN ('WEB', 'SYNC', 'JOB', 'SYSTEM'))
);
CREATE INDEX "expense_claim_history_tenant_id_claim_id_at_idx" ON "expense_claim_history"("tenant_id", "claim_id", "at");
ALTER TABLE "expense_claim_history" ADD CONSTRAINT "expense_claim_history_claim_fk" FOREIGN KEY ("tenant_id", "claim_id") REFERENCES "expense_claims"("tenant_id", "id");

CREATE TABLE "expense_exports" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "export_job_id" UUID NOT NULL,
  "claim_ids" UUID[],
  "profile" TEXT NOT NULL,
  "format" TEXT NOT NULL,
  "mark_exported" BOOLEAN NOT NULL DEFAULT false,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "expense_exports_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "expense_exports_tenant_id_created_at_idx" ON "expense_exports"("tenant_id", "created_at");
ALTER TABLE "expense_exports" ADD CONSTRAINT "expense_exports_job_fk" FOREIGN KEY ("tenant_id", "export_job_id") REFERENCES "export_jobs"("tenant_id", "id");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['expense_policies', 'expense_policy_versions', 'expense_claims', 'expense_items',
                           'expense_claim_history', 'expense_exports'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
-- claims are never deleted (soft); history / policy versions / exports are append-only; items of drafts are replaced
REVOKE DELETE ON "expense_claims" FROM beatplan_app;
REVOKE DELETE ON "expense_policies" FROM beatplan_app;
REVOKE UPDATE, DELETE ON "expense_claim_history" FROM beatplan_app;
REVOKE UPDATE, DELETE ON "expense_policy_versions" FROM beatplan_app;
REVOKE UPDATE, DELETE ON "expense_exports" FROM beatplan_app;

-- ───────────────────────────── workflow expense_claim v2 (§8) ─────────────────────────────
-- generated rows: npx tsx scripts/gen-phase9-sql.ts --part workflows --keys expense_claim
CREATE TEMP TABLE "_p9_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);
INSERT INTO "_p9_workflows" VALUES
  ('expense_claim', '{"en":"Expense claim","hi":"व्यय दावा","mr":"खर्च दावा"}'::jsonb, '{"states":[{"code":"DRAFT","category":"OPEN","labels":{"en":"Draft","hi":"ड्राफ़्ट","mr":"मसुदा"},"color":"#64748B","initial":true},{"code":"SUBMITTED","category":"IN_PROGRESS","labels":{"en":"Submitted","hi":"जमा किया","mr":"सादर केले"},"color":"#2563EB"},{"code":"APPROVED","category":"IN_PROGRESS","labels":{"en":"Approved","hi":"स्वीकृत","mr":"मंजूर"},"color":"#2563EB"},{"code":"PAID","category":"DONE","labels":{"en":"Paid","hi":"भुगतान हुआ","mr":"दिले"},"color":"#16A34A","terminal":true},{"code":"REJECTED","category":"CANCELLED","labels":{"en":"Rejected","hi":"अस्वीकृत","mr":"नाकारले"},"color":"#DC2626","terminal":true},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"},"color":"#DC2626","terminal":true}],"transitions":[{"from":"DRAFT","to":"SUBMITTED","action":"submit","labels":{"en":"Submit","hi":"जमा करें","mr":"सादर करा"},"permissions":["exp.claim.submit"]},{"from":"DRAFT","to":"CANCELLED","action":"withdraw","labels":{"en":"Discard","hi":"हटाएँ","mr":"रद्द करा"},"permissions":["exp.claim.submit"]},{"from":"SUBMITTED","to":"DRAFT","action":"withdraw","labels":{"en":"Withdraw","hi":"वापस लें","mr":"मागे घ्या"},"permissions":["exp.claim.submit"]},{"from":"SUBMITTED","to":"APPROVED","action":"approve","labels":{"en":"Approve","hi":"स्वीकृत करें","mr":"मंजूर करा"},"permissions":["exp.claim.approve"]},{"from":"SUBMITTED","to":"REJECTED","action":"reject","labels":{"en":"Reject","hi":"अस्वीकार करें","mr":"नाकारा"},"permissions":["exp.claim.approve"],"reasonRequired":true},{"from":"SUBMITTED","to":"DRAFT","action":"return","labels":{"en":"Return","hi":"लौटाएँ","mr":"परत करा"},"permissions":["exp.claim.approve"],"reasonRequired":true},{"from":"APPROVED","to":"PAID","action":"mark_paid","labels":{"en":"Mark paid","hi":"भुगतान दर्ज करें","mr":"दिले म्हणून नोंदवा"},"permissions":["exp.claim.export"]}]}'::jsonb);
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
-- an organization that already runs the Sumago default (no version published by a person) gets the new default as its
-- next version: the current default version is unpublished first (one published version per organization + key);
-- customized workflows are untouched
UPDATE "workflow_definitions" d
   SET "is_published" = false
 WHERE d."is_published"
   AND d."key" IN (SELECT w."key" FROM "_p9_workflows" w)
   AND NOT EXISTS (SELECT 1 FROM "workflow_definitions" o
                    WHERE o."tenant_id" = d."tenant_id" AND o."key" = d."key" AND o."published_by" IS NOT NULL);
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key",
       COALESCE((SELECT max(d."version") FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key"), 0) + 1,
       true, w."definition", w."labels", 'Phase 9 expense claim workflow (submit / approve / mark paid; reject / return / withdraw)'
  FROM "tenants" t CROSS JOIN "_p9_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d
                    WHERE d."tenant_id" = t."id" AND d."key" = w."key" AND d."published_by" IS NOT NULL);
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}',
         COALESCE((SELECT jsonb_agg(e ORDER BY e->>'key') FROM jsonb_array_elements(COALESCE(tt."bundle"->'workflows', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'expense_claim'), '[]'::jsonb)
         || (SELECT jsonb_build_array(jsonb_build_object('key', w."key", 'labels', w."labels", 'definition', w."definition"))
               FROM "_p9_workflows" w))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_workflows";

-- ───────────────────────────── masters (generated: --part masters --lists expense_type,expense_export_profile) ─────────────────────────────
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p9_expense_type" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_expense_type" VALUES
  ('TA_DA', 1, '{"en":"TA / DA","hi":"टीए / डीए","mr":"टीए / डीए"}'::jsonb, NULL, '{"distanceBased":true,"receiptRequired":false}'::jsonb),
  ('FUEL', 2, '{"en":"Fuel","hi":"ईंधन","mr":"इंधन"}'::jsonb, NULL, '{"distanceBased":true,"receiptRequired":false}'::jsonb),
  ('LODGING', 3, '{"en":"Lodging","hi":"ठहरना","mr":"निवास"}'::jsonb, NULL, '{"distanceBased":false,"receiptRequired":true}'::jsonb),
  ('CLIENT_MEALS', 4, '{"en":"Client meals","hi":"ग्राहक भोजन","mr":"ग्राहक भोजन"}'::jsonb, NULL, '{"distanceBased":false,"receiptRequired":true}'::jsonb),
  ('MISC', 5, '{"en":"Miscellaneous","hi":"विविध","mr":"इतर"}'::jsonb, NULL, '{"distanceBased":false,"receiptRequired":false}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'expense_type', '{"en":"Expense type","hi":"खर्च का प्रकार","mr":"खर्चाचा प्रकार"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'expense_type');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_expense_type" v
 WHERE l."key" = 'expense_type' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_expense_type" v
 WHERE l."id" = mv."list_id" AND l."key" = 'expense_type' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'expense_type'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'expense_type', 'labels', '{"en":"Expense type","hi":"खर्च का प्रकार","mr":"खर्चाचा प्रकार"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_expense_type" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_expense_type";
CREATE TEMP TABLE "_p9_expense_export_profile" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_expense_export_profile" VALUES
  ('PAYROLL', 1, '{"en":"Payroll","hi":"पेरोल","mr":"पगार"}'::jsonb, NULL, '{"level":"CLAIM","columns":["employeeCode","employeeName","claimNumber","periodFrom","periodTo","approvedAmount","currency"]}'::jsonb),
  ('ACCOUNTING', 2, '{"en":"Accounting","hi":"लेखांकन","mr":"लेखा"}'::jsonb, NULL, '{"level":"ITEM","columns":["claimNumber","employeeCode","employeeName","date","typeCode","amount","approvedAmount","distanceKm","description","currency"]}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'expense_export_profile', '{"en":"Expense export profile","hi":"खर्च निर्यात प्रोफ़ाइल","mr":"खर्च निर्यात प्रोफाइल"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'expense_export_profile');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_expense_export_profile" v
 WHERE l."key" = 'expense_export_profile' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_expense_export_profile" v
 WHERE l."id" = mv."list_id" AND l."key" = 'expense_export_profile' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'expense_export_profile'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'expense_export_profile', 'labels', '{"en":"Expense export profile","hi":"खर्च निर्यात प्रोफ़ाइल","mr":"खर्च निर्यात प्रोफाइल"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_expense_export_profile" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_expense_export_profile";
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── policy field (generated: --part policy --paths expense.submitWithinDays) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('expense.submitWithinDays', 'expense', 'number', ARRAY[]::TEXT[], 1, 365, true, 'days', '30'::jsonb, '{"en":"Submit expenses within (days after the expense)"}'::jsonb, NULL, false, 790, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────────────────────── approval rules (generated: --part rules --keys expense_claim_over_5000,expense_claim_manager) ─────────────────────────────
CREATE TEMP TABLE "_p9_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);
INSERT INTO "_p9_rules" VALUES
  ('expense_claim_over_5000', '{"en":"Expense claim above 5000 — two levels approve","hi":"5000 से अधिक व्यय दावा — दो स्तर स्वीकृत करें","mr":"5000 पेक्षा जास्त खर्च दावा — दोन स्तर मंजूर करतात"}'::jsonb, 'expense_claim', '{"triggerActions":["submit"],"condition":{">":[{"var":"totalAmount"},5000]},"priority":10,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":48,"reminderHours":[24],"escalation":"NEXT_LEVEL"},{"route":{"type":"LEVELS_UP","levels":2},"mode":"ANY","slaHours":48,"reminderHours":[24],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb),
  ('expense_claim_manager', '{"en":"Expense claim — reporting manager approves","hi":"व्यय दावा — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"खर्च दावा — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'expense_claim', '{"triggerActions":["submit"],"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":48,"reminderHours":[24],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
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

-- ───────────────────────────── gates ─────────────────────────────
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.expenses', ARRAY['exp.claim.view', 'exp.claim.submit']::TEXT[], 'My expense claims, policy and GPS distance (pull dataset expenses)'),
  ('mobile.expense.submit', ARRAY['exp.claim.submit']::TEXT[], 'Create / edit / submit / withdraw my expense claims (sync entity expense_claim)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
