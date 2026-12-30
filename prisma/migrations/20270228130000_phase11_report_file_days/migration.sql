-- The longest period of a report on the page and in a file can differ (P11-C90): a file is made in the background, in
-- parts, and has more time. Employee productivity joins visits, attendance and activities of every person and day; a year
-- of 5 000 people does not fit into the time of a page.
ALTER TABLE "report_definitions" ADD COLUMN IF NOT EXISTS "file_max_days" INTEGER;
ALTER TABLE "report_definitions" DROP CONSTRAINT IF EXISTS "report_definitions_file_max_days_check";
ALTER TABLE "report_definitions" ADD CONSTRAINT "report_definitions_file_max_days_check"
  CHECK ("file_max_days" IS NULL OR "file_max_days" >= "max_days");
UPDATE "report_definitions" SET "max_days" = 92, "file_max_days" = 366, "updated_at" = CURRENT_TIMESTAMP
 WHERE "code" = 'RPT-05';
