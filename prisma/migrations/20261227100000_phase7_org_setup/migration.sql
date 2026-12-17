-- Phase 7 module 1 (PHASE7_CONTRACT §1 / §2 / §11.1): organization settings, calendars, shifts, weekly offs, holidays,
-- employee calendars, shared import / export jobs; Phase 7 permission keys, gates, navigation and master lists.

-- CreateTable
CREATE TABLE "org_settings" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "languages" TEXT[] DEFAULT ARRAY['en', 'hi', 'mr']::TEXT[],
    "default_language" TEXT NOT NULL DEFAULT 'en',
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "date_format" TEXT NOT NULL DEFAULT 'DD/MM/YYYY',
    "time_format" TEXT NOT NULL DEFAULT 'HH:mm',
    "distance_unit" TEXT NOT NULL DEFAULT 'KM',
    "week_start" INTEGER NOT NULL DEFAULT 1,
    "working_days" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[],
    "privacy_text" JSONB NOT NULL DEFAULT '{}',
    "planning" JSONB NOT NULL DEFAULT '{}',
    "employee_id" JSONB NOT NULL DEFAULT '{}',
    "geo" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "org_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "calendars" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "calendars_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shifts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "calendar_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "start_time" TEXT NOT NULL,
    "end_time" TEXT NOT NULL,
    "grace_minutes" INTEGER NOT NULL DEFAULT 0,
    "break_minutes" INTEGER NOT NULL DEFAULT 0,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "weekly_offs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "calendar_id" UUID NOT NULL,
    "weekday" INTEGER NOT NULL,
    "weeks" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "half_day" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "weekly_offs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "holidays" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "calendar_id" UUID,
    "territory_node_id" UUID,
    "date" DATE NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "type_code" TEXT NOT NULL,
    "optional" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "holidays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_calendars" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "calendar_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_calendars_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_jobs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "template_version" INTEGER NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_hash" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "partial" BOOLEAN NOT NULL DEFAULT true,
    "options" JSONB NOT NULL DEFAULT '{}',
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "valid_rows" INTEGER NOT NULL DEFAULT 0,
    "invalid_rows" INTEGER NOT NULL DEFAULT 0,
    "created_count" INTEGER NOT NULL DEFAULT 0,
    "updated_count" INTEGER NOT NULL DEFAULT 0,
    "unchanged_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "lease_until" TIMESTAMPTZ(3),
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "validated_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "import_rows" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "row_no" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "errors" JSONB NOT NULL DEFAULT '[]',
    "row_key" TEXT,
    "entity_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_rows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "export_jobs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "filters" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL,
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "file_name" TEXT,
    "content" TEXT,
    "error" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "export_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "org_settings_tenant_id_key" ON "org_settings"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "org_settings_tenant_id_id_key" ON "org_settings"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "calendars_tenant_id_id_key" ON "calendars"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "shifts_tenant_id_calendar_id_idx" ON "shifts"("tenant_id", "calendar_id");

-- CreateIndex
CREATE UNIQUE INDEX "shifts_tenant_id_id_key" ON "shifts"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "weekly_offs_tenant_id_calendar_id_weekday_key" ON "weekly_offs"("tenant_id", "calendar_id", "weekday");

-- CreateIndex
CREATE INDEX "holidays_tenant_id_date_idx" ON "holidays"("tenant_id", "date");

-- CreateIndex
CREATE UNIQUE INDEX "holidays_tenant_id_id_key" ON "holidays"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "employee_calendars_tenant_id_user_id_idx" ON "employee_calendars"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "employee_calendars_tenant_id_id_key" ON "employee_calendars"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "import_jobs_tenant_id_kind_created_at_idx" ON "import_jobs"("tenant_id", "kind", "created_at");

-- CreateIndex
CREATE INDEX "import_jobs_status_lease_until_idx" ON "import_jobs"("status", "lease_until");

-- CreateIndex
CREATE UNIQUE INDEX "import_jobs_tenant_id_id_key" ON "import_jobs"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "import_rows_tenant_id_job_id_status_idx" ON "import_rows"("tenant_id", "job_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "import_rows_tenant_id_job_id_row_no_key" ON "import_rows"("tenant_id", "job_id", "row_no");

-- CreateIndex
CREATE INDEX "export_jobs_tenant_id_kind_created_at_idx" ON "export_jobs"("tenant_id", "kind", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "export_jobs_tenant_id_id_key" ON "export_jobs"("tenant_id", "id");


-- ───────────────────────────── constraints ─────────────────────────────
ALTER TABLE "org_settings"
  ADD CONSTRAINT "org_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "org_settings_week_start_chk" CHECK ("week_start" BETWEEN 1 AND 7),
  ADD CONSTRAINT "org_settings_distance_unit_chk" CHECK ("distance_unit" IN ('KM', 'MI'));
ALTER TABLE "calendars"
  ADD CONSTRAINT "calendars_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
-- One live calendar per code; at most one live default calendar per organization.
CREATE UNIQUE INDEX "calendars_code_live_uq" ON "calendars"("tenant_id", lower("code")) WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "calendars_default_uq" ON "calendars"("tenant_id") WHERE "is_default" AND "deleted_at" IS NULL;
ALTER TABLE "shifts"
  ADD CONSTRAINT "shifts_calendar_fk" FOREIGN KEY ("tenant_id", "calendar_id") REFERENCES "calendars"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "shifts_time_chk" CHECK ("start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "end_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "start_time" <> "end_time"),
  ADD CONSTRAINT "shifts_minutes_chk" CHECK ("grace_minutes" >= 0 AND "break_minutes" >= 0);
CREATE UNIQUE INDEX "shifts_code_live_uq" ON "shifts"("tenant_id", "calendar_id", lower("code")) WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "shifts_default_uq" ON "shifts"("tenant_id", "calendar_id") WHERE "is_default" AND "deleted_at" IS NULL;
ALTER TABLE "weekly_offs"
  ADD CONSTRAINT "weekly_offs_calendar_fk" FOREIGN KEY ("tenant_id", "calendar_id") REFERENCES "calendars"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "weekly_offs_weekday_chk" CHECK ("weekday" BETWEEN 1 AND 7),
  ADD CONSTRAINT "weekly_offs_weeks_chk" CHECK ("weeks" <@ ARRAY[1, 2, 3, 4, 5]);
ALTER TABLE "holidays"
  ADD CONSTRAINT "holidays_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "holidays_calendar_fk" FOREIGN KEY ("tenant_id", "calendar_id") REFERENCES "calendars"("tenant_id", "id"),
  ADD CONSTRAINT "holidays_node_fk" FOREIGN KEY ("tenant_id", "territory_node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "employee_calendars"
  ADD CONSTRAINT "employee_calendars_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "employee_calendars_calendar_fk" FOREIGN KEY ("tenant_id", "calendar_id") REFERENCES "calendars"("tenant_id", "id"),
  ADD CONSTRAINT "employee_calendars_range_chk" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from");
-- Effective-dated rows of one employee never overlap (btree_gist, Phase 5).
ALTER TABLE "employee_calendars" ADD CONSTRAINT "employee_calendars_no_overlap"
  EXCLUDE USING gist ("tenant_id" WITH =, "user_id" WITH =,
                      daterange("effective_from", "effective_to", '[]') WITH &&);
ALTER TABLE "import_jobs"
  ADD CONSTRAINT "import_jobs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "import_jobs_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "import_jobs_kind_chk" CHECK ("kind" IN ('EMPLOYEE', 'CUSTOMER', 'HOLIDAY', 'BEAT')),
  ADD CONSTRAINT "import_jobs_status_chk" CHECK ("status" IN ('QUEUED', 'VALIDATING', 'PREVIEW_READY', 'IMPORTING', 'DONE', 'FAILED', 'CANCELLED')),
  ADD CONSTRAINT "import_jobs_mode_chk" CHECK ("mode" IN ('PREVIEW', 'COMMIT'));
ALTER TABLE "import_rows"
  ADD CONSTRAINT "import_rows_job_fk" FOREIGN KEY ("tenant_id", "job_id") REFERENCES "import_jobs"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "import_rows_status_chk" CHECK ("status" IN ('PENDING', 'VALID', 'INVALID', 'CREATED', 'UPDATED', 'UNCHANGED', 'FAILED'));
ALTER TABLE "export_jobs"
  ADD CONSTRAINT "export_jobs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "export_jobs_created_by_fk" FOREIGN KEY ("tenant_id", "created_by") REFERENCES "users"("tenant_id", "id");

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['org_settings', 'calendars', 'shifts', 'weekly_offs', 'holidays', 'employee_calendars',
                           'import_jobs', 'import_rows', 'export_jobs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;
-- The import runner's recovery scan (PrismaService.withPlatform) lists QUEUED / expired jobs across organizations;
-- read-only, and the rows themselves are only processed inside the job's own tenant transaction.
CREATE POLICY platform_access ON "import_jobs" FOR SELECT USING (current_setting('app.platform_access', true) = 'on');

GRANT SELECT, INSERT, UPDATE, DELETE ON "org_settings", "calendars", "shifts", "weekly_offs", "holidays",
  "employee_calendars", "import_jobs", "import_rows", "export_jobs" TO beatplan_app;
-- Settings / calendars / holidays / jobs are soft-deleted or kept as history: no hard deletes from the API role.
-- weekly_offs are replaced as a set (DELETE allowed); employee_calendars future rows are replaced (DELETE allowed).
REVOKE DELETE ON TABLE "org_settings", "calendars", "shifts", "holidays", "import_jobs", "import_rows", "export_jobs" FROM beatplan_app;

-- ───────────────────────────── existing organizations: settings + default calendar ─────────────────────────────
ALTER TABLE "org_settings" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "calendars" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "shifts" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "weekly_offs" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "org_settings" ("id", "tenant_id", "updated_at")
SELECT gen_random_uuid(), t."id", CURRENT_TIMESTAMP FROM "tenants" t
 WHERE NOT EXISTS (SELECT 1 FROM "org_settings" s WHERE s."tenant_id" = t."id");
UPDATE "org_settings" SET
  "planning" = '{"daysAhead":7,"lockTime":"09:00","sameDayChange":"APPROVAL"}'::jsonb,
  "employee_id" = '{"enabled":true,"pattern":"{PREFIX}-{SEQ:4}","prefix":"EMP","reset":"NEVER"}'::jsonb,
  "geo" = '{"maxVertices":2000}'::jsonb
 WHERE "planning" = '{}'::jsonb;
INSERT INTO "calendars" ("id", "tenant_id", "code", "name", "labels", "is_default", "updated_at")
SELECT gen_random_uuid(), t."id", 'GENERAL', 'General calendar',
       '{"en":"General calendar","hi":"सामान्य कैलेंडर","mr":"सामान्य दिनदर्शिका"}'::jsonb, true, CURRENT_TIMESTAMP
  FROM "tenants" t
 WHERE NOT EXISTS (SELECT 1 FROM "calendars" c WHERE c."tenant_id" = t."id" AND c."deleted_at" IS NULL);
INSERT INTO "shifts" ("id", "tenant_id", "calendar_id", "code", "name", "labels", "start_time", "end_time", "grace_minutes", "break_minutes", "is_default", "updated_at")
SELECT gen_random_uuid(), c."tenant_id", c."id", 'GENERAL', 'General shift',
       '{"en":"General shift","hi":"सामान्य शिफ्ट","mr":"सामान्य शिफ्ट"}'::jsonb, '09:30', '18:30', 15, 60, true, CURRENT_TIMESTAMP
  FROM "calendars" c
 WHERE c."code" = 'GENERAL' AND NOT EXISTS (SELECT 1 FROM "shifts" s WHERE s."calendar_id" = c."id");
INSERT INTO "weekly_offs" ("id", "tenant_id", "calendar_id", "weekday", "weeks", "half_day")
SELECT gen_random_uuid(), c."tenant_id", c."id", 7, ARRAY[]::INT[], false
  FROM "calendars" c
 WHERE c."code" = 'GENERAL' AND NOT EXISTS (SELECT 1 FROM "weekly_offs" w WHERE w."calendar_id" = c."id");
ALTER TABLE "org_settings" FORCE ROW LEVEL SECURITY;
ALTER TABLE "calendars" FORCE ROW LEVEL SECURITY;
ALTER TABLE "shifts" FORCE ROW LEVEL SECURITY;
ALTER TABLE "weekly_offs" FORCE ROW LEVEL SECURITY;

-- STANDARD template: organization setup defaults for new organizations (prisma/seed-org.ts).
UPDATE "tenant_templates" SET "bundle" = jsonb_set("bundle", '{orgSetup}', '{"settings":{},"calendars":[{"code":"GENERAL","name":"General calendar","labels":{"en":"General calendar","hi":"सामान्य कैलेंडर","mr":"सामान्य दिनदर्शिका"},"isDefault":true,"shifts":[{"code":"GENERAL","name":"General shift","labels":{"en":"General shift","hi":"सामान्य शिफ्ट","mr":"सामान्य शिफ्ट"},"startTime":"09:30","endTime":"18:30","graceMinutes":15,"breakMinutes":60,"isDefault":true}],"weeklyOffs":[{"weekday":7,"weeks":[],"halfDay":false}]}]}'::jsonb)
 WHERE "key" = 'STANDARD' AND NOT ("bundle" ? 'orgSetup');

-- ───────── permission catalogue: new keys (appended; existing sort orders unchanged) ─────────
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('org.calendar.view', 'org', NULL, '{"en":"View calendars & holidays","hi":"कैलेंडर और छुट्टियाँ देखें","mr":"दिनदर्शिका आणि सुट्ट्या पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 980, 1, CURRENT_TIMESTAMP),
  ('employee.record.transfer', 'employee', NULL, '{"en":"Transfer employees","hi":"कर्मचारी स्थानांतरित करें","mr":"कर्मचारी बदली करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 990, 1, CURRENT_TIMESTAMP),
  ('team.record.view', 'employee', NULL, '{"en":"View teams","hi":"टीमें देखें","mr":"टीम पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1000, 1, CURRENT_TIMESTAMP),
  ('team.record.manage', 'employee', NULL, '{"en":"Manage teams","hi":"टीमें प्रबंधित करें","mr":"टीम व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1010, 1, CURRENT_TIMESTAMP),
  ('customer.record.import', 'customer', 'customers', '{"en":"Bulk import customers","hi":"ग्राहक बल्क इम्पोर्ट","mr":"ग्राहक एकत्रित आयात"}'::jsonb, '{}'::jsonb, 'WEB', true, 1020, 1, CURRENT_TIMESTAMP),
  ('customer.record.reassign', 'customer', 'customers', '{"en":"Reassign customers","hi":"ग्राहक पुनः सौंपें","mr":"ग्राहक पुन्हा सोपवणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1030, 1, CURRENT_TIMESTAMP),
  ('customer.record.deactivate', 'customer', 'customers', '{"en":"Deactivate customers","hi":"ग्राहक निष्क्रिय करें","mr":"ग्राहक निष्क्रिय करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 1040, 1, CURRENT_TIMESTAMP),
  ('customer.duplicate.review', 'customer', 'customers', '{"en":"Review duplicate customers","hi":"डुप्लिकेट ग्राहकों की समीक्षा","mr":"प्रत ग्राहकांचे पुनरावलोकन"}'::jsonb, '{}'::jsonb, 'WEB', false, 1050, 1, CURRENT_TIMESTAMP),
  ('territory.boundary.manage', 'customer', NULL, '{"en":"Draw / import territory boundaries","hi":"क्षेत्र सीमाएँ बनाएँ / इम्पोर्ट करें","mr":"क्षेत्र सीमा काढणे / आयात करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 1060, 1, CURRENT_TIMESTAMP),
  ('geofence.record.view', 'customer', NULL, '{"en":"View geofences","hi":"जियोफ़ेंस देखें","mr":"जिओफेन्स पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1070, 1, CURRENT_TIMESTAMP),
  ('geofence.record.manage', 'customer', NULL, '{"en":"Manage geofences","hi":"जियोफ़ेंस प्रबंधित करें","mr":"जिओफेन्स व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1080, 1, CURRENT_TIMESTAMP),
  ('beat.record.view', 'bpl', 'beat_planning', '{"en":"View beats","hi":"बीट देखें","mr":"बीट पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 1090, 1, CURRENT_TIMESTAMP),
  ('beat.record.manage', 'bpl', 'beat_planning', '{"en":"Create & edit beats","hi":"बीट बनाएँ और संपादित करें","mr":"बीट तयार व संपादित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1100, 1, CURRENT_TIMESTAMP),
  ('beat.assignment.manage', 'bpl', 'beat_planning', '{"en":"Assign beats","hi":"बीट सौंपें","mr":"बीट सोपवणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1110, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
-- role templates follow the seed
UPDATE "role_templates" SET "permission_keys" = ARRAY['platform.tenant.view', 'platform.tenant.manage', 'platform.subscription.manage', 'platform.quota.manage', 'platform.release.manage', 'platform.settings.manage', 'platform.user.manage', 'platform.support.access', 'platform.audit.view']::TEXT[], "calculated_channel" = 'WEB', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'SUPER_ADMIN';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'employee.record.view', 'report.standard.view']::TEXT[], "calculated_channel" = 'WEB', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'PARTNER_ADMIN';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'org.hierarchy.backdate', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'form.submission.view', 'form.submission.create', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'approval.request.bulk_act', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view', 'audit.log.export', 'org.calendar.view', 'employee.record.transfer', 'team.record.view', 'team.record.manage', 'customer.record.import', 'customer.record.reassign', 'customer.record.deactivate', 'customer.duplicate.review', 'territory.boundary.manage', 'geofence.record.view', 'geofence.record.manage', 'beat.record.view', 'beat.record.manage', 'beat.assignment.manage']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'ORG_ADMIN';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'bpl.plan.view', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'beat.record.view', 'team.record.view', 'geofence.record.view', 'customer.record.verify', 'org.calendar.view', 'portal.org.access', 'dashboard.org.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'customer.record.export', 'portal.mobile.access']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'BUSINESS_HEAD';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'bpl.plan.view', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'beat.record.view', 'team.record.view', 'geofence.record.view', 'customer.record.verify', 'org.calendar.view', 'report.standard.view', 'portal.mobile.access']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'REGIONAL_MANAGER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'bpl.plan.view', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'beat.record.view', 'team.record.view', 'geofence.record.view', 'customer.record.verify', 'org.calendar.view', 'portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'report.standard.view']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'MANAGER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'portal.manager.access', 'dashboard.team.view', 'visit.record.view', 'att.record.view', 'task.record.create']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'TEAM_LEADER';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit']::TEXT[], "calculated_channel" = 'MOBILE', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'FIELD_EMPLOYEE';
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.employee.access', 'portal.mobile.access', 'customer.record.view', 'bpl.plan.view', 'visit.record.view', 'notify.center.view']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'DEALER';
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
CREATE TEMP TABLE "_p7org_lists" ("key" TEXT PRIMARY KEY, "labels" JSONB, "allow_custom" BOOLEAN, "sort_order" INT);
INSERT INTO "_p7org_lists" VALUES
  ('department', '{"en":"Department","hi":"विभाग","mr":"विभाग"}'::jsonb, false, 140),
  ('designation', '{"en":"Designation","hi":"पदनाम","mr":"पदनाम"}'::jsonb, false, 150),
  ('grade', '{"en":"Grade","hi":"ग्रेड","mr":"श्रेणी"}'::jsonb, false, 160),
  ('employment_type', '{"en":"Employment type","hi":"रोज़गार का प्रकार","mr":"रोजगाराचा प्रकार"}'::jsonb, false, 170),
  ('holiday_type', '{"en":"Holiday type","hi":"छुट्टी का प्रकार","mr":"सुट्टीचा प्रकार"}'::jsonb, false, 180),
  ('customer_type', '{"en":"Customer type","hi":"ग्राहक का प्रकार","mr":"ग्राहकाचा प्रकार"}'::jsonb, false, 190),
  ('priority', '{"en":"Priority","hi":"प्राथमिकता","mr":"प्राधान्य"}'::jsonb, false, 200),
  ('customer_status', '{"en":"Customer status","hi":"ग्राहक स्थिति","mr":"ग्राहक स्थिती"}'::jsonb, false, 210),
  ('verification_reason', '{"en":"Verification rejection reason","hi":"सत्यापन अस्वीकृति का कारण","mr":"पडताळणी नाकारण्याचे कारण"}'::jsonb, false, 220),
  ('duplicate_override_reason', '{"en":"Duplicate override reason","hi":"डुप्लिकेट अनदेखी का कारण","mr":"प्रत दुर्लक्षित करण्याचे कारण"}'::jsonb, false, 230);
CREATE TEMP TABLE "_p7org_values" ("list_key" TEXT, "code" TEXT, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p7org_values" VALUES
  ('department', 'SALES', 1, '{"en":"Sales","hi":"बिक्री","mr":"विक्री"}'::jsonb, NULL, '{}'::jsonb),
  ('department', 'MARKETING', 2, '{"en":"Marketing","hi":"मार्केटिंग","mr":"मार्केटिंग"}'::jsonb, NULL, '{}'::jsonb),
  ('department', 'OPERATIONS', 3, '{"en":"Operations","hi":"संचालन","mr":"कामकाज"}'::jsonb, NULL, '{}'::jsonb),
  ('department', 'SERVICE', 4, '{"en":"Service","hi":"सेवा","mr":"सेवा"}'::jsonb, NULL, '{}'::jsonb),
  ('department', 'HR', 5, '{"en":"Human resources","hi":"मानव संसाधन","mr":"मनुष्यबळ"}'::jsonb, NULL, '{}'::jsonb),
  ('department', 'FINANCE', 6, '{"en":"Finance","hi":"वित्त","mr":"वित्त"}'::jsonb, NULL, '{}'::jsonb),
  ('department', 'ADMIN', 7, '{"en":"Administration","hi":"प्रशासन","mr":"प्रशासन"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'SALES_EXECUTIVE', 1, '{"en":"Sales executive","hi":"सेल्स एग्जीक्यूटिव","mr":"सेल्स एक्झिक्युटिव्ह"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'SENIOR_SALES_EXECUTIVE', 2, '{"en":"Senior sales executive","hi":"सीनियर सेल्स एग्जीक्यूटिव","mr":"वरिष्ठ सेल्स एक्झिक्युटिव्ह"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'MERCHANDISER', 3, '{"en":"Merchandiser","hi":"मर्चेंडाइज़र","mr":"मर्चेंडायझर"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'TEAM_LEADER', 4, '{"en":"Team leader","hi":"टीम लीडर","mr":"टीम लीडर"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'AREA_MANAGER', 5, '{"en":"Area sales manager","hi":"एरिया सेल्स मैनेजर","mr":"एरिया सेल्स व्यवस्थापक"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'REGIONAL_MANAGER', 6, '{"en":"Regional manager","hi":"क्षेत्रीय प्रबंधक","mr":"प्रादेशिक व्यवस्थापक"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'ZONAL_HEAD', 7, '{"en":"Zonal head","hi":"ज़ोनल हेड","mr":"विभाग प्रमुख"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'HR_EXECUTIVE', 8, '{"en":"HR executive","hi":"एचआर एग्जीक्यूटिव","mr":"एचआर एक्झिक्युटिव्ह"}'::jsonb, NULL, '{}'::jsonb),
  ('designation', 'ADMINISTRATOR', 9, '{"en":"Administrator","hi":"प्रशासक","mr":"प्रशासक"}'::jsonb, NULL, '{}'::jsonb),
  ('grade', 'G1', 1, '{"en":"Grade 1","hi":"ग्रेड 1","mr":"श्रेणी 1"}'::jsonb, NULL, '{}'::jsonb),
  ('grade', 'G2', 2, '{"en":"Grade 2","hi":"ग्रेड 2","mr":"श्रेणी 2"}'::jsonb, NULL, '{}'::jsonb),
  ('grade', 'G3', 3, '{"en":"Grade 3","hi":"ग्रेड 3","mr":"श्रेणी 3"}'::jsonb, NULL, '{}'::jsonb),
  ('grade', 'G4', 4, '{"en":"Grade 4","hi":"ग्रेड 4","mr":"श्रेणी 4"}'::jsonb, NULL, '{}'::jsonb),
  ('grade', 'G5', 5, '{"en":"Grade 5","hi":"ग्रेड 5","mr":"श्रेणी 5"}'::jsonb, NULL, '{}'::jsonb),
  ('employment_type', 'PERMANENT', 1, '{"en":"Permanent","hi":"स्थायी","mr":"कायम"}'::jsonb, NULL, '{}'::jsonb),
  ('employment_type', 'PROBATION', 2, '{"en":"Probation","hi":"परिवीक्षा","mr":"परिविक्षा"}'::jsonb, NULL, '{}'::jsonb),
  ('employment_type', 'CONTRACT', 3, '{"en":"Contract","hi":"अनुबंध","mr":"करार"}'::jsonb, NULL, '{}'::jsonb),
  ('employment_type', 'INTERN', 4, '{"en":"Intern","hi":"इंटर्न","mr":"इंटर्न"}'::jsonb, NULL, '{}'::jsonb),
  ('holiday_type', 'NATIONAL', 1, '{"en":"National holiday","hi":"राष्ट्रीय अवकाश","mr":"राष्ट्रीय सुट्टी"}'::jsonb, '#DC2626', '{}'::jsonb),
  ('holiday_type', 'FESTIVAL', 2, '{"en":"Festival","hi":"त्योहार","mr":"सण"}'::jsonb, '#EA580C', '{}'::jsonb),
  ('holiday_type', 'REGIONAL', 3, '{"en":"Regional holiday","hi":"क्षेत्रीय अवकाश","mr":"प्रादेशिक सुट्टी"}'::jsonb, '#2563EB', '{}'::jsonb),
  ('holiday_type', 'COMPANY', 4, '{"en":"Company holiday","hi":"कंपनी अवकाश","mr":"कंपनी सुट्टी"}'::jsonb, '#0F766E', '{}'::jsonb),
  ('customer_type', 'RETAILER', 1, '{"en":"Retailer","hi":"रिटेलर","mr":"किरकोळ विक्रेता"}'::jsonb, NULL, '{}'::jsonb),
  ('customer_type', 'WHOLESALER', 2, '{"en":"Wholesaler","hi":"थोक विक्रेता","mr":"घाऊक विक्रेता"}'::jsonb, NULL, '{}'::jsonb),
  ('customer_type', 'DISTRIBUTOR', 3, '{"en":"Distributor","hi":"वितरक","mr":"वितरक"}'::jsonb, NULL, '{}'::jsonb),
  ('customer_type', 'MODERN_TRADE', 4, '{"en":"Modern trade","hi":"मॉडर्न ट्रेड","mr":"मॉडर्न ट्रेड"}'::jsonb, NULL, '{}'::jsonb),
  ('customer_type', 'INSTITUTION', 5, '{"en":"Institution","hi":"संस्थान","mr":"संस्था"}'::jsonb, NULL, '{}'::jsonb),
  ('customer_type', 'OTHER', 9, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{}'::jsonb),
  ('priority', 'HIGH', 1, '{"en":"High","hi":"उच्च","mr":"उच्च"}'::jsonb, '#DC2626', '{}'::jsonb),
  ('priority', 'MEDIUM', 2, '{"en":"Medium","hi":"मध्यम","mr":"मध्यम"}'::jsonb, '#D97706', '{}'::jsonb),
  ('priority', 'LOW', 3, '{"en":"Low","hi":"निम्न","mr":"कमी"}'::jsonb, '#16A34A', '{}'::jsonb),
  ('customer_status', 'ACTIVE', 1, '{"en":"Active","hi":"सक्रिय","mr":"सक्रिय"}'::jsonb, '#16A34A', '{"active":true}'::jsonb),
  ('customer_status', 'INACTIVE', 2, '{"en":"Inactive","hi":"निष्क्रिय","mr":"निष्क्रिय"}'::jsonb, '#6B7280', '{"active":false}'::jsonb),
  ('customer_status', 'CLOSED', 3, '{"en":"Closed / shut down","hi":"बंद","mr":"बंद"}'::jsonb, '#991B1B', '{"active":false}'::jsonb),
  ('verification_reason', 'DUPLICATE', 1, '{"en":"Duplicate of an existing customer","hi":"मौजूदा ग्राहक का डुप्लिकेट","mr":"विद्यमान ग्राहकाची प्रत"}'::jsonb, NULL, '{}'::jsonb),
  ('verification_reason', 'WRONG_LOCATION', 2, '{"en":"Wrong location","hi":"गलत स्थान","mr":"चुकीचे स्थान"}'::jsonb, NULL, '{}'::jsonb),
  ('verification_reason', 'INCOMPLETE', 3, '{"en":"Incomplete details","hi":"अधूरी जानकारी","mr":"अपूर्ण माहिती"}'::jsonb, NULL, '{}'::jsonb),
  ('verification_reason', 'NOT_ELIGIBLE', 4, '{"en":"Not eligible","hi":"पात्र नहीं","mr":"पात्र नाही"}'::jsonb, NULL, '{}'::jsonb),
  ('verification_reason', 'OTHER', 9, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{"remarkRequired":true}'::jsonb),
  ('duplicate_override_reason', 'DIFFERENT_BUSINESS', 1, '{"en":"Different business at the same place","hi":"एक ही जगह अलग व्यवसाय","mr":"एकाच ठिकाणी वेगळा व्यवसाय"}'::jsonb, NULL, '{}'::jsonb),
  ('duplicate_override_reason', 'NEW_BRANCH', 2, '{"en":"New branch of the same owner","hi":"उसी मालिक की नई शाखा","mr":"त्याच मालकाची नवी शाखा"}'::jsonb, NULL, '{}'::jsonb),
  ('duplicate_override_reason', 'SHARED_PHONE', 3, '{"en":"Shared phone number","hi":"साझा फ़ोन नंबर","mr":"सामायिक फोन नंबर"}'::jsonb, NULL, '{}'::jsonb),
  ('duplicate_override_reason', 'OTHER', 9, '{"en":"Other","hi":"अन्य","mr":"इतर"}'::jsonb, NULL, '{"remarkRequired":true}'::jsonb);
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}', COALESCE(tt."bundle" -> 'masters', '[]'::jsonb) || COALESCE((
         SELECT jsonb_agg(jsonb_build_object('key', l."key", 'labels', l."labels", 'values', (
                  SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order",
                           'labels', v."labels", 'color', v."color", 'metadata', v."metadata")) ORDER BY v."sort_order")
                    FROM "_p7org_values" v WHERE v."list_key" = l."key")) ORDER BY l."sort_order")
           FROM "_p7org_lists" l
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(tt."bundle" -> 'masters', '[]'::jsonb)) m
                             WHERE m ->> 'key' = l."key")), '[]'::jsonb))
 WHERE tt."key" = 'STANDARD';
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), t."id", p."key", p."labels", true, p."allow_custom", p."sort_order", CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p7org_lists" p
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = t."id" AND l."key" = p."key");
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l JOIN "_p7org_values" v ON v."list_key" = l."key"
 WHERE l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p7org_values";
DROP TABLE "_p7org_lists";
-- ───────── existing organizations: system roles gain their template's new keys ─────────
CREATE TEMP TABLE "_p7org_tpl" ("key" TEXT PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_p7org_tpl" VALUES
  ('ORG_ADMIN', ARRAY['org.calendar.view', 'employee.record.transfer', 'team.record.view', 'team.record.manage', 'customer.record.import', 'customer.record.reassign', 'customer.record.deactivate', 'customer.duplicate.review', 'territory.boundary.manage', 'geofence.record.view', 'geofence.record.manage', 'beat.record.view', 'beat.record.manage', 'beat.assignment.manage']::TEXT[]),
  ('BUSINESS_HEAD', ARRAY['beat.record.view', 'team.record.view', 'geofence.record.view', 'org.calendar.view']::TEXT[]),
  ('REGIONAL_MANAGER', ARRAY['beat.record.view', 'team.record.view', 'geofence.record.view', 'org.calendar.view']::TEXT[]),
  ('MANAGER', ARRAY['beat.record.view', 'team.record.view', 'geofence.record.view', 'org.calendar.view']::TEXT[]),
  ('AUDITOR', ARRAY['team.record.view', 'org.calendar.view']::TEXT[]);
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p7org_role_add" ("role_id" UUID PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_p7org_role_add"
SELECT r."id", ARRAY(SELECT k FROM unnest(t."add_keys") k WHERE NOT k = ANY (r."permission_keys"))
  FROM "roles" r JOIN "_p7org_tpl" t ON t."key" = r."key"
 WHERE r."is_system_role" AND r."deleted_at" IS NULL;
DELETE FROM "_p7org_role_add" WHERE cardinality("add_keys") = 0;
UPDATE "roles" r
   SET "permission_keys" = r."permission_keys" || c."add_keys", "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p7org_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Sumago seed update: Phase 7 organization setup, people, territory, customers, beats permissions'
  FROM "roles" r JOIN "_p7org_role_add" c ON c."role_id" = r."id";
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "roles" r JOIN "_p7org_role_add" c ON c."role_id" = r."id" WHERE r."tenant_id" = t."id");
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p7org_role_add";
DROP TABLE "_p7org_tpl";
UPDATE "tenants" t SET "config_version" = t."config_version" + 1;
