-- Phase 9 module 4 (PHASE9_CONTRACT §4): leave balances + append-only ledger, leave requests (workflow leave_request,
-- approval rule leave_manager), leave type rules (master metadata), policy section `leave` + attendance.noCheckInCutoff,
-- replanning events raised by approved leave, gate mobile.leave; one LIVE attendance row per user + date.

-- ───────────────────────────── attendance_days: one live row per user + date ─────────────────────────────
-- A placeholder replaced by a check-in / leave is soft-deleted so the phone's pull gets its tombstone.
DROP INDEX "attendance_days_tenant_id_user_id_date_key";
CREATE INDEX "attendance_days_tenant_id_user_id_date_idx" ON "attendance_days"("tenant_id", "user_id", "date");
CREATE UNIQUE INDEX "attendance_days_live_user_date" ON "attendance_days"("tenant_id", "user_id", "date")
  WHERE "deleted_at" IS NULL;

-- leave days are logged on the attendance day like the other changes
ALTER TABLE "attendance_events" DROP CONSTRAINT "attendance_events_kind_check";
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_kind_check" CHECK ("kind" IN ('CHECK_IN', 'CHECK_OUT',
  'BREAK_START', 'BREAK_END', 'AUTO_CHECKOUT', 'CORRECTION_APPLIED', 'STATUS_RECOMPUTED', 'DAY_CLOSED', 'LEAVE_APPLIED',
  'LEAVE_REMOVED'));

-- ───────────────────────────── replanning_events.leave_request_id ─────────────────────────────
ALTER TABLE "replanning_events" ADD COLUMN "leave_request_id" UUID;
CREATE INDEX "replanning_events_leave_request_idx" ON "replanning_events"("tenant_id", "leave_request_id")
  WHERE "leave_request_id" IS NOT NULL;

-- ───────────────────────────── leave_balances ─────────────────────────────
CREATE TABLE "leave_balances" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "type_code" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "opening" DECIMAL(7,2) NOT NULL DEFAULT 0,
  "accrued" DECIMAL(7,2) NOT NULL DEFAULT 0,
  "used" DECIMAL(7,2) NOT NULL DEFAULT 0,
  "pending" DECIMAL(7,2) NOT NULL DEFAULT 0,
  "adjusted" DECIMAL(7,2) NOT NULL DEFAULT 0,
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "leave_balances_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "leave_balances_pending_check" CHECK ("pending" >= 0)
);
CREATE UNIQUE INDEX "leave_balances_tenant_id_id_key" ON "leave_balances"("tenant_id", "id");
CREATE UNIQUE INDEX "leave_balances_tenant_id_user_id_type_code_year_key" ON "leave_balances"("tenant_id", "user_id", "type_code", "year");
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── leave_accruals (append-only ledger) ─────────────────────────────
CREATE TABLE "leave_accruals" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "type_code" TEXT NOT NULL,
  "year" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "amount" DECIMAL(7,2) NOT NULL,
  "period_key" TEXT,
  "reason" TEXT,
  "request_id" UUID,
  "actor_user_id" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "leave_accruals_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "leave_accruals_kind_check" CHECK ("kind" IN ('ACCRUAL', 'USE', 'RESTORE', 'ADJUST', 'CARRY_FORWARD', 'LAPSE', 'PENDING_HOLD', 'PENDING_RELEASE'))
);
ALTER TABLE "leave_accruals" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
ALTER TABLE "leave_balances" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX "leave_accruals_tenant_id_id_key" ON "leave_accruals"("tenant_id", "id");
CREATE INDEX "leave_accruals_tenant_id_user_id_type_code_year_created_at_idx" ON "leave_accruals"("tenant_id", "user_id", "type_code", "year", "created_at");
-- job postings happen once per employee, type, year, kind and period (accrual month / year end)
CREATE UNIQUE INDEX "leave_accruals_period_once" ON "leave_accruals"("tenant_id", "user_id", "type_code", "year", "kind", "period_key")
  WHERE "period_key" IS NOT NULL;
ALTER TABLE "leave_accruals" ADD CONSTRAINT "leave_accruals_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "leave_accruals" ADD CONSTRAINT "leave_accruals_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── leave_requests ─────────────────────────────
CREATE TABLE "leave_requests" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "type_code" TEXT NOT NULL,
  "from_date" DATE NOT NULL,
  "to_date" DATE NOT NULL,
  "from_half" TEXT,
  "to_half" TEXT,
  "days" DECIMAL(6,2) NOT NULL,
  "day_list" JSONB NOT NULL DEFAULT '[]',
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "reason" TEXT NOT NULL,
  "document_file_id" UUID,
  "approval_request_id" UUID,
  "decided_by" UUID,
  "decided_at" TIMESTAMPTZ(3),
  "decision_comment" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sync_xid" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "leave_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "leave_requests_range_check" CHECK ("to_date" >= "from_date"),
  CONSTRAINT "leave_requests_half_check" CHECK (("from_half" IS NULL OR "from_half" IN ('FIRST', 'SECOND'))
                                              AND ("to_half" IS NULL OR "to_half" IN ('FIRST', 'SECOND')))
);
CREATE UNIQUE INDEX "leave_requests_tenant_id_id_key" ON "leave_requests"("tenant_id", "id");
CREATE INDEX "leave_requests_tenant_id_user_id_from_date_idx" ON "leave_requests"("tenant_id", "user_id", "from_date");
CREATE INDEX "leave_requests_tenant_id_status_created_at_idx" ON "leave_requests"("tenant_id", "status", "created_at");
CREATE INDEX "leave_requests_tenant_id_user_id_sync_xid_id_idx" ON "leave_requests"("tenant_id", "user_id", "sync_xid", "id");
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
CREATE TRIGGER "leave_requests_sync_xid" BEFORE INSERT OR UPDATE ON "leave_requests"
  FOR EACH ROW EXECUTE FUNCTION set_sync_xid();

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['leave_balances', 'leave_accruals', 'leave_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON "leave_balances" TO beatplan_app;
GRANT SELECT, INSERT ON "leave_accruals" TO beatplan_app;
GRANT SELECT, INSERT, UPDATE ON "leave_requests" TO beatplan_app;

-- ───────────────────────────── policy section `leave` belongs to the attendance module ─────────────────────────────
UPDATE "feature_catalogue" SET "policy_sections" = ARRAY['attendance', 'leave']::TEXT[] WHERE "key" = 'attendance';

-- ───────────────────────────── masters: leave_type rules (prisma/seed-masters.ts) ─────────────────────────────
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p9_leave_type" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_leave_type" VALUES
  ('CASUAL', 1, '{"en":"Casual","hi":"आकस्मिक","mr":"नैमित्तिक"}'::jsonb, NULL, '{"accrualPerMonth":1,"maxPerYear":12,"carryForward":false,"paid":true,"halfDayAllowed":true}'::jsonb),
  ('SICK', 2, '{"en":"Sick","hi":"बीमारी","mr":"आजारपण"}'::jsonb, NULL, '{"accrualPerMonth":0.5,"maxPerYear":6,"carryForward":false,"paid":true,"halfDayAllowed":true,"documentAfterDays":2}'::jsonb),
  ('EARNED', 3, '{"en":"Earned","hi":"अर्जित","mr":"अर्जित"}'::jsonb, NULL, '{"accrualPerMonth":1.25,"maxPerYear":15,"carryForward":true,"carryForwardMax":30,"paid":true,"halfDayAllowed":false}'::jsonb),
  ('UNPAID', 4, '{"en":"Unpaid","hi":"अवैतनिक","mr":"बिनपगारी"}'::jsonb, NULL, '{"accrualPerMonth":0,"paid":false,"halfDayAllowed":true,"allowNegative":true}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'leave_type', '{"en":"Leave type","hi":"छुट्टी का प्रकार","mr":"रजेचा प्रकार"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'leave_type');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_leave_type" v
 WHERE l."key" = 'leave_type' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_leave_type" v
 WHERE l."id" = mv."list_id" AND l."key" = 'leave_type' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'leave_type'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'leave_type', 'labels', '{"en":"Leave type","hi":"छुट्टी का प्रकार","mr":"रजेचा प्रकार"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_leave_type" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_leave_type";
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── policy fields (prisma/seed-policy.ts) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('attendance.noCheckInCutoff', 'attendance', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"11:00"'::jsonb, '{"en":"No check-in by this time starts absence replanning (empty = off)"}'::jsonb, NULL, true, 670, true, CURRENT_TIMESTAMP),
  ('leave.allowNegative', 'leave', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Allow leave beyond the balance"}'::jsonb, NULL, false, 680, true, CURRENT_TIMESTAMP),
  ('leave.backdateDays', 'leave', 'number', ARRAY[]::TEXT[], 0, 90, true, 'days', '7'::jsonb, '{"en":"Leave can be applied for past days up to"}'::jsonb, NULL, false, 690, true, CURRENT_TIMESTAMP),
  ('leave.yearStartMonth', 'leave', 'number', ARRAY[]::TEXT[], 1, 12, true, NULL, '1'::jsonb, '{"en":"Leave year starts in month"}'::jsonb, NULL, true, 700, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────────────────────── workflow leave_request + rule leave_manager ─────────────────────────────
CREATE TEMP TABLE "_p9_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);
INSERT INTO "_p9_workflows" VALUES
  ('leave_request', '{"en":"Leave request","hi":"छुट्टी अनुरोध","mr":"रजा विनंती"}'::jsonb, '{"states":[{"code":"PENDING","category":"OPEN","labels":{"en":"Pending","hi":"लंबित","mr":"प्रलंबित"},"color":"#64748B","initial":true},{"code":"APPROVED","category":"DONE","labels":{"en":"Approved","hi":"स्वीकृत","mr":"मंजूर"},"color":"#16A34A"},{"code":"REJECTED","category":"CANCELLED","labels":{"en":"Rejected","hi":"अस्वीकृत","mr":"नाकारले"},"color":"#DC2626","terminal":true},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"},"color":"#DC2626","terminal":true}],"transitions":[{"from":"PENDING","to":"APPROVED","action":"request","labels":{"en":"Approve leave","hi":"छुट्टी स्वीकृत करें","mr":"रजा मंजूर करा"}},{"from":"PENDING","to":"REJECTED","action":"reject","labels":{"en":"Reject","hi":"अस्वीकार करें","mr":"नाकारा"},"reasonRequired":true},{"from":"PENDING","to":"CANCELLED","action":"cancel","labels":{"en":"Withdraw","hi":"वापस लें","mr":"मागे घ्या"}},{"from":"APPROVED","to":"CANCELLED","action":"cancel_approved","labels":{"en":"Cancel approved leave","hi":"स्वीकृत छुट्टी रद्द करें","mr":"मंजूर रजा रद्द करा"}}]}'::jsonb);
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key", 1, true, w."definition", w."labels", 'Phase 9 default workflow'
  FROM "tenants" t CROSS JOIN "_p9_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key");
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}',
         COALESCE(tt."bundle"->'workflows', '[]'::jsonb) || COALESCE((
           SELECT jsonb_agg(jsonb_build_object('key', w."key", 'labels', w."labels", 'definition', w."definition") ORDER BY w."key")
             FROM "_p9_workflows" w
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle"->'workflows', '[]'::jsonb)) e WHERE e->>'key' = w."key")
         ), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_workflows";
CREATE TEMP TABLE "_p9_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);
INSERT INTO "_p9_rules" VALUES
  ('leave_manager', '{"en":"Leave — reporting manager approves","hi":"छुट्टी — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"रजा — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'leave_request', '{"triggerActions":["request"],"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":24,"reminderHours":[12],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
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

-- ───────────────────────────── gate mobile.leave ─────────────────────────────
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.leave', ARRAY['leave.request.create', 'att.record.mark']::TEXT[], 'Leave: balances, apply / withdraw (online or sync leave_request), leave pull dataset')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
-- every organization re-reads its menu and permissions (served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
