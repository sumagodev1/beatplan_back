-- Phase 11 B4a (PHASE11_CONTRACT §2.6 v2.5): a week or month whose coverage rows were written completely at least once.
-- The step `period` writes them in several transactions; until its first run is complete the rows are only a part, so a
-- reader uses them only when this record exists. No record is made for periods that were calculated before: whether such
-- a run was complete is not known, their coverage is calculated in the request until the job has run again.
CREATE TABLE "kpi_period_calculated" (
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "calculated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_period_calculated_pkey" PRIMARY KEY ("tenant_id", "period_id")
);
ALTER TABLE "kpi_period_calculated" ADD CONSTRAINT "kpi_period_calculated_period_fk"
  FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "kpi_period_calculated" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_period_calculated" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_period_calculated"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "kpi_period_calculated" TO beatplan_app;
