-- Phase 11 B3b review should: a change of the time zone (or of a counted workflow) under a database owner without
-- superuser or BYPASSRLS. kpi_mark_all_stored is SECURITY DEFINER, but FORCE RLS binds its owner too: called from a
-- platform change (no organization setting) it read no stored day and marked nothing — silently. It now works under
-- the organization's own setting and puts the caller's back; the body is otherwise unchanged (20270213210000).
CREATE OR REPLACE FUNCTION kpi_mark_all_stored(p_tenant UUID, p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  prev TEXT := current_setting('app.current_tenant_id', true);
  lo DATE;
  hi DATE;
BEGIN
  PERFORM set_config('app.current_tenant_id', p_tenant::text, true);
  SELECT min(f.date), max(f.date) INTO lo, hi FROM kpi_daily_facts f
   WHERE f.tenant_id = p_tenant AND f.edition = 'LIVE';
  IF lo IS NOT NULL AND p_reason <> 'timezone' THEN
    INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
    VALUES (p_tenant, NULL, lo, hi, true, p_reason);
  ELSIF lo IS NOT NULL THEN
    -- the open days in stretches (gaps and islands): a day inside a closed week keeps its value
    INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
    SELECT p_tenant, NULL, min(d), max(d), true, p_reason
      FROM (SELECT d::date AS d, d::date - (row_number() OVER (ORDER BY d))::int AS grp
              FROM generate_series(lo, hi, INTERVAL '1 day') d
             WHERE NOT EXISTS (SELECT 1 FROM planning_periods pp
                                WHERE pp.tenant_id = p_tenant AND pp.kind = 'WEEK' AND pp.closed_at IS NOT NULL
                                  AND d::date BETWEEN pp.start_date AND pp.end_date)) x
     GROUP BY grp;
  END IF;
  PERFORM set_config('app.current_tenant_id', COALESCE(prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION kpi_mark_all_stored(UUID, TEXT) FROM PUBLIC;
