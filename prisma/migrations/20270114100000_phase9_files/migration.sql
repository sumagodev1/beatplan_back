-- Phase 9 module 1 (PHASE9_CONTRACT §1 / §11.1): files service — platform purpose catalogue, file metadata (RLS),
-- organization policy files.pendingUploadHours.

-- ───────────────────────────── platform catalogue: file purposes (src/files/file-purposes.ts) ─────────────────────────────
CREATE TABLE "file_purposes" (
    "key" TEXT NOT NULL,
    "allowed_mime" TEXT[] NOT NULL,
    "max_bytes" INTEGER NOT NULL,
    "parent_types" TEXT[] NOT NULL,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "system_only" BOOLEAN NOT NULL DEFAULT false,
    "retention_days" INTEGER,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "file_purposes_pkey" PRIMARY KEY ("key"),
    CONSTRAINT "file_purposes_key_check" CHECK ("key" ~ '^[A-Z][A-Z0-9_]*$'),
    CONSTRAINT "file_purposes_max_check" CHECK ("max_bytes" > 0)
);
GRANT SELECT ON "file_purposes" TO beatplan_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE "file_purposes" FROM beatplan_app;

INSERT INTO "file_purposes" ("key", "allowed_mime", "max_bytes", "parent_types", "sensitive", "system_only", "retention_days", "labels", "updated_at") VALUES
  ('ATTENDANCE_SELFIE', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic']::TEXT[], 5242880, ARRAY['attendance_day']::TEXT[], true, false, NULL, '{"en":"Attendance selfie"}'::jsonb, CURRENT_TIMESTAMP),
  ('VISIT_PHOTO', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic']::TEXT[], 10485760, ARRAY['visit']::TEXT[], false, false, NULL, '{"en":"Visit photo"}'::jsonb, CURRENT_TIMESTAMP),
  ('VISIT_SIGNATURE', ARRAY['image/png', 'image/jpeg', 'image/webp']::TEXT[], 2097152, ARRAY['visit']::TEXT[], false, false, NULL, '{"en":"Customer signature"}'::jsonb, CURRENT_TIMESTAMP),
  ('VISIT_DOCUMENT', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']::TEXT[], 20971520, ARRAY['visit']::TEXT[], false, false, NULL, '{"en":"Visit document"}'::jsonb, CURRENT_TIMESTAMP),
  ('TASK_EVIDENCE', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']::TEXT[], 10485760, ARRAY['task']::TEXT[], false, false, NULL, '{"en":"Task evidence"}'::jsonb, CURRENT_TIMESTAMP),
  ('EXPENSE_RECEIPT', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']::TEXT[], 10485760, ARRAY['expense_item']::TEXT[], false, false, NULL, '{"en":"Expense receipt"}'::jsonb, CURRENT_TIMESTAMP),
  ('CUSTOMER_PHOTO', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic']::TEXT[], 10485760, ARRAY['customer']::TEXT[], false, false, NULL, '{"en":"Customer photo"}'::jsonb, CURRENT_TIMESTAMP),
  ('FORM_FILE', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf', 'text/csv', 'text/plain']::TEXT[], 20971520, ARRAY['form_submission', 'entity_record', 'visit']::TEXT[], false, false, NULL, '{"en":"Form file"}'::jsonb, CURRENT_TIMESTAMP),
  ('LEAVE_DOCUMENT', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']::TEXT[], 10485760, ARRAY['leave_request']::TEXT[], true, false, NULL, '{"en":"Leave document"}'::jsonb, CURRENT_TIMESTAMP),
  ('CORRECTION_EVIDENCE', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']::TEXT[], 10485760, ARRAY['attendance_correction']::TEXT[], false, false, NULL, '{"en":"Attendance correction evidence"}'::jsonb, CURRENT_TIMESTAMP),
  ('ENTITY_ATTACHMENT', ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf', 'text/csv', 'text/plain']::TEXT[], 20971520, ARRAY['entity_record', 'customer']::TEXT[], false, false, NULL, '{"en":"Attachment"}'::jsonb, CURRENT_TIMESTAMP),
  ('EXPORT', ARRAY['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']::TEXT[], 209715200, ARRAY['export_job']::TEXT[], true, true, 7, '{"en":"Export file"}'::jsonb, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- ───────────────────────────── file metadata (tenant data, FORCE RLS) ─────────────────────────────
CREATE TABLE "file_metadata" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "owner_user_id" UUID,
    "parent_type" TEXT,
    "parent_id" UUID,
    "storage_key" TEXT NOT NULL,
    "mime" TEXT,
    "size_bytes" BIGINT,
    "sha256" TEXT,
    "file_name" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING_UPLOAD',
    "captured_at" TIMESTAMPTZ(3),
    "capture_lat" DOUBLE PRECISION,
    "capture_lng" DOUBLE PRECISION,
    "exif" JSONB,
    "flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "scan_status" TEXT NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),
    "retain_until" TIMESTAMPTZ(3),
    "purged_at" TIMESTAMPTZ(3),
    CONSTRAINT "file_metadata_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "file_metadata_status_check" CHECK ("status" IN ('PENDING_UPLOAD', 'READY', 'QUARANTINED', 'REJECTED', 'MISSING', 'DELETED')),
    CONSTRAINT "file_metadata_scan_check" CHECK ("scan_status" IN ('PENDING', 'CLEAN', 'INFECTED', 'ERROR')),
    CONSTRAINT "file_metadata_parent_check" CHECK (("parent_type" IS NULL) = ("parent_id" IS NULL))
);
CREATE UNIQUE INDEX "file_metadata_tenant_id_id_key" ON "file_metadata"("tenant_id", "id");
CREATE UNIQUE INDEX "file_metadata_storage_key_key" ON "file_metadata"("storage_key");
CREATE INDEX "file_metadata_tenant_id_parent_type_parent_id_idx" ON "file_metadata"("tenant_id", "parent_type", "parent_id");
CREATE INDEX "file_metadata_tenant_id_sha256_idx" ON "file_metadata"("tenant_id", "sha256");
CREATE INDEX "file_metadata_tenant_id_status_created_at_idx" ON "file_metadata"("tenant_id", "status", "created_at");
ALTER TABLE "file_metadata" ADD CONSTRAINT "file_metadata_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "file_metadata" ADD CONSTRAINT "file_metadata_purpose_fk" FOREIGN KEY ("purpose") REFERENCES "file_purposes"("key");
ALTER TABLE "file_metadata" ADD CONSTRAINT "file_metadata_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");

ALTER TABLE "file_metadata" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "file_metadata" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "file_metadata"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON "file_metadata" TO beatplan_app;
-- Files are never hard-deleted by the API role (soft delete + files.maintenance purges the object only).
REVOKE DELETE ON TABLE "file_metadata" FROM beatplan_app;

-- ───────────────────────────── policy: files.pendingUploadHours (prisma/seed-policy.ts) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('files.pendingUploadHours', 'files', 'number', ARRAY[]::TEXT[], 1, 720, true, 'h', '72'::jsonb, '{"en":"Evidence not uploaded after this many hours is marked missing"}'::jsonb, NULL, true, 640, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
