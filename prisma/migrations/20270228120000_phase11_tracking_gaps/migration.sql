-- P11-C89: the times without a position of a person's day (report RPT-07), stored with the figures they belong to:
-- [[from, to], …] in milliseconds since 1970, no coordinates.
--   []         there was none
--   JSON null  nobody can know any more: positions of the day were deleted before this was calculated
--   SQL NULL   not calculated: today, CLOSED rows, and the days from before this column until the step `gaps` of
--              insights.facts has filled them
ALTER TABLE "kpi_daily_facts" ADD COLUMN IF NOT EXISTS "tracking_gaps" JSONB;
ALTER TABLE "kpi_daily_facts" DROP CONSTRAINT IF EXISTS "kpi_daily_facts_gaps_check";
ALTER TABLE "kpi_daily_facts" ADD CONSTRAINT "kpi_daily_facts_gaps_check"
  CHECK ("tracking_gaps" IS NULL OR ("edition" = 'LIVE' AND jsonb_typeof("tracking_gaps") IN ('array', 'null')));

-- the days that wait for the step, newest first: few once they are filled
CREATE INDEX IF NOT EXISTS "kpi_daily_facts_no_gaps_idx" ON "kpi_daily_facts" ("tenant_id", "date", "user_id")
  WHERE "tracking_gaps" IS NULL AND "expected_minutes" > 0 AND "edition" = 'LIVE';
