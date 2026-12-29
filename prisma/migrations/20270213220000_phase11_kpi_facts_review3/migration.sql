-- Phase 11 B3b technical review (P11-B42, B44, B45)
-- 1. kpi_period_marks append-only (as kpi_dirty_marks): own id, no unique key. The period step reads the ids of a
--    period's marks, calculates it, and deletes exactly those ids afterwards; a mark written meanwhile (also one whose
--    transaction commits later) stays for the next run, and a stopped run loses nothing. No ON CONFLICT any more, so
--    a writer never waits for the period step.
ALTER TABLE "kpi_period_marks" DROP CONSTRAINT "kpi_period_marks_pkey";
ALTER TABLE "kpi_period_marks" ADD COLUMN "id" BIGINT GENERATED ALWAYS AS IDENTITY;
ALTER TABLE "kpi_period_marks" ADD CONSTRAINT "kpi_period_marks_pkey" PRIMARY KEY ("id");
CREATE INDEX "kpi_period_marks_tenant_period_idx" ON "kpi_period_marks"("tenant_id", "period_id");

-- 2. the oldest marks through an index (a chunk never reads the whole backlog); fresh marks before range marks
CREATE INDEX "kpi_dirty_marks_fresh_idx" ON "kpi_dirty_marks"("tenant_id", "id") WHERE "reason" NOT LIKE 'range:%';
CREATE INDEX "kpi_dirty_marks_range_idx" ON "kpi_dirty_marks"("tenant_id", "id") WHERE "reason" LIKE 'range:%';

-- 3. a customer deleted or restored: one row per organization first (the oldest creation moment of the changed
--    customers), then its periods that have begun — an UPDATE of many customers no longer joins every row
CREATE OR REPLACE FUNCTION kpi_mark_customer_periods() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH x AS MATERIALIZED (
    SELECT n.tenant_id, min(n.created_at) AS at
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE o.deleted_at IS DISTINCT FROM n.deleted_at
     GROUP BY n.tenant_id)
  INSERT INTO kpi_period_marks (tenant_id, period_id)
  SELECT x.tenant_id, pp.id
    FROM x JOIN planning_periods pp ON pp.tenant_id = x.tenant_id AND pp.kind IN ('WEEK', 'MONTH')
         AND pp.end_date >= (x.at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = x.tenant_id), 'UTC'))::date
         AND pp.start_date <= kpi_today(x.tenant_id);
  RETURN NULL;
END $$;
