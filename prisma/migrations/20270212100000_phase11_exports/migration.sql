-- Phase 11 module B7a (PHASE11_CONTRACT §6, §8.1): exports as background jobs. Additive and safe to run twice.
-- `source IS NOT NULL` marks a job of the export runner; the synchronous exports of attendance and expenses keep their
-- rows (status DONE) as they are.

ALTER TABLE "export_jobs"
  ADD COLUMN IF NOT EXISTS "source" JSONB,
  ADD COLUMN IF NOT EXISTS "definition" JSONB,
  ADD COLUMN IF NOT EXISTS "format" TEXT,
  ADD COLUMN IF NOT EXISTS "locale" TEXT,
  ADD COLUMN IF NOT EXISTS "progress_rows" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "total_rows" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "total_estimated" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "size_bytes" BIGINT,
  ADD COLUMN IF NOT EXISTS "file_id" UUID,
  ADD COLUMN IF NOT EXISTS "attempt" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lease_until" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "lease_owner" TEXT,
  ADD COLUMN IF NOT EXISTS "scope_type" TEXT,
  ADD COLUMN IF NOT EXISTS "reason" TEXT,
  ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "expires_at" TIMESTAMPTZ(3);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'export_jobs_job_check') THEN
    ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_job_check" CHECK ("source" IS NULL OR (
      "status" IN ('QUEUED', 'RUNNING', 'READY', 'EXPIRED', 'FAILED', 'CANCELLED')
      AND "definition" IS NOT NULL AND "format" IS NOT NULL AND "locale" IS NOT NULL
      AND ("status" <> 'READY' OR ("file_id" IS NOT NULL AND "expires_at" IS NOT NULL))));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'export_jobs_file_fk') THEN
    ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_file_fk"
      FOREIGN KEY ("tenant_id", "file_id") REFERENCES "file_metadata"("tenant_id", "id");
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS "export_jobs_status_lease_until_idx" ON "export_jobs"("status", "lease_until");
CREATE INDEX IF NOT EXISTS "export_jobs_tenant_id_created_by_created_at_idx" ON "export_jobs"("tenant_id", "created_by", "created_at");

-- The runner looks for waiting jobs of all organizations (PrismaService.withPlatform): read-only. A job is only changed
-- inside its own organization's transaction.
DROP POLICY IF EXISTS platform_access ON "export_jobs";
CREATE POLICY platform_access ON "export_jobs" FOR SELECT USING (current_setting('app.platform_access', true) = 'on');

-- Whose records went into a file (§6.6), checked at every download; deleted with the file.
CREATE TABLE IF NOT EXISTS "export_job_subjects" (
    "job_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "customer_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "node_ids" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
    "scope_hash" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "export_job_subjects_pkey" PRIMARY KEY ("job_id")
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'export_job_subjects_job_fk') THEN
    ALTER TABLE "export_job_subjects" ADD CONSTRAINT "export_job_subjects_job_fk"
      FOREIGN KEY ("tenant_id", "job_id") REFERENCES "export_jobs"("tenant_id", "id") ON DELETE CASCADE;
  END IF;
END
$$;
ALTER TABLE "export_job_subjects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "export_job_subjects" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "export_job_subjects";
CREATE POLICY tenant_isolation_policy ON "export_job_subjects"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "export_job_subjects" TO beatplan_app;

-- File purpose: size of a large export, PDF for later (no writer yet)
UPDATE "file_purposes"
   SET "max_bytes" = GREATEST("max_bytes", 1073741824),
       "allowed_mime" = CASE WHEN 'application/pdf' = ANY("allowed_mime") THEN "allowed_mime"
                             ELSE array_append("allowed_mime", 'application/pdf') END
 WHERE "key" = 'EXPORT';
