-- B7b: a file of a report whose data is still being prepared (REPORT_BUILDING) waits in the queue instead of holding a
-- place of the organization; it is tried again every few minutes and fails after some hours.
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "not_before" TIMESTAMPTZ(3);
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "building_since" TIMESTAMPTZ(3);
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "building_attempts" INTEGER NOT NULL DEFAULT 0;

-- B7b: per subject of a file the openings (keys with their scope: the rows, a column of its own) it was open to when its
-- batch was written, parallel to user_ids ‖ customer_ids ‖ node_ids; READY and every download check each of them now.
-- Without bits the file is held against the hash of its scopes (too many subjects for lists: then the lists are empty).
ALTER TABLE "export_job_subjects" ADD COLUMN IF NOT EXISTS "open_bits" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "export_job_subjects" DROP CONSTRAINT IF EXISTS "export_job_subjects_bits_length";
ALTER TABLE "export_job_subjects" ADD CONSTRAINT "export_job_subjects_bits_length" CHECK (
  cardinality("open_bits") = cardinality("user_ids") + cardinality("customer_ids") + cardinality("node_ids")
  OR (cardinality("open_bits") = 0 AND "scope_hash" IS NOT NULL));
