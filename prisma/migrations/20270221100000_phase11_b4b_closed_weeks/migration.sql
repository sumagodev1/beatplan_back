-- Phase 11 B4b — closed weeks (PHASE11_CONTRACT §2.7, §2.9).

-- The structure of a closed week (§2.7 v2.5): a CLOSED row keeps the path from the top node down to its placement on
-- that day (period facts: on the last day of the period; territory = the customer's), so that a back-dated restructure
-- never changes a closed value. Top node first, the placement last. NULL in LIVE rows, and in CLOSED rows written before
-- this migration (readers fall back to the structure history for them).
ALTER TABLE "kpi_daily_facts" ADD COLUMN "org_path" UUID[];
ALTER TABLE "kpi_daily_facts" ADD COLUMN "territory_path" UUID[];
ALTER TABLE "kpi_daily_facts" ADD CONSTRAINT "kpi_daily_facts_path_closed_ck"
  CHECK ("edition" = 'CLOSED' OR ("org_path" IS NULL AND "territory_path" IS NULL));
ALTER TABLE "kpi_period_facts" ADD COLUMN "org_path" UUID[];
ALTER TABLE "kpi_period_facts" ADD COLUMN "territory_path" UUID[];
ALTER TABLE "kpi_period_facts" ADD CONSTRAINT "kpi_period_facts_path_closed_ck"
  CHECK ("edition" = 'CLOSED' OR ("org_path" IS NULL AND "territory_path" IS NULL));
CREATE INDEX "kpi_daily_facts_closed_org_path_idx" ON "kpi_daily_facts" USING GIN ("org_path")
  WHERE "edition" = 'CLOSED';
CREATE INDEX "kpi_daily_facts_closed_territory_path_idx" ON "kpi_daily_facts" USING GIN ("territory_path")
  WHERE "edition" = 'CLOSED';
CREATE INDEX "kpi_period_facts_closed_org_path_idx" ON "kpi_period_facts" USING GIN ("org_path")
  WHERE "edition" = 'CLOSED';
CREATE INDEX "kpi_period_facts_closed_territory_path_idx" ON "kpi_period_facts" USING GIN ("territory_path")
  WHERE "edition" = 'CLOSED';

-- The week summary keeps planned work to date (§2.9: Adherence % of an open week by planned to date, like the KPI).
-- NULL in rows written before: they read `planned`.
ALTER TABLE "week_summaries" ADD COLUMN "planned_to_date" INTEGER;
