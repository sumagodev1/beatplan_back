-- B7b: a file of a report whose data is still being prepared (REPORT_BUILDING) waits in the queue instead of holding a
-- place of the organization; it is tried again every few minutes and fails after some hours.
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "not_before" TIMESTAMPTZ(3);
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "building_since" TIMESTAMPTZ(3);
ALTER TABLE "export_jobs" ADD COLUMN IF NOT EXISTS "building_attempts" INTEGER NOT NULL DEFAULT 0;
