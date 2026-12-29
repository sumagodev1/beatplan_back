-- Phase 11 B3b, second check (2026-12-24). A new migration, because copies may have run 20270213200000 already.
-- 1. A change of the time zone queues every stored day except the days inside closed weeks (§2.2 v2.2), not only
--    the days after the last closed week: one range mark per stretch of open days.
-- 2. A customer that is deleted, or restored, leaves (or comes back to) every week and month it counted in (§2.4
--    "A deleted customer leaves"), also when it has no creator whose days would carry the change.

CREATE OR REPLACE FUNCTION kpi_mark_all_stored(p_tenant UUID, p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  lo DATE;
  hi DATE;
BEGIN
  SELECT min(f.date), max(f.date) INTO lo, hi FROM kpi_daily_facts f
   WHERE f.tenant_id = p_tenant AND f.edition = 'LIVE';
  IF lo IS NULL THEN
    RETURN;
  END IF;
  IF p_reason <> 'timezone' THEN
    INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
    VALUES (p_tenant, NULL, lo, hi, true, p_reason);
    RETURN;
  END IF;
  -- the open days in stretches (gaps and islands): a day inside a closed week keeps its value
  INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
  SELECT p_tenant, NULL, min(d), max(d), true, p_reason
    FROM (SELECT d::date AS d, d::date - (row_number() OVER (ORDER BY d))::int AS grp
            FROM generate_series(lo, hi, INTERVAL '1 day') d
           WHERE NOT EXISTS (SELECT 1 FROM planning_periods pp
                              WHERE pp.tenant_id = p_tenant AND pp.kind = 'WEEK' AND pp.closed_at IS NOT NULL
                                AND d::date BETWEEN pp.start_date AND pp.end_date)) x
   GROUP BY grp;
END $$;
REVOKE ALL ON FUNCTION kpi_mark_all_stored(UUID, TEXT) FROM PUBLIC;

CREATE FUNCTION kpi_mark_customer_periods() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO kpi_period_marks (tenant_id, period_id)
  SELECT DISTINCT pp.tenant_id, pp.id
    FROM old_rows o JOIN new_rows n ON n.id = o.id
    JOIN planning_periods pp ON pp.tenant_id = n.tenant_id AND pp.kind IN ('WEEK', 'MONTH')
         AND pp.end_date >= (n.created_at AT TIME ZONE COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = n.tenant_id), 'UTC'))::date
   WHERE o.deleted_at IS DISTINCT FROM n.deleted_at
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_customer_periods_upd AFTER UPDATE ON "customers"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_customer_periods();
