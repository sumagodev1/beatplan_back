-- Phase 7 module 5 (PHASE7_CONTRACT §4 / §11.5): customer fields, contacts, assignments (history), field history,
-- duplicate review queue, customer code setting, master list customer_class, policy customer.duplicateNameThreshold.

-- AlterTable
ALTER TABLE "customers" ADD COLUMN     "address_line2" TEXT,
ADD COLUMN     "city" TEXT,
ADD COLUMN     "customer_class" TEXT,
ADD COLUMN     "customer_type" TEXT,
ADD COLUMN     "district" TEXT,
ADD COLUMN     "email" TEXT,
ADD COLUMN     "location_accuracy_m" DOUBLE PRECISION,
ADD COLUMN     "location_captured_at" TIMESTAMPTZ(3),
ADD COLUMN     "parent_customer_id" UUID,
ADD COLUMN     "phone_norm" TEXT,
ADD COLUMN     "pin_code" TEXT,
ADD COLUMN     "priority" TEXT,
ADD COLUMN     "source" TEXT,
ADD COLUMN     "state" TEXT,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "tax_id" TEXT,
ADD COLUMN     "tax_id_norm" TEXT,
ADD COLUMN     "territory_node_id" UUID,
ADD COLUMN     "verification_reason" TEXT,
ADD COLUMN     "verification_status" TEXT,
ADD COLUMN     "verified_at" TIMESTAMPTZ(3),
ADD COLUMN     "verified_by" UUID,
ADD COLUMN     "visit_every_days" INTEGER,
ADD COLUMN     "visit_frequency" TEXT;

-- AlterTable
ALTER TABLE "org_settings" ADD COLUMN     "customer_code" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "customer_contacts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "designation" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "customer_contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_assignments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "user_id" UUID,
    "territory_node_id" UUID,
    "valid_from" TIMESTAMPTZ(3) NOT NULL,
    "valid_to" TIMESTAMPTZ(3),
    "reason" TEXT,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "changes" JSONB NOT NULL DEFAULT '[]',
    "reason" TEXT,
    "source" TEXT NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "duplicate_candidates" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "candidate_id" UUID NOT NULL,
    "score" DOUBLE PRECISION,
    "distance_m" DOUBLE PRECISION,
    "matched_on" TEXT[],
    "override_reason" TEXT,
    "remark" TEXT,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "resolution" TEXT,
    "deactivated_id" UUID,
    "resolution_reason" TEXT,
    "resolved_by" UUID,
    "resolved_at" TIMESTAMPTZ(3),
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "duplicate_candidates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_contacts_tenant_id_customer_id_idx" ON "customer_contacts"("tenant_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_contacts_tenant_id_id_key" ON "customer_contacts"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "customer_assignments_tenant_id_customer_id_valid_from_idx" ON "customer_assignments"("tenant_id", "customer_id", "valid_from");

-- CreateIndex
CREATE INDEX "customer_assignments_tenant_id_user_id_idx" ON "customer_assignments"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_assignments_tenant_id_id_key" ON "customer_assignments"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "customer_history_tenant_id_customer_id_created_at_idx" ON "customer_history"("tenant_id", "customer_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "customer_history_tenant_id_id_key" ON "customer_history"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "duplicate_candidates_tenant_id_status_created_at_idx" ON "duplicate_candidates"("tenant_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "duplicate_candidates_tenant_id_id_key" ON "duplicate_candidates"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "duplicate_candidates_tenant_id_customer_id_candidate_id_key" ON "duplicate_candidates"("tenant_id", "customer_id", "candidate_id");

-- CreateIndex
CREATE INDEX "customers_tenant_id_territory_node_id_idx" ON "customers"("tenant_id", "territory_node_id");

-- CreateIndex
CREATE INDEX "customers_tenant_id_phone_norm_idx" ON "customers"("tenant_id", "phone_norm");

-- CreateIndex
CREATE INDEX "customers_tenant_id_tax_id_norm_idx" ON "customers"("tenant_id", "tax_id_norm");

-- CreateIndex
CREATE INDEX "customers_tenant_id_lat_lng_idx" ON "customers"("tenant_id", "lat", "lng");


-- ───────────────────────────── constraints ─────────────────────────────
ALTER TABLE "customers"
  ADD CONSTRAINT "customers_parent_fk" FOREIGN KEY ("tenant_id", "parent_customer_id") REFERENCES "customers"("tenant_id", "id")
    ON DELETE SET NULL ("parent_customer_id"),
  ADD CONSTRAINT "customers_territory_node_fk" FOREIGN KEY ("tenant_id", "territory_node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id")
    ON DELETE SET NULL ("territory_node_id"),
  ADD CONSTRAINT "customers_verified_by_fk" FOREIGN KEY ("tenant_id", "verified_by") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "customers_not_own_parent_chk" CHECK ("parent_customer_id" IS NULL OR "parent_customer_id" <> "id"),
  ADD CONSTRAINT "customers_visit_every_days_chk" CHECK ("visit_every_days" IS NULL OR "visit_every_days" BETWEEN 1 AND 365),
  ADD CONSTRAINT "customers_source_chk" CHECK ("source" IS NULL OR "source" IN ('WEB', 'MOBILE', 'IMPORT', 'SYSTEM'));
-- Both coordinates or none (new rows; existing rows are not re-checked).
ALTER TABLE "customers" ADD CONSTRAINT "customers_location_pair_chk" CHECK (("lat" IS NULL) = ("lng" IS NULL)) NOT VALID;
-- Exact duplicate check on the code (trimmed, upper case).
CREATE INDEX "customers_code_norm_idx" ON "customers"("tenant_id", upper(btrim("code")));

ALTER TABLE "customer_contacts"
  ADD CONSTRAINT "customer_contacts_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE;
CREATE UNIQUE INDEX "customer_contacts_one_primary" ON "customer_contacts"("tenant_id", "customer_id") WHERE "is_primary" AND "deleted_at" IS NULL;

ALTER TABLE "customer_assignments"
  ADD CONSTRAINT "customer_assignments_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "customer_assignments_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "customer_assignments_node_fk" FOREIGN KEY ("tenant_id", "territory_node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id")
    ON DELETE SET NULL ("territory_node_id"),
  ADD CONSTRAINT "customer_assignments_range_chk" CHECK ("valid_to" IS NULL OR "valid_to" >= "valid_from");
-- One open assignment per customer.
CREATE UNIQUE INDEX "customer_assignments_open_key" ON "customer_assignments"("tenant_id", "customer_id") WHERE "valid_to" IS NULL;

ALTER TABLE "customer_history"
  ADD CONSTRAINT "customer_history_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "customer_history_source_chk" CHECK ("source" IN ('WEB', 'MOBILE', 'IMPORT', 'SYSTEM'));

ALTER TABLE "duplicate_candidates"
  ADD CONSTRAINT "duplicate_candidates_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "duplicate_candidates_candidate_fk" FOREIGN KEY ("tenant_id", "candidate_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "duplicate_candidates_status_chk" CHECK ("status" IN ('OPEN', 'NOT_DUPLICATE', 'RESOLVED')),
  ADD CONSTRAINT "duplicate_candidates_resolution_chk" CHECK ("resolution" IS NULL OR "resolution" IN ('NOT_DUPLICATE', 'DEACTIVATE')),
  ADD CONSTRAINT "duplicate_candidates_pair_chk" CHECK ("customer_id" <> "candidate_id");

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_contacts', 'customer_assignments', 'customer_history', 'duplicate_candidates'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "customer_contacts", "customer_assignments", "customer_history", "duplicate_candidates" TO beatplan_app;
-- Contacts and review rows are soft-deleted / resolved; assignments only get their end set; field history is append-only.
REVOKE DELETE ON TABLE "customer_contacts", "customer_assignments", "duplicate_candidates" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "customer_history" FROM beatplan_app;

-- ───────────────────────────── back-fill (owner, outside tenant context) ─────────────────────────────
ALTER TABLE "customers" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "customer_assignments" NO FORCE ROW LEVEL SECURITY;
UPDATE "customers" SET
  "phone_norm" = CASE WHEN length(regexp_replace(coalesce("phone", ''), '\D', '', 'g')) >= 6
                      THEN right(regexp_replace("phone", '\D', '', 'g'), 10) END,
  "source" = coalesce("source", 'SYSTEM')
 WHERE "phone" IS NOT NULL OR "source" IS NULL;
-- Every assigned customer gets its open assignment row (history starts at its creation).
INSERT INTO "customer_assignments" ("id", "tenant_id", "customer_id", "user_id", "valid_from", "reason")
SELECT gen_random_uuid(), c."tenant_id", c."id", c."assigned_user_id", c."created_at", 'Phase 7 back-fill'
  FROM "customers" c
 WHERE c."assigned_user_id" IS NOT NULL AND c."deleted_at" IS NULL;
ALTER TABLE "customer_assignments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "customers" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── policy field (seed-policy.ts, sort 440) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('customer.duplicateNameThreshold', 'customer', 'number', ARRAY[]::TEXT[], 0.5, 1, false, NULL, '0.8'::jsonb, '{"en":"Duplicate name similarity"}'::jsonb, NULL, false, 440, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────────────────────── master list customer_class (scripts/gen-catalogue-delta-sql.ts) ─────────────────────────────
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
  ('org-beat', 'WEB_ORG', 'org.field', '{"en":"Beat plans","hi":"बीट प्लान","mr":"बीट प्लॅन"}'::jsonb, 'Route', '/org/beat-plans', 10, ARRAY['bpl.plan.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('org-tracking', 'WEB_ORG', 'org.field', '{"en":"Live tracking","hi":"लाइव ट्रैकिंग","mr":"थेट ट्रॅकिंग"}'::jsonb, 'MapPin', '/org/tracking', 20, ARRAY['gps.live.view', 'gps.timeline.view']::TEXT[], NULL, 'gps_tracking', CURRENT_TIMESTAMP),
  ('org-attendance', 'WEB_ORG', 'org.field', '{"en":"Attendance & leave","hi":"उपस्थिति और छुट्टी","mr":"उपस्थिती आणि रजा"}'::jsonb, 'CalendarCheck', '/org/attendance', 30, ARRAY['att.record.view']::TEXT[], NULL, 'attendance', CURRENT_TIMESTAMP),
  ('org-visits', 'WEB_ORG', 'org.field', '{"en":"Visits","hi":"विज़िट","mr":"भेटी"}'::jsonb, 'ClipboardCheck', '/org/visits', 40, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', CURRENT_TIMESTAMP),
  ('org-tasks', 'WEB_ORG', 'org.field', '{"en":"Tasks","hi":"कार्य","mr":"कामे"}'::jsonb, 'ListTodo', '/org/tasks', 50, ARRAY['task.record.view']::TEXT[], NULL, 'tasks', CURRENT_TIMESTAMP),
  ('org-expenses', 'WEB_ORG', 'org.field', '{"en":"Expenses & claims","hi":"खर्च और दावे","mr":"खर्च आणि दावे"}'::jsonb, 'Receipt', '/org/expenses', 60, ARRAY['exp.claim.view']::TEXT[], NULL, 'expenses', CURRENT_TIMESTAMP),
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
  ('org-integrations', 'WEB_ORG', 'org.admin', '{"en":"Webhooks & API","hi":"वेबहुक और API","mr":"वेबहुक आणि API"}'::jsonb, 'Plug', '/org/integrations', 50, ARRAY['integration.webhook.manage', 'integration.apikey.manage']::TEXT[], NULL, 'integrations', CURRENT_TIMESTAMP),
  ('org-audit', 'WEB_ORG', 'org.admin', '{"en":"Audit logs","hi":"ऑडिट लॉग","mr":"लेखापरीक्षण नोंदी"}'::jsonb, 'ScrollText', '/org/audit', 60, ARRAY['audit.log.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('org-config', 'WEB_ORG', 'org.admin', '{"en":"Config history","hi":"कॉन्फ़िगरेशन इतिहास","mr":"संरचना इतिहास"}'::jsonb, 'FileClock', '/org/config-history', 70, ARRAY['config.version.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr.team', 'WEB_MANAGER', NULL, '{"en":"My team","hi":"मेरी टीम","mr":"माझी टीम"}'::jsonb, NULL, NULL, 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-dash', 'WEB_MANAGER', 'mgr.team', '{"en":"Dashboard","hi":"डैशबोर्ड","mr":"डॅशबोर्ड"}'::jsonb, 'LayoutDashboard', '/mgr', 10, ARRAY['dashboard.team.view', 'portal.manager.access']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-team', 'WEB_MANAGER', 'mgr.team', '{"en":"Team live status","hi":"टीम की लाइव स्थिति","mr":"टीमची थेट स्थिती"}'::jsonb, 'Activity', '/mgr/team', 20, ARRAY['gps.live.view']::TEXT[], NULL, 'gps_tracking', CURRENT_TIMESTAMP),
  ('mgr-location', 'WEB_MANAGER', 'mgr.team', '{"en":"Team location","hi":"टीम लोकेशन","mr":"टीमचे स्थान"}'::jsonb, 'MapPin', '/mgr/location', 30, ARRAY['gps.live.view', 'gps.timeline.view']::TEXT[], NULL, 'gps_tracking', CURRENT_TIMESTAMP),
  ('mgr-attendance', 'WEB_MANAGER', 'mgr.team', '{"en":"Attendance","hi":"उपस्थिति","mr":"उपस्थिती"}'::jsonb, 'CalendarCheck', '/mgr/attendance', 40, ARRAY['att.record.view']::TEXT[], NULL, 'attendance', CURRENT_TIMESTAMP),
  ('mgr.work', 'WEB_MANAGER', NULL, '{"en":"Work","hi":"काम","mr":"काम"}'::jsonb, NULL, NULL, 20, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-approvals', 'WEB_MANAGER', 'mgr.work', '{"en":"Approvals inbox","hi":"अनुमोदन इनबॉक्स","mr":"मंजुरी इनबॉक्स"}'::jsonb, 'Inbox', '/mgr/approvals', 10, ARRAY['approval.inbox.view', 'approval.request.act']::TEXT[], NULL, 'approvals', CURRENT_TIMESTAMP),
  ('mgr-beat', 'WEB_MANAGER', 'mgr.work', '{"en":"Beat plan approval","hi":"बीट प्लान अनुमोदन","mr":"बीट प्लॅन मंजुरी"}'::jsonb, 'Route', '/mgr/beat-plans', 20, ARRAY['bpl.plan.approve', 'bpl.plan.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('mgr-visits', 'WEB_MANAGER', 'mgr.work', '{"en":"Visit monitoring","hi":"विज़िट निगरानी","mr":"भेटींचे निरीक्षण"}'::jsonb, 'ClipboardCheck', '/mgr/visits', 30, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', CURRENT_TIMESTAMP),
  ('mgr-tasks', 'WEB_MANAGER', 'mgr.work', '{"en":"Task assignment","hi":"कार्य असाइनमेंट","mr":"काम सोपवणी"}'::jsonb, 'ListTodo', '/mgr/tasks', 40, ARRAY['task.record.create', 'task.record.view']::TEXT[], NULL, 'tasks', CURRENT_TIMESTAMP),
  ('mgr.performance', 'WEB_MANAGER', NULL, '{"en":"Performance","hi":"प्रदर्शन","mr":"कामगिरी"}'::jsonb, NULL, NULL, 30, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-perf', 'WEB_MANAGER', 'mgr.performance', '{"en":"Employee performance","hi":"कर्मचारी प्रदर्शन","mr":"कर्मचारी कामगिरी"}'::jsonb, 'TrendingUp', '/mgr/performance', 10, ARRAY['dashboard.team.view', 'report.standard.view']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('mgr-reports', 'WEB_MANAGER', 'mgr.performance', '{"en":"Team reports","hi":"टीम रिपोर्ट","mr":"टीम अहवाल"}'::jsonb, 'FileBarChart', '/mgr/reports', 20, ARRAY['report.standard.view']::TEXT[], NULL, 'reports', CURRENT_TIMESTAMP),
  ('me.work', 'WEB_EMPLOYEE', NULL, '{"en":"My work","hi":"मेरा काम","mr":"माझे काम"}'::jsonb, NULL, NULL, 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('me-dash', 'WEB_EMPLOYEE', 'me.work', '{"en":"My dashboard","hi":"मेरा डैशबोर्ड","mr":"माझा डॅशबोर्ड"}'::jsonb, 'LayoutDashboard', '/me', 10, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('me-beat', 'WEB_EMPLOYEE', 'me.work', '{"en":"My beat plan","hi":"मेरा बीट प्लान","mr":"माझा बीट प्लॅन"}'::jsonb, 'Route', '/me/beat-plan', 20, ARRAY['bpl.plan.view']::TEXT[], NULL, 'beat_planning', CURRENT_TIMESTAMP),
  ('me-visits', 'WEB_EMPLOYEE', 'me.work', '{"en":"My visits","hi":"मेरी विज़िट","mr":"माझ्या भेटी"}'::jsonb, 'ClipboardCheck', '/me/visits', 30, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', CURRENT_TIMESTAMP),
  ('me-tasks', 'WEB_EMPLOYEE', 'me.work', '{"en":"My tasks","hi":"मेरे कार्य","mr":"माझी कामे"}'::jsonb, 'ListTodo', '/me/tasks', 40, ARRAY['task.record.view']::TEXT[], NULL, 'tasks', CURRENT_TIMESTAMP),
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
  ('language', 'MOBILE_DRAWER', NULL, '{"en":"Language","hi":"भाषा","mr":"भाषा"}'::jsonb, 'language', 'language', 50, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('security', 'MOBILE_DRAWER', NULL, '{"en":"Security","hi":"सुरक्षा","mr":"सुरक्षा"}'::jsonb, 'shield', 'security', 60, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('updates', 'MOBILE_DRAWER', NULL, '{"en":"Updates","hi":"अपडेट","mr":"अपडेट"}'::jsonb, 'download', 'updates', 70, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('about', 'MOBILE_DRAWER', NULL, '{"en":"About","hi":"जानकारी","mr":"माहिती"}'::jsonb, 'info', 'about', 80, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP),
  ('logout', 'MOBILE_DRAWER', NULL, '{"en":"Log out","hi":"लॉग आउट","mr":"लॉग आउट"}'::jsonb, 'logout', 'logout', 90, ARRAY[]::TEXT[], NULL, NULL, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET "order" = EXCLUDED."order", "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key", "updated_at" = CURRENT_TIMESTAMP;
-- ───────── master lists (system lists of every organization + STANDARD bundle) ─────────
CREATE TEMP TABLE "_p7-customers_lists" ("key" TEXT PRIMARY KEY, "labels" JSONB, "allow_custom" BOOLEAN, "sort_order" INT);
INSERT INTO "_p7-customers_lists" VALUES
  ('customer_class', '{"en":"Customer class","hi":"ग्राहक वर्ग","mr":"ग्राहक वर्ग"}'::jsonb, false, 250);
CREATE TEMP TABLE "_p7-customers_values" ("list_key" TEXT, "code" TEXT, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p7-customers_values" VALUES
  ('customer_class', 'A', 1, '{"en":"A — key account","hi":"A — प्रमुख ग्राहक","mr":"A — प्रमुख ग्राहक"}'::jsonb, '#16A34A', '{"visitsPerMonth":4}'::jsonb),
  ('customer_class', 'B', 2, '{"en":"B — regular","hi":"B — नियमित","mr":"B — नियमित"}'::jsonb, '#2563EB', '{"visitsPerMonth":2}'::jsonb),
  ('customer_class', 'C', 3, '{"en":"C — occasional","hi":"C — कभी-कभी","mr":"C — अधूनमधून"}'::jsonb, '#6B7280', '{"visitsPerMonth":1}'::jsonb);
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}', COALESCE(tt."bundle" -> 'masters', '[]'::jsonb) || COALESCE((
         SELECT jsonb_agg(jsonb_build_object('key', l."key", 'labels', l."labels", 'values', (
                  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order",
                           'labels', v."labels", 'color', v."color", 'metadata', v."metadata")) ORDER BY v."sort_order")
                    FROM "_p7-customers_values" v WHERE v."list_key" = l."key")) ORDER BY l."sort_order")
           FROM "_p7-customers_lists" l
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle" -> 'masters', '[]'::jsonb)) m
                             WHERE m ->> 'key' = l."key")), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), t."id", p."key", p."labels", true, p."allow_custom", p."sort_order", CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p7-customers_lists" p
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = t."id" AND l."key" = p."key");
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l JOIN "_p7-customers_values" v ON v."list_key" = l."key"
 WHERE l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p7-customers_values";
DROP TABLE "_p7-customers_lists";
UPDATE "tenants" t SET "config_version" = t."config_version" + 1;
