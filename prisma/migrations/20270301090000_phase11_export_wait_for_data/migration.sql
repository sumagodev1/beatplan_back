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
-- Files made before (B7a: lists of customers, people) had only the rows: one 1 per subject, the opening of the rows.
-- The table has FORCE RLS: without it for this statement the owner that runs the migration would see no row at all.
-- All in the one transaction of the migration, so the table is never without FORCE once committed.
ALTER TABLE "export_job_subjects" NO FORCE ROW LEVEL SECURITY;
UPDATE "export_job_subjects"
   SET "open_bits" = array_fill(1, ARRAY[cardinality("user_ids") + cardinality("customer_ids") + cardinality("node_ids")])
 WHERE "scope_hash" IS NULL AND cardinality("open_bits") = 0
   AND cardinality("user_ids") + cardinality("customer_ids") + cardinality("node_ids") > 0;
ALTER TABLE "export_job_subjects" FORCE ROW LEVEL SECURITY;
ALTER TABLE "export_job_subjects" ADD CONSTRAINT "export_job_subjects_bits_length" CHECK (
  cardinality("open_bits") = cardinality("user_ids") + cardinality("customer_ids") + cardinality("node_ids")
  OR (cardinality("open_bits") = 0 AND "scope_hash" IS NOT NULL));
