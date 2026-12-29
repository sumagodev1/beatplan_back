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
