-- RPT-05: the first check-in and the last check-out of the people and days of ONE page, and whether a person checked in
-- on a day of which the daily facts say nothing. By the time of the check-in, not by the planned day, which can be
-- another one: without this index every visit of the person is read for it.
CREATE INDEX IF NOT EXISTS "visits_tenant_user_check_in_idx" ON "visits"("tenant_id", "user_id", "check_in_at")
  INCLUDE ("check_out_at") WHERE "check_in_at" IS NOT NULL AND "deleted_at" IS NULL;
