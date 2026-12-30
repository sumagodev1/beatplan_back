-- Standard reports over many people (P11-C80). RPT-05 needs the first check-in and the last check-out of every person and
-- day: by the time of the check-in, not by the planned day, which can be another one. The two other columns are in the
-- index, so that the table itself is not read.
CREATE INDEX IF NOT EXISTS "visits_tenant_check_in_idx" ON "visits"("tenant_id", "check_in_at")
  INCLUDE ("user_id", "check_out_at") WHERE "check_in_at" IS NOT NULL AND "deleted_at" IS NULL;

-- The location summaries of everybody for a period
CREATE INDEX IF NOT EXISTS "location_daily_summaries_tenant_id_date_idx" ON "location_daily_summaries"("tenant_id", "date");
