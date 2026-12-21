-- Phase 9 module 3 (PHASE9_CONTRACT §3): attendance day model, events, corrections; work types, correction reasons,
-- geofence types, attendance status kinds; attendance policies; attendance_correction workflow + approval rule.

-- ───────────────────────────── attendance_days: computed status, evidence, flags ─────────────────────────────
ALTER TABLE "attendance_days"
  ADD COLUMN "status_code" TEXT,
  ADD COLUMN "status_codes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "work_type_code" TEXT,
  ADD COLUMN "shift_id" UUID,
  ADD COLUMN "expected_start" TIMESTAMPTZ(3),
  ADD COLUMN "expected_end" TIMESTAMPTZ(3),
  ADD COLUMN "late_minutes" INTEGER,
  ADD COLUMN "early_exit_minutes" INTEGER,
  ADD COLUMN "worked_minutes" INTEGER,
  ADD COLUMN "break_minutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "on_break_since" TIMESTAMPTZ(3),
  ADD COLUMN "check_in_accuracy_m" DOUBLE PRECISION,
  ADD COLUMN "check_out_accuracy_m" DOUBLE PRECISION,
  ADD COLUMN "check_in_geofence" JSONB,
  ADD COLUMN "check_out_geofence" JSONB,
  ADD COLUMN "selfie_file_id" UUID,
  ADD COLUMN "flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "client_check_in_at" TIMESTAMPTZ(3),
  ADD COLUMN "client_check_out_at" TIMESTAMPTZ(3),
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'SYNC',
  ADD COLUMN "auto_checked_out" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "leave_type_code" TEXT,
  ADD COLUMN "note" TEXT;
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_source_check"
  CHECK ("source" IN ('SYNC', 'LEAVE', 'CALENDAR', 'JOB', 'CORRECTION'));
-- open days (auto check-out) and the register
CREATE INDEX "attendance_days_open_idx" ON "attendance_days" ("tenant_id", "user_id")
  WHERE "check_in_at" IS NOT NULL AND "check_out_at" IS NULL AND "deleted_at" IS NULL;
CREATE INDEX "attendance_days_tenant_date_idx" ON "attendance_days" ("tenant_id", "date");
-- legacy rows: a check-in without a computed status counts as PRESENT until recomputed
UPDATE "attendance_days" SET "status_code" = 'PRESENT', "status_codes" = ARRAY['PRESENT']
 WHERE "check_in_at" IS NOT NULL AND "status_code" IS NULL;

ALTER TABLE "employee_profiles" ADD COLUMN "office_geofence_id" UUID;
ALTER TABLE "geofences" ADD COLUMN "type_code" TEXT;

-- ───────────────────────────── attendance_events (append-only) ─────────────────────────────
CREATE TABLE "attendance_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "day_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "kind" TEXT NOT NULL,
  "at" TIMESTAMPTZ(3) NOT NULL,
  "server_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "client_at" TIMESTAMPTZ(3),
  "lat" DOUBLE PRECISION,
  "lng" DOUBLE PRECISION,
  "accuracy_m" DOUBLE PRECISION,
  "geofence" JSONB,
  "source" TEXT NOT NULL,
  "actor_user_id" UUID,
  "operation_id" UUID,
  "data" JSONB NOT NULL DEFAULT '{}',
  CONSTRAINT "attendance_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "attendance_events_kind_check" CHECK ("kind" IN ('CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END',
    'AUTO_CHECKOUT', 'CORRECTION_APPLIED', 'STATUS_RECOMPUTED', 'DAY_CLOSED'))
);
CREATE INDEX "attendance_events_tenant_id_user_id_date_idx" ON "attendance_events"("tenant_id", "user_id", "date");
CREATE INDEX "attendance_events_tenant_id_day_id_idx" ON "attendance_events"("tenant_id", "day_id");
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── attendance_corrections ─────────────────────────────
CREATE TABLE "attendance_corrections" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "day_id" UUID,
  "kind" TEXT NOT NULL,
  "requested_check_in_at" TIMESTAMPTZ(3),
  "requested_check_out_at" TIMESTAMPTZ(3),
  "requested_work_type_code" TEXT,
  "original" JSONB NOT NULL DEFAULT '{}',
  "reason_code" TEXT NOT NULL,
  "remark" TEXT,
  "evidence_file_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "approval_request_id" UUID,
  "decided_by" UUID,
  "decided_at" TIMESTAMPTZ(3),
  "decision_comment" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_by" UUID,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sync_xid" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "attendance_corrections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "attendance_corrections_kind_check" CHECK ("kind" IN ('MISSED_CHECK_IN', 'MISSED_CHECK_OUT', 'WRONG_TIME', 'MARK_PRESENT', 'WORK_TYPE'))
);
CREATE UNIQUE INDEX "attendance_corrections_tenant_id_id_key" ON "attendance_corrections"("tenant_id", "id");
CREATE INDEX "attendance_corrections_tenant_id_user_id_date_idx" ON "attendance_corrections"("tenant_id", "user_id", "date");
CREATE INDEX "attendance_corrections_tenant_id_status_created_at_idx" ON "attendance_corrections"("tenant_id", "status", "created_at");
CREATE INDEX "attendance_corrections_tenant_id_user_id_sync_xid_id_idx" ON "attendance_corrections"("tenant_id", "user_id", "sync_xid", "id");
-- one pending correction per employee and day (409 CORRECTION_PENDING)
CREATE UNIQUE INDEX "attendance_corrections_one_pending" ON "attendance_corrections"("tenant_id", "user_id", "date")
  WHERE "status" = 'PENDING';
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
CREATE TRIGGER "attendance_corrections_sync_xid" BEFORE INSERT OR UPDATE ON "attendance_corrections"
  FOR EACH ROW EXECUTE FUNCTION set_sync_xid();

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['attendance_events', 'attendance_corrections'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON "attendance_events" TO beatplan_app;
GRANT SELECT, INSERT, UPDATE ON "attendance_corrections" TO beatplan_app;

-- ───────────────────────────── masters (prisma/seed-masters.ts) ─────────────────────────────
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p9_attendance_status" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_attendance_status" VALUES
  ('PRESENT', 1, '{"en":"Present","hi":"उपस्थित","mr":"उपस्थित"}'::jsonb, '#16A34A', '{"kind":"PRESENT"}'::jsonb),
  ('ABSENT', 2, '{"en":"Absent","hi":"अनुपस्थित","mr":"अनुपस्थित"}'::jsonb, '#DC2626', '{"kind":"ABSENT"}'::jsonb),
  ('LATE', 3, '{"en":"Late","hi":"देर से","mr":"उशिरा"}'::jsonb, '#D97706', '{"kind":"LATE"}'::jsonb),
  ('EARLY_EXIT', 4, '{"en":"Early exit","hi":"जल्दी निकले","mr":"लवकर निघाले"}'::jsonb, '#D97706', '{"kind":"EARLY_EXIT"}'::jsonb),
  ('HALF_DAY', 5, '{"en":"Half-day","hi":"आधा दिन","mr":"अर्धा दिवस"}'::jsonb, '#CA8A04', '{"kind":"HALF_DAY"}'::jsonb),
  ('LEAVE', 6, '{"en":"Leave","hi":"छुट्टी","mr":"रजा"}'::jsonb, '#2563EB', '{"kind":"LEAVE"}'::jsonb),
  ('WEEKLY_OFF', 7, '{"en":"Weekly off","hi":"साप्ताहिक अवकाश","mr":"साप्ताहिक सुट्टी"}'::jsonb, '#64748B', '{"kind":"WEEKLY_OFF"}'::jsonb),
  ('HOLIDAY', 8, '{"en":"Holiday","hi":"अवकाश","mr":"सुट्टी"}'::jsonb, '#64748B', '{"kind":"HOLIDAY"}'::jsonb),
  ('ON_DUTY', 9, '{"en":"On duty / field","hi":"ड्यूटी पर / फ़ील्ड","mr":"कामावर / फील्ड"}'::jsonb, '#0F766E', '{"kind":"ON_DUTY"}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'attendance_status', '{"en":"Attendance status","hi":"उपस्थिति स्थिति","mr":"उपस्थिती स्थिती"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'attendance_status');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_attendance_status" v
 WHERE l."key" = 'attendance_status' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_attendance_status" v
 WHERE l."id" = mv."list_id" AND l."key" = 'attendance_status' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'attendance_status'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'attendance_status', 'labels', '{"en":"Attendance status","hi":"उपस्थिति स्थिति","mr":"उपस्थिती स्थिती"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_attendance_status" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_attendance_status";
CREATE TEMP TABLE "_p9_work_type" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_work_type" VALUES
  ('FIELD', 1, '{"en":"Field work","hi":"फ़ील्ड कार्य","mr":"फील्ड काम"}'::jsonb, NULL, '{"statusKind":"ON_DUTY","geofenceAnchor":"FIRST_CUSTOMER"}'::jsonb),
  ('OFFICE', 2, '{"en":"Office","hi":"ऑफ़िस","mr":"ऑफिस"}'::jsonb, NULL, '{"statusKind":"PRESENT","geofenceAnchor":"OFFICE"}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'work_type', '{"en":"Work type","hi":"कार्य का प्रकार","mr":"कामाचा प्रकार"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'work_type');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_work_type" v
 WHERE l."key" = 'work_type' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_work_type" v
 WHERE l."id" = mv."list_id" AND l."key" = 'work_type' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'work_type'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'work_type', 'labels', '{"en":"Work type","hi":"कार्य का प्रकार","mr":"कामाचा प्रकार"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_work_type" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_work_type";
CREATE TEMP TABLE "_p9_attendance_correction_reason" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_attendance_correction_reason" VALUES
  ('FORGOT_CHECK_IN', 1, '{"en":"Forgot to check in","hi":"चेक-इन करना भूल गए","mr":"चेक-इन करायला विसरलो"}'::jsonb, NULL, '{}'::jsonb),
  ('FORGOT_CHECK_OUT', 2, '{"en":"Forgot to check out","hi":"चेक-आउट करना भूल गए","mr":"चेक-आउट करायला विसरलो"}'::jsonb, NULL, '{}'::jsonb),
  ('APP_PROBLEM', 3, '{"en":"App / device problem","hi":"ऐप / डिवाइस समस्या","mr":"ॲप / डिव्हाइस अडचण"}'::jsonb, NULL, '{}'::jsonb),
  ('NO_NETWORK', 4, '{"en":"No network","hi":"नेटवर्क नहीं","mr":"नेटवर्क नाही"}'::jsonb, NULL, '{}'::jsonb),
  ('WRONG_TIME', 5, '{"en":"Wrong time recorded","hi":"गलत समय दर्ज","mr":"चुकीची वेळ नोंदली"}'::jsonb, NULL, '{}'::jsonb),
  ('OFFICIAL_DUTY', 6, '{"en":"On official duty","hi":"आधिकारिक ड्यूटी पर","mr":"अधिकृत कामावर"}'::jsonb, NULL, '{}'::jsonb),
  ('OTHER', 7, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{"remarkRequired":true}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'attendance_correction_reason', '{"en":"Attendance correction reason","hi":"उपस्थिति सुधार का कारण","mr":"उपस्थिती दुरुस्तीचे कारण"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'attendance_correction_reason');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_attendance_correction_reason" v
 WHERE l."key" = 'attendance_correction_reason' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_attendance_correction_reason" v
 WHERE l."id" = mv."list_id" AND l."key" = 'attendance_correction_reason' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'attendance_correction_reason'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'attendance_correction_reason', 'labels', '{"en":"Attendance correction reason","hi":"उपस्थिति सुधार का कारण","mr":"उपस्थिती दुरुस्तीचे कारण"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_attendance_correction_reason" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_attendance_correction_reason";
CREATE TEMP TABLE "_p9_geofence_type" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_geofence_type" VALUES
  ('OFFICE', 1, '{"en":"Office","hi":"ऑफ़िस","mr":"ऑफिस"}'::jsonb, NULL, '{"attendanceAnchor":true}'::jsonb),
  ('CUSTOMER', 2, '{"en":"Customer","hi":"ग्राहक","mr":"ग्राहक"}'::jsonb, NULL, '{}'::jsonb),
  ('TERRITORY', 3, '{"en":"Territory","hi":"क्षेत्र","mr":"क्षेत्र"}'::jsonb, NULL, '{}'::jsonb),
  ('OTHER', 4, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'geofence_type', '{"en":"Geofence type","hi":"जियोफ़ेंस प्रकार","mr":"जिओफेन्स प्रकार"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'geofence_type');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_geofence_type" v
 WHERE l."key" = 'geofence_type' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_geofence_type" v
 WHERE l."id" = mv."list_id" AND l."key" = 'geofence_type' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'geofence_type'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'geofence_type', 'labels', '{"en":"Geofence type","hi":"जियोफ़ेंस प्रकार","mr":"जिओफेन्स प्रकार"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_geofence_type" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_geofence_type";
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── policy fields (prisma/seed-policy.ts attendance.*) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('attendance.outsideGeofenceAction', 'attendance', 'select', ARRAY['FLAG', 'BLOCK']::TEXT[], NULL, NULL, false, NULL, '"FLAG"'::jsonb, '{"en":"Check-in outside the geofence"}'::jsonb, NULL, false, 630, true, CURRENT_TIMESTAMP),
  ('attendance.trackBreaks', 'attendance', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Track breaks"}'::jsonb, NULL, false, 640, true, CURRENT_TIMESTAMP),
  ('attendance.clockSkewToleranceMin', 'attendance', 'number', ARRAY[]::TEXT[], 1, 120, true, 'min', '10'::jsonb, '{"en":"Phone clock difference tolerated"}'::jsonb, NULL, false, 650, true, CURRENT_TIMESTAMP),
  ('attendance.selfieMissingAction', 'attendance', 'select', ARRAY['FLAG', 'BLOCK']::TEXT[], NULL, NULL, false, NULL, '"FLAG"'::jsonb, '{"en":"Check-in without the required selfie"}'::jsonb, NULL, false, 660, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────────────────────── workflow attendance_correction (prisma/seed-workflows.ts) ─────────────────────────────
CREATE TEMP TABLE "_p9_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);
INSERT INTO "_p9_workflows" VALUES
  ('attendance_correction', '{"en":"Attendance correction","hi":"उपस्थिति सुधार","mr":"उपस्थिती दुरुस्ती"}'::jsonb, '{"states":[{"code":"PENDING","category":"OPEN","labels":{"en":"Pending","hi":"लंबित","mr":"प्रलंबित"},"color":"#64748B","initial":true},{"code":"APPROVED","category":"DONE","labels":{"en":"Approved","hi":"स्वीकृत","mr":"मंजूर"},"color":"#16A34A","terminal":true},{"code":"REJECTED","category":"CANCELLED","labels":{"en":"Rejected","hi":"अस्वीकृत","mr":"नाकारले"},"color":"#DC2626","terminal":true},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"},"color":"#DC2626","terminal":true}],"transitions":[{"from":"PENDING","to":"APPROVED","action":"request","labels":{"en":"Correct attendance","hi":"उपस्थिति सुधारें","mr":"उपस्थिती दुरुस्त करा"}},{"from":"PENDING","to":"REJECTED","action":"reject","labels":{"en":"Reject","hi":"अस्वीकार करें","mr":"नाकारा"},"reasonRequired":true},{"from":"PENDING","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"}}]}'::jsonb);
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

-- ───────────────────────────── approval rule attendance_correction_manager (src/planning/planning-defaults.ts) ─────────────────────────────
CREATE TEMP TABLE "_p9_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);
INSERT INTO "_p9_rules" VALUES
  ('attendance_correction_manager', '{"en":"Attendance correction — reporting manager approves","hi":"उपस्थिति सुधार — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"उपस्थिती दुरुस्ती — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'attendance_correction', '{"triggerActions":["request"],"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":24,"reminderHours":[12],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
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

-- ───────────────────────────── permission gate (prisma/seed-rbac.ts PERMISSION_GATES) ─────────────────────────────
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.attendance.correction', ARRAY['att.correction.request', 'att.record.mark']::TEXT[], 'Request an attendance correction (online or sync attendance_correction)')
ON CONFLICT ("key") DO NOTHING;

-- ───────────────────────────── approval requests of Phase 9 core objects (no entity record) ─────────────────────────────
CREATE OR REPLACE FUNCTION approval_request_record_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entity_key IN ('plan', 'plan_change', 'target', 'carry_forward',
                        'attendance_correction', 'leave_request', 'task', 'expense_claim', 'visit', 'customer_verification') THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM entity_records r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.record_id) THEN
    RAISE EXCEPTION 'approval request record % does not exist', NEW.record_id USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END
$$;
