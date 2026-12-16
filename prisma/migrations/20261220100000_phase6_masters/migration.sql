-- Phase 6 module 2 (PHASE6_CONTRACT §1, §11.2): configurable masters + terminology catalogue.
--  * master_lists: description, allow_custom, parent_list_id (dependent lists), sort_order
--  * master_values: color, metadata, parent_value_id, is_system (seeded values: deactivate only)
--  * terminology_terms: platform catalogue of term keys (tenants override labels only, tenant_terminology)
--  * tenants.terminology_version: optimistic version of PUT /admin/terminology
--  * permission keys masters.list.view|manage, terminology.term.manage, org.custom_field.manage, form.submission.view|create,
--    approval.request.bulk_act; CONFIGURATOR role template; navigation items (generated from prisma/seed-rbac.ts by
--    scripts/gen-rbac-sql.ts, filtered to the new rows)
--  * every D.2 master list for every existing organization (missing lists / values only; existing codes untouched)

ALTER TABLE "tenants" ADD COLUMN "terminology_version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "master_lists"
  ADD COLUMN "description" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "allow_custom" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "parent_list_id" UUID,
  ADD COLUMN "sort_order" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "master_lists" ADD CONSTRAINT "master_lists_parent_fk"
  FOREIGN KEY ("tenant_id", "parent_list_id") REFERENCES "master_lists"("tenant_id", "id") ON DELETE RESTRICT;

ALTER TABLE "master_values"
  ADD COLUMN "color" TEXT,
  ADD COLUMN "metadata" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "parent_value_id" UUID,
  ADD COLUMN "is_system" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "master_values" ADD CONSTRAINT "master_values_color_chk" CHECK ("color" IS NULL OR "color" ~ '^#[0-9A-Fa-f]{6}$');
CREATE UNIQUE INDEX "master_values_tenant_id_id_key" ON "master_values"("tenant_id", "id");
ALTER TABLE "master_values" ADD CONSTRAINT "master_values_parent_fk"
  FOREIGN KEY ("tenant_id", "parent_value_id") REFERENCES "master_values"("tenant_id", "id") ON DELETE RESTRICT;
CREATE INDEX "master_values_parent_idx" ON "master_values"("tenant_id", "parent_value_id") WHERE "parent_value_id" IS NOT NULL;

CREATE TABLE "terminology_terms" (
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "group_key" TEXT NOT NULL DEFAULT 'general',
    "description_labels" JSONB NOT NULL DEFAULT '{}',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "terminology_terms_pkey" PRIMARY KEY ("key"),
    CONSTRAINT "terminology_terms_key_chk" CHECK ("key" ~ '^[a-z][a-z0-9_]{0,63}$')
);
-- Platform catalogue (no tenant_id, no RLS): the API reads it, Super Admin tooling writes it (seed / migrations).
GRANT SELECT ON "terminology_terms" TO beatplan_app;

-- ───────────────────────────── catalogue rows ─────────────────────────────
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('masters.list.view', 'org', NULL, '{"en":"View master lists","hi":"मास्टर सूचियाँ देखें","mr":"मास्टर याद्या पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 100, 1, CURRENT_TIMESTAMP),
  ('masters.list.manage', 'org', NULL, '{"en":"Manage master lists","hi":"मास्टर सूचियाँ प्रबंधित करें","mr":"मास्टर याद्या व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 110, 1, CURRENT_TIMESTAMP),
  ('terminology.term.manage', 'org', NULL, '{"en":"Manage terminology","hi":"शब्दावली प्रबंधित करें","mr":"संज्ञा व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 120, 1, CURRENT_TIMESTAMP),
  ('org.custom_field.manage', 'org', NULL, '{"en":"Manage custom fields","hi":"कस्टम फ़ील्ड प्रबंधित करें","mr":"कस्टम फील्ड व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 130, 1, CURRENT_TIMESTAMP),
  ('form.submission.view', 'studio', 'dynamic_entities', '{"en":"View form submissions","hi":"फ़ॉर्म सबमिशन देखें","mr":"फॉर्म सबमिशन पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 360, 1, CURRENT_TIMESTAMP),
  ('form.submission.create', 'studio', 'dynamic_entities', '{"en":"Fill in custom forms","hi":"कस्टम फ़ॉर्म भरें","mr":"कस्टम फॉर्म भरणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 370, 1, CURRENT_TIMESTAMP),
  ('approval.request.bulk_act', 'approval', 'approvals', '{"en":"Bulk approve / reject","hi":"एक साथ स्वीकृत / अस्वीकृत करें","mr":"एकत्र मंजूर / नामंजूर करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 760, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "module_key", "updated_at") VALUES
  ('org-approval-delegations', 'WEB_ORG', 'org.overview', '{"en":"Approval delegations","hi":"अनुमोदन प्रतिनिधिमंडल","mr":"मंजुरी प्रतिनिधित्व"}'::jsonb, 'UserCheck', '/org/approvals/delegations', 30, ARRAY['approval.delegation.manage']::TEXT[], 'approvals', CURRENT_TIMESTAMP),
  ('org-masters', 'WEB_ORG', 'org.studio', '{"en":"Master lists","hi":"मास्टर सूचियाँ","mr":"मास्टर याद्या"}'::jsonb, 'ListTree', '/org/studio/masters', 50, ARRAY['masters.list.view', 'masters.list.manage']::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-terminology', 'WEB_ORG', 'org.studio', '{"en":"Terminology","hi":"शब्दावली","mr":"संज्ञा"}'::jsonb, 'Languages', '/org/studio/terminology', 60, ARRAY['terminology.term.manage']::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-custom-fields', 'WEB_ORG', 'org.studio', '{"en":"Custom fields","hi":"कस्टम फ़ील्ड","mr":"कस्टम फील्ड"}'::jsonb, 'SlidersHorizontal', '/org/studio/custom-fields', 70, ARRAY['org.custom_field.manage']::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-form-submissions', 'WEB_ORG', 'org.studio', '{"en":"Form submissions","hi":"फ़ॉर्म सबमिशन","mr":"फॉर्म सबमिशन"}'::jsonb, 'ClipboardList', '/org/studio/submissions', 80, ARRAY['form.submission.view']::TEXT[], 'dynamic_entities', CURRENT_TIMESTAMP),
  ('org.records', 'WEB_ORG', NULL, '{"en":"Records","hi":"रिकॉर्ड","mr":"नोंदी"}'::jsonb, NULL, NULL, 60, ARRAY[]::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('approvals', 'MOBILE_DRAWER', NULL, '{"en":"Approvals","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 'checkmark-done', 'approvals', 30, ARRAY['approval.inbox.view']::TEXT[], 'approvals', CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO NOTHING;

INSERT INTO "role_templates" ("key", "labels", "data_scope", "permission_keys", "calculated_channel", "platform_only", "sort_order", "updated_at") VALUES
  ('CONFIGURATOR', '{"en":"Configurator","hi":"कॉन्फ़िगरेटर","mr":"कॉन्फिगरेटर"}'::jsonb, 'ORG', ARRAY['portal.org.access', 'org.profile.view', 'config.version.view', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'form.submission.view', 'masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'hierarchy.node.view', 'role.record.view']::TEXT[], 'WEB', false, 110, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
UPDATE "role_templates" SET "description_labels" = '{"en":"Sets up entities, forms, workflows, approval rules, masters and terminology.","hi":"एंटिटी, फ़ॉर्म, वर्कफ़्लो, अनुमोदन नियम, मास्टर और शब्दावली सेट करता है।","mr":"एंटिटी, फॉर्म, वर्कफ्लो, मंजुरी नियम, मास्टर आणि संज्ञा सेट करतो."}'::jsonb WHERE "key" = 'CONFIGURATOR';

-- ───────────────────────────── default masters (prisma/seed-masters.ts via scripts/gen-masters-sql.ts) ─────────────────────────────
INSERT INTO "terminology_terms" ("key", "labels", "group_key", "sort_order") VALUES
  ('customer', '{"en":"Customer","hi":"ग्राहक","mr":"ग्राहक"}'::jsonb, 'field', 10),
  ('customers', '{"en":"Customers","hi":"ग्राहक","mr":"ग्राहक"}'::jsonb, 'field', 20),
  ('visit', '{"en":"Visit","hi":"विज़िट","mr":"भेट"}'::jsonb, 'field', 30),
  ('visits', '{"en":"Visits","hi":"विज़िट","mr":"भेटी"}'::jsonb, 'field', 40),
  ('beat', '{"en":"Beat","hi":"बीट","mr":"बीट"}'::jsonb, 'planning', 50),
  ('beats', '{"en":"Beats","hi":"बीट","mr":"बीट"}'::jsonb, 'planning', 60),
  ('beat_plan', '{"en":"Beat plan","hi":"बीट प्लान","mr":"बीट प्लॅन"}'::jsonb, 'planning', 70),
  ('territory', '{"en":"Territory","hi":"क्षेत्र","mr":"क्षेत्र"}'::jsonb, 'planning', 80),
  ('territories', '{"en":"Territories","hi":"क्षेत्र","mr":"क्षेत्रे"}'::jsonb, 'planning', 90),
  ('route', '{"en":"Route","hi":"रूट","mr":"मार्ग"}'::jsonb, 'planning', 100),
  ('target', '{"en":"Target","hi":"लक्ष्य","mr":"लक्ष्य"}'::jsonb, 'planning', 110),
  ('task', '{"en":"Task","hi":"कार्य","mr":"काम"}'::jsonb, 'field', 120),
  ('tasks', '{"en":"Tasks","hi":"कार्य","mr":"कामे"}'::jsonb, 'field', 130),
  ('claim', '{"en":"Expense claim","hi":"खर्च दावा","mr":"खर्च दावा"}'::jsonb, 'field', 140),
  ('claims', '{"en":"Expense claims","hi":"खर्च दावे","mr":"खर्च दावे"}'::jsonb, 'field', 150),
  ('order', '{"en":"Order","hi":"ऑर्डर","mr":"ऑर्डर"}'::jsonb, 'field', 160),
  ('employee', '{"en":"Employee","hi":"कर्मचारी","mr":"कर्मचारी"}'::jsonb, 'people', 170),
  ('employees', '{"en":"Employees","hi":"कर्मचारी","mr":"कर्मचारी"}'::jsonb, 'people', 180),
  ('manager', '{"en":"Manager","hi":"मैनेजर","mr":"व्यवस्थापक"}'::jsonb, 'people', 190),
  ('team', '{"en":"Team","hi":"टीम","mr":"टीम"}'::jsonb, 'people', 200),
  ('approval', '{"en":"Approval","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 'people', 210),
  ('attendance', '{"en":"Attendance","hi":"उपस्थिति","mr":"उपस्थिती"}'::jsonb, 'people', 220),
  ('leave', '{"en":"Leave","hi":"छुट्टी","mr":"रजा"}'::jsonb, 'people', 230)
ON CONFLICT ("key") DO NOTHING;
CREATE TEMP TABLE "_p6_lists" ("key" TEXT PRIMARY KEY, "labels" JSONB, "allow_custom" BOOLEAN, "sort_order" INT);
INSERT INTO "_p6_lists" VALUES
  ('customer_category', '{"en":"Customer category","hi":"ग्राहक श्रेणी","mr":"ग्राहक श्रेणी"}'::jsonb, false, 10),
  ('visit_outcome', '{"en":"Visit outcome","hi":"विज़िट परिणाम","mr":"भेटीचा परिणाम"}'::jsonb, false, 20),
  ('missed_reason', '{"en":"Missed-visit reason","hi":"छूटी विज़िट का कारण","mr":"चुकलेल्या भेटीचे कारण"}'::jsonb, false, 30),
  ('pending_visit_action', '{"en":"Pending-visit action","hi":"लंबित विज़िट कार्रवाई","mr":"प्रलंबित भेट कृती"}'::jsonb, false, 40),
  ('task_category', '{"en":"Task category","hi":"कार्य श्रेणी","mr":"कामाची श्रेणी"}'::jsonb, false, 50),
  ('visit_purpose', '{"en":"Visit purpose","hi":"विज़िट का उद्देश्य","mr":"भेटीचा उद्देश"}'::jsonb, false, 60),
  ('target_type', '{"en":"Target type","hi":"लक्ष्य प्रकार","mr":"लक्ष्य प्रकार"}'::jsonb, false, 70),
  ('visit_frequency', '{"en":"Visit frequency","hi":"विज़िट आवृत्ति","mr":"भेटीची वारंवारता"}'::jsonb, false, 80),
  ('attendance_status', '{"en":"Attendance status","hi":"उपस्थिति स्थिति","mr":"उपस्थिती स्थिती"}'::jsonb, false, 90),
  ('leave_type', '{"en":"Leave type","hi":"छुट्टी का प्रकार","mr":"रजेचा प्रकार"}'::jsonb, false, 100),
  ('expense_type', '{"en":"Expense type","hi":"खर्च का प्रकार","mr":"खर्चाचा प्रकार"}'::jsonb, false, 110),
  ('issue_type', '{"en":"Issue / coordination type","hi":"समस्या / समन्वय प्रकार","mr":"अडचण / समन्वय प्रकार"}'::jsonb, false, 120),
  ('notification_event', '{"en":"Notification event","hi":"सूचना घटना","mr":"सूचना घटना"}'::jsonb, false, 130);
CREATE TEMP TABLE "_p6_values" ("list_key" TEXT, "code" TEXT, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p6_values" VALUES
  ('customer_category', 'A', 1, '{"en":"Category A (key)","hi":"श्रेणी A (मुख्य)","mr":"श्रेणी A (मुख्य)"}'::jsonb, '#0F766E', '{"visitFrequency":"WEEKLY"}'::jsonb),
  ('customer_category', 'B', 2, '{"en":"Category B","hi":"श्रेणी B","mr":"श्रेणी B"}'::jsonb, '#2563EB', '{"visitFrequency":"FORTNIGHTLY"}'::jsonb),
  ('customer_category', 'C', 3, '{"en":"Category C","hi":"श्रेणी C","mr":"श्रेणी C"}'::jsonb, '#9333EA', '{"visitFrequency":"MONTHLY"}'::jsonb),
  ('visit_outcome', 'ORDER', 1, '{"en":"Order taken","hi":"ऑर्डर मिला","mr":"ऑर्डर मिळाली"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_outcome', 'COLLECTION', 2, '{"en":"Payment collected","hi":"भुगतान प्राप्त","mr":"पेमेंट मिळाले"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_outcome', 'NO_ORDER', 3, '{"en":"No order","hi":"कोई ऑर्डर नहीं","mr":"ऑर्डर नाही"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_outcome', 'OTHER', 9, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'SHOP_CLOSED', 1, '{"en":"Shop closed","hi":"दुकान बंद","mr":"दुकान बंद"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'OWNER_ABSENT', 2, '{"en":"Customer unavailable","hi":"ग्राहक उपलब्ध नहीं","mr":"ग्राहक उपलब्ध नाही"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'CUSTOMER_REFUSED', 3, '{"en":"Customer refused","hi":"ग्राहक ने मना किया","mr":"ग्राहकाने नकार दिला"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'EMPLOYEE_ISSUE', 4, '{"en":"Employee issue","hi":"कर्मचारी की समस्या","mr":"कर्मचाऱ्याची अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'VEHICLE_ISSUE', 5, '{"en":"Vehicle issue","hi":"वाहन की समस्या","mr":"वाहनाची अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'ROUTE_ISSUE', 6, '{"en":"Route issue","hi":"रास्ते की समस्या","mr":"मार्गाची अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'MANAGER_INSTRUCTION', 7, '{"en":"Manager instruction","hi":"मैनेजर का निर्देश","mr":"व्यवस्थापकाची सूचना"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'EMERGENCY', 8, '{"en":"Emergency","hi":"आपातकाल","mr":"आणीबाणी"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'TIME_SHORTAGE', 10, '{"en":"Not enough time","hi":"समय कम","mr":"वेळ अपुरी"}'::jsonb, NULL, '{}'::jsonb),
  ('missed_reason', 'OTHER', 99, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{"remarkRequired":true}'::jsonb),
  ('pending_visit_action', 'RESCHEDULE', 1, '{"en":"Reschedule","hi":"पुनर्निर्धारित करें","mr":"पुन्हा वेळ ठरवा"}'::jsonb, NULL, '{}'::jsonb),
  ('pending_visit_action', 'REASSIGN', 2, '{"en":"Reassign","hi":"पुनः सौंपें","mr":"पुन्हा सोपवा"}'::jsonb, NULL, '{}'::jsonb),
  ('pending_visit_action', 'CARRY_FORWARD', 3, '{"en":"Carry forward","hi":"आगे बढ़ाएँ","mr":"पुढे न्या"}'::jsonb, NULL, '{}'::jsonb),
  ('pending_visit_action', 'CANCEL', 4, '{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"}'::jsonb, NULL, '{}'::jsonb),
  ('pending_visit_action', 'ESCALATE', 5, '{"en":"Escalate","hi":"आगे भेजें","mr":"वरिष्ठांकडे पाठवा"}'::jsonb, NULL, '{}'::jsonb),
  ('task_category', 'COLLECTION_FOLLOW_UP', 1, '{"en":"Collection follow-up","hi":"वसूली फ़ॉलो-अप","mr":"वसुली पाठपुरावा"}'::jsonb, NULL, '{"evidence":{"photo":false,"gps":true}}'::jsonb),
  ('task_category', 'SURVEY', 2, '{"en":"Survey","hi":"सर्वेक्षण","mr":"सर्वेक्षण"}'::jsonb, NULL, '{"evidence":{"photo":true,"gps":true}}'::jsonb),
  ('task_category', 'MERCHANDISING', 3, '{"en":"Merchandising","hi":"मर्चेंडाइज़िंग","mr":"मर्चेंडायझिंग"}'::jsonb, NULL, '{"evidence":{"photo":true,"gps":true}}'::jsonb),
  ('task_category', 'NEW_OUTLET_ONBOARDING', 4, '{"en":"New outlet onboarding","hi":"नया आउटलेट जोड़ना","mr":"नवीन आउटलेट जोडणे"}'::jsonb, NULL, '{"evidence":{"photo":true,"gps":true}}'::jsonb),
  ('task_category', 'COMPLAINT_FOLLOW_UP', 5, '{"en":"Complaint follow-up","hi":"शिकायत फ़ॉलो-अप","mr":"तक्रार पाठपुरावा"}'::jsonb, NULL, '{"evidence":{"photo":false,"gps":true}}'::jsonb),
  ('task_category', 'STOCK_CHECKING', 6, '{"en":"Stock checking","hi":"स्टॉक जाँच","mr":"साठा तपासणी"}'::jsonb, NULL, '{"evidence":{"photo":true,"gps":true}}'::jsonb),
  ('task_category', 'TRAINING', 7, '{"en":"Training","hi":"प्रशिक्षण","mr":"प्रशिक्षण"}'::jsonb, NULL, '{"evidence":{"photo":false,"gps":false}}'::jsonb),
  ('task_category', 'INTERNAL_COORDINATION', 8, '{"en":"Internal coordination","hi":"आंतरिक समन्वय","mr":"अंतर्गत समन्वय"}'::jsonb, NULL, '{"evidence":{"photo":false,"gps":false}}'::jsonb),
  ('visit_purpose', 'ORDER', 1, '{"en":"Order","hi":"ऑर्डर","mr":"ऑर्डर"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'COLLECTION', 2, '{"en":"Collection","hi":"वसूली","mr":"वसुली"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'SURVEY', 3, '{"en":"Survey","hi":"सर्वेक्षण","mr":"सर्वेक्षण"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'SERVICE', 4, '{"en":"Service","hi":"सेवा","mr":"सेवा"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'MERCHANDISING', 5, '{"en":"Merchandising","hi":"मर्चेंडाइज़िंग","mr":"मर्चेंडायझिंग"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'COMPLAINT', 6, '{"en":"Complaint","hi":"शिकायत","mr":"तक्रार"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'RELATIONSHIP', 7, '{"en":"Relationship / discussion","hi":"संबंध / चर्चा","mr":"संबंध / चर्चा"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_purpose', 'NEW_CUSTOMER', 8, '{"en":"New customer onboarding","hi":"नया ग्राहक जोड़ना","mr":"नवीन ग्राहक जोडणे"}'::jsonb, NULL, '{}'::jsonb),
  ('target_type', 'SALES', 1, '{"en":"Sales","hi":"बिक्री","mr":"विक्री"}'::jsonb, NULL, '{}'::jsonb),
  ('target_type', 'VISIT', 2, '{"en":"Visit","hi":"विज़िट","mr":"भेट"}'::jsonb, NULL, '{}'::jsonb),
  ('target_type', 'COLLECTION', 3, '{"en":"Collection","hi":"वसूली","mr":"वसुली"}'::jsonb, NULL, '{}'::jsonb),
  ('target_type', 'NEW_CUSTOMER', 4, '{"en":"New customer","hi":"नया ग्राहक","mr":"नवीन ग्राहक"}'::jsonb, NULL, '{}'::jsonb),
  ('target_type', 'COVERAGE', 5, '{"en":"Coverage","hi":"कवरेज","mr":"व्याप्ती"}'::jsonb, NULL, '{}'::jsonb),
  ('target_type', 'ACTIVITY', 6, '{"en":"Activity","hi":"गतिविधि","mr":"उपक्रम"}'::jsonb, NULL, '{}'::jsonb),
  ('visit_frequency', 'WEEKLY', 1, '{"en":"Weekly","hi":"साप्ताहिक","mr":"साप्ताहिक"}'::jsonb, NULL, '{"everyNDays":7}'::jsonb),
  ('visit_frequency', 'FORTNIGHTLY', 2, '{"en":"Fortnightly","hi":"पाक्षिक","mr":"पाक्षिक"}'::jsonb, NULL, '{"everyNDays":14}'::jsonb),
  ('visit_frequency', 'MONTHLY', 3, '{"en":"Monthly","hi":"मासिक","mr":"मासिक"}'::jsonb, NULL, '{"everyNDays":30}'::jsonb),
  ('visit_frequency', 'CUSTOM', 4, '{"en":"Custom (every N days)","hi":"कस्टम (हर N दिन)","mr":"कस्टम (दर N दिवसांनी)"}'::jsonb, NULL, '{"everyNDays":null,"custom":true}'::jsonb),
  ('attendance_status', 'PRESENT', 1, '{"en":"Present","hi":"उपस्थित","mr":"उपस्थित"}'::jsonb, '#16A34A', '{}'::jsonb),
  ('attendance_status', 'ABSENT', 2, '{"en":"Absent","hi":"अनुपस्थित","mr":"अनुपस्थित"}'::jsonb, '#DC2626', '{}'::jsonb),
  ('attendance_status', 'LATE', 3, '{"en":"Late","hi":"देर से","mr":"उशिरा"}'::jsonb, '#D97706', '{}'::jsonb),
  ('attendance_status', 'EARLY_EXIT', 4, '{"en":"Early exit","hi":"जल्दी निकले","mr":"लवकर निघाले"}'::jsonb, '#D97706', '{}'::jsonb),
  ('attendance_status', 'HALF_DAY', 5, '{"en":"Half-day","hi":"आधा दिन","mr":"अर्धा दिवस"}'::jsonb, '#CA8A04', '{}'::jsonb),
  ('attendance_status', 'LEAVE', 6, '{"en":"Leave","hi":"छुट्टी","mr":"रजा"}'::jsonb, '#2563EB', '{}'::jsonb),
  ('attendance_status', 'WEEKLY_OFF', 7, '{"en":"Weekly off","hi":"साप्ताहिक अवकाश","mr":"साप्ताहिक सुट्टी"}'::jsonb, '#64748B', '{}'::jsonb),
  ('attendance_status', 'HOLIDAY', 8, '{"en":"Holiday","hi":"अवकाश","mr":"सुट्टी"}'::jsonb, '#64748B', '{}'::jsonb),
  ('attendance_status', 'ON_DUTY', 9, '{"en":"On duty / field","hi":"ड्यूटी पर / फ़ील्ड","mr":"कामावर / फील्ड"}'::jsonb, '#0F766E', '{}'::jsonb),
  ('leave_type', 'CASUAL', 1, '{"en":"Casual","hi":"आकस्मिक","mr":"नैमित्तिक"}'::jsonb, NULL, '{"accrualPerMonth":1,"maxPerYear":12}'::jsonb),
  ('leave_type', 'SICK', 2, '{"en":"Sick","hi":"बीमारी","mr":"आजारपण"}'::jsonb, NULL, '{"accrualPerMonth":0.5,"maxPerYear":6}'::jsonb),
  ('leave_type', 'EARNED', 3, '{"en":"Earned","hi":"अर्जित","mr":"अर्जित"}'::jsonb, NULL, '{"accrualPerMonth":1.25,"maxPerYear":15,"carryForward":true}'::jsonb),
  ('leave_type', 'UNPAID', 4, '{"en":"Unpaid","hi":"अवैतनिक","mr":"बिनपगारी"}'::jsonb, NULL, '{"accrualPerMonth":0,"paid":false}'::jsonb),
  ('expense_type', 'TA_DA', 1, '{"en":"TA / DA","hi":"टीए / डीए","mr":"टीए / डीए"}'::jsonb, NULL, '{}'::jsonb),
  ('expense_type', 'FUEL', 2, '{"en":"Fuel","hi":"ईंधन","mr":"इंधन"}'::jsonb, NULL, '{}'::jsonb),
  ('expense_type', 'LODGING', 3, '{"en":"Lodging","hi":"ठहरना","mr":"निवास"}'::jsonb, NULL, '{}'::jsonb),
  ('expense_type', 'CLIENT_MEALS', 4, '{"en":"Client meals","hi":"ग्राहक भोजन","mr":"ग्राहक भोजन"}'::jsonb, NULL, '{}'::jsonb),
  ('expense_type', 'MISC', 5, '{"en":"Miscellaneous","hi":"विविध","mr":"इतर"}'::jsonb, NULL, '{}'::jsonb),
  ('issue_type', 'VISIT_PROBLEM', 1, '{"en":"Visit problem","hi":"विज़िट समस्या","mr":"भेटीतील अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('issue_type', 'CUSTOMER_ISSUE', 2, '{"en":"Customer issue","hi":"ग्राहक समस्या","mr":"ग्राहक अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('issue_type', 'ROUTE_ISSUE', 3, '{"en":"Route issue","hi":"रास्ते की समस्या","mr":"मार्गाची अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('issue_type', 'STOCK_ISSUE', 4, '{"en":"Stock issue","hi":"स्टॉक समस्या","mr":"साठ्याची अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('issue_type', 'INSTRUCTION', 5, '{"en":"Instruction","hi":"निर्देश","mr":"सूचना"}'::jsonb, NULL, '{}'::jsonb),
  ('issue_type', 'ESCALATION', 6, '{"en":"Escalation","hi":"आगे भेजना","mr":"वरिष्ठांकडे पाठवणे"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'PLAN_NEW', 1, '{"en":"New plan","hi":"नया प्लान","mr":"नवीन प्लॅन"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'PLAN_SUBMITTED', 2, '{"en":"Plan submitted","hi":"प्लान जमा","mr":"प्लॅन सादर"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'PLAN_APPROVED', 3, '{"en":"Plan approved","hi":"प्लान स्वीकृत","mr":"प्लॅन मंजूर"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'PLAN_REJECTED', 4, '{"en":"Plan rejected","hi":"प्लान अस्वीकृत","mr":"प्लॅन नामंजूर"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'ASSIGNMENT_NEW', 5, '{"en":"New assignment","hi":"नया असाइनमेंट","mr":"नवीन नेमणूक"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'REASSIGNMENT', 6, '{"en":"Reassignment","hi":"पुनः असाइनमेंट","mr":"पुनर्नेमणूक"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'VISIT_MISSED', 7, '{"en":"Missed visit","hi":"छूटी विज़िट","mr":"चुकलेली भेट"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'VISIT_PENDING', 8, '{"en":"Pending visit","hi":"लंबित विज़िट","mr":"प्रलंबित भेट"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'CARRY_FORWARD', 9, '{"en":"Carry forward","hi":"आगे बढ़ाया","mr":"पुढे नेले"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'ABSENCE_REPLANNING', 10, '{"en":"Absence replanning","hi":"अनुपस्थिति पुनर्योजना","mr":"गैरहजेरी पुनर्नियोजन"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'TARGET_SHORTFALL', 11, '{"en":"Target shortfall","hi":"लक्ष्य में कमी","mr":"लक्ष्यातील तूट"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'LEAVE_REQUEST', 12, '{"en":"Leave request / decision","hi":"छुट्टी अनुरोध / निर्णय","mr":"रजा विनंती / निर्णय"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'ATTENDANCE_CORRECTION', 13, '{"en":"Attendance correction","hi":"उपस्थिति सुधार","mr":"उपस्थिती दुरुस्ती"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'APPROVAL_PENDING', 14, '{"en":"Approval pending (SLA reminder)","hi":"अनुमोदन लंबित (SLA याद)","mr":"मंजुरी प्रलंबित (SLA आठवण)"}'::jsonb, NULL, '{"mandatory":false}'::jsonb),
  ('notification_event', 'ESCALATION', 15, '{"en":"Escalation","hi":"एस्केलेशन","mr":"वरिष्ठांकडे पाठवणे"}'::jsonb, NULL, '{"mandatory":true}'::jsonb),
  ('notification_event', 'TASK_ASSIGNED', 16, '{"en":"Task assigned","hi":"कार्य सौंपा गया","mr":"काम सोपवले"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'TASK_OVERDUE', 17, '{"en":"Task overdue","hi":"कार्य विलंबित","mr":"काम थकीत"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'LATE_CHECK_IN', 18, '{"en":"Late check-in","hi":"देर से चेक-इन","mr":"उशिरा चेक-इन"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'EMPLOYEE_OFFLINE', 19, '{"en":"Employee offline / GPS off","hi":"कर्मचारी ऑफ़लाइन / GPS बंद","mr":"कर्मचारी ऑफलाइन / GPS बंद"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'EXPENSE', 20, '{"en":"Expense submitted / decided","hi":"खर्च जमा / निर्णय","mr":"खर्च सादर / निर्णय"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'SUBSCRIPTION_EXPIRING', 21, '{"en":"Subscription expiring","hi":"सदस्यता समाप्त हो रही है","mr":"सदस्यता संपत आहे"}'::jsonb, NULL, '{"daysBefore":[30,15,7,1],"mandatory":true}'::jsonb),
  ('notification_event', 'ORG_SUSPENDED', 22, '{"en":"Organization suspended","hi":"संगठन निलंबित","mr":"संस्था निलंबित"}'::jsonb, NULL, '{"mandatory":true}'::jsonb),
  ('notification_event', 'NEW_DEVICE_LOGIN', 23, '{"en":"New device login","hi":"नए डिवाइस से लॉगिन","mr":"नवीन डिव्हाइसवरून लॉगिन"}'::jsonb, NULL, '{"mandatory":true}'::jsonb),
  ('notification_event', 'SECURITY_ALERT', 24, '{"en":"Security alert","hi":"सुरक्षा अलर्ट","mr":"सुरक्षा इशारा"}'::jsonb, NULL, '{"mandatory":true}'::jsonb),
  ('notification_event', 'ROLE_CHANGE', 25, '{"en":"Role change","hi":"भूमिका परिवर्तन","mr":"भूमिका बदल"}'::jsonb, NULL, '{}'::jsonb),
  ('notification_event', 'APP_UPDATE', 26, '{"en":"App update / force update","hi":"ऐप अपडेट / अनिवार्य अपडेट","mr":"ॲप अपडेट / सक्तीचे अपडेट"}'::jsonb, NULL, '{"mandatory":true}'::jsonb),
  ('notification_event', 'MAINTENANCE', 27, '{"en":"Maintenance","hi":"रखरखाव","mr":"देखभाल"}'::jsonb, NULL, '{"mandatory":true}'::jsonb),
  ('notification_event', 'APPROVAL_DECIDED', 28, '{"en":"Approval decided","hi":"अनुमोदन निर्णय","mr":"मंजुरी निर्णय"}'::jsonb, NULL, '{}'::jsonb);
-- Bundle form (tenant_templates.bundle.masters) of the same lists
CREATE TEMP TABLE "_p6_bundle" ("key" TEXT PRIMARY KEY, "item" JSONB);
INSERT INTO "_p6_bundle"
SELECT l."key", jsonb_build_object('key', l."key", 'labels', l."labels", 'values', (
         SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                  'color', v."color", 'metadata', CASE WHEN v."metadata" = '{}'::jsonb THEN NULL ELSE v."metadata" END))
                  ORDER BY v."sort_order")
           FROM "_p6_values" v WHERE v."list_key" = l."key"))
  FROM "_p6_lists" l;

-- Role templates: ORG_ADMIN gets every new key (it holds all WEB / BOTH keys); templates that can act on approvals get bulk.
UPDATE "role_templates" rt
   SET "permission_keys" = rt."permission_keys" || ARRAY(SELECT k FROM unnest(ARRAY['masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'form.submission.view', 'form.submission.create', 'approval.request.bulk_act']::TEXT[]) k WHERE NOT k = ANY (rt."permission_keys")),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE rt."key" = 'ORG_ADMIN';
UPDATE "role_templates" rt
   SET "permission_keys" = rt."permission_keys" || ARRAY['approval.request.bulk_act']::TEXT[], "updated_at" = CURRENT_TIMESTAMP
 WHERE rt."key" <> 'ORG_ADMIN' AND 'approval.request.act' = ANY (rt."permission_keys")
   AND NOT ('approval.request.bulk_act' = ANY (rt."permission_keys"));

-- Tenant templates: same role keys + every D.2 list the bundle does not have yet (Super Admin edits kept).
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{roles}', (
         SELECT jsonb_agg(
                  CASE
                    WHEN r ->> 'key' = 'ORG_ADMIN' THEN
                      jsonb_set(r, '{permissionKeys}', COALESCE(r -> 'permissionKeys', '[]'::jsonb) || COALESCE((
                        SELECT jsonb_agg(k) FROM unnest(ARRAY['masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'form.submission.view', 'form.submission.create', 'approval.request.bulk_act']::TEXT[]) k
                         WHERE NOT (COALESCE(r -> 'permissionKeys', '[]'::jsonb) ? k)), '[]'::jsonb))
                    WHEN COALESCE(r -> 'permissionKeys', '[]'::jsonb) ? 'approval.request.act'
                         AND NOT (COALESCE(r -> 'permissionKeys', '[]'::jsonb) ? 'approval.request.bulk_act') THEN
                      jsonb_set(r, '{permissionKeys}', (r -> 'permissionKeys') || '["approval.request.bulk_act"]'::jsonb)
                    ELSE r END
                  ORDER BY ord)
           FROM jsonb_array_elements(tt."bundle" -> 'roles') WITH ORDINALITY AS t(r, ord)))
 WHERE jsonb_typeof(tt."bundle" -> 'roles') = 'array';
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}', COALESCE(tt."bundle" -> 'masters', '[]'::jsonb) || COALESCE((
         SELECT jsonb_agg(b."item" ORDER BY b."key") FROM "_p6_bundle" b
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle" -> 'masters', '[]'::jsonb)) m
                             WHERE m ->> 'key' = b."key")), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';

-- ───────────────────────────── existing organizations ─────────────────────────────
-- Runs as the owner with RLS lifted briefly on the tables it writes. Prisma sends this file as ONE multi-statement script
-- (one implicit transaction): the NO FORCE window below is never committed on its own.
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;

-- Seeded lists / values are system rows (deactivate only).
UPDATE "master_lists" SET "is_system" = true WHERE "key" IN (SELECT "key" FROM "_p6_lists") AND NOT "is_system";
UPDATE "master_lists" l SET "sort_order" = p."sort_order" FROM "_p6_lists" p WHERE l."key" = p."key" AND l."sort_order" = 0;
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), t."id", p."key", p."labels", true, p."allow_custom", p."sort_order", CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p6_lists" p
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = t."id" AND l."key" = p."key");
UPDATE "master_values" mv SET "is_system" = true
  FROM "master_lists" l, "_p6_values" v
 WHERE mv."list_id" = l."id" AND l."key" = v."list_key" AND mv."code" = v."code" AND NOT mv."is_system";
-- Existing values keep their labels and order; only the new attributes are filled in when empty.
UPDATE "master_values" mv SET "color" = v."color", "metadata" = v."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p6_values" v
 WHERE mv."list_id" = l."id" AND l."key" = v."list_key" AND mv."code" = v."code"
   AND mv."color" IS NULL AND mv."metadata" = '{}'::jsonb AND (v."color" IS NOT NULL OR v."metadata" <> '{}'::jsonb);
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l JOIN "_p6_values" v ON v."list_key" = l."key"
 WHERE l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");

-- System roles of existing organizations: ORG_ADMIN + the new keys; system roles that act on approvals + bulk act.
CREATE TEMP TABLE "_p6_role_add" ("role_id" UUID PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_p6_role_add"
SELECT r."id", ARRAY(SELECT k FROM unnest(ARRAY['masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'form.submission.view', 'form.submission.create', 'approval.request.bulk_act']::TEXT[]) k WHERE NOT k = ANY (r."permission_keys"))
  FROM "roles" r
 WHERE r."key" = 'ORG_ADMIN' AND r."is_system_role" AND r."deleted_at" IS NULL;
INSERT INTO "_p6_role_add"
SELECT r."id", ARRAY['approval.request.bulk_act']::TEXT[]
  FROM "roles" r
 WHERE r."key" <> 'ORG_ADMIN' AND r."is_system_role" AND r."deleted_at" IS NULL
   AND 'approval.request.act' = ANY (r."permission_keys") AND NOT ('approval.request.bulk_act' = ANY (r."permission_keys"));
DELETE FROM "_p6_role_add" WHERE cardinality("add_keys") = 0;
UPDATE "roles" r
   SET "permission_keys" = r."permission_keys" || c."add_keys", "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p6_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Sumago seed update: masters, terminology, custom fields, forms, bulk approvals permissions (Phase 6)'
  FROM "roles" r JOIN "_p6_role_add" c ON c."role_id" = r."id";
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "roles" r JOIN "_p6_role_add" c ON c."role_id" = r."id" WHERE r."tenant_id" = t."id");
UPDATE "tenants" t SET "config_version" = t."config_version" + 1;

ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p6_role_add";
DROP TABLE "_p6_bundle";
DROP TABLE "_p6_values";
DROP TABLE "_p6_lists";
