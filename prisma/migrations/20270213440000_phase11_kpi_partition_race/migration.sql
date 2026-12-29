-- Phase 11 B3b review should: two sessions creating the same new monthly partitions at once (two job instances, or the
-- job and a migration). Both saw no table and the second CREATE failed with "already exists" (42P07), which failed its
-- whole step. The function now takes a transaction-level advisory lock first, so the second session waits and then finds
-- the partitions; an "already exists" that still happens (a partition made by hand meanwhile) is skipped like the
-- default-partition case. Body otherwise unchanged (20270213100000).
CREATE OR REPLACE FUNCTION ensure_kpi_fact_partitions(p_from DATE, p_months INTEGER)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m DATE := date_trunc('month', p_from)::date;
  n INTEGER := 0;
  name TEXT;
BEGIN
  IF p_months < 1 OR p_months > 36 THEN
    RAISE EXCEPTION 'ensure_kpi_fact_partitions: months out of range';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ensure_kpi_fact_partitions'));
  FOR k IN 0 .. p_months - 1 LOOP
    name := 'kpi_daily_facts_p' || to_char(m, 'YYYYMM');
    IF to_regclass(name) IS NULL THEN
      BEGIN
        EXECUTE format('CREATE TABLE %I PARTITION OF kpi_daily_facts FOR VALUES FROM (%L) TO (%L)',
                       name, m, (m + INTERVAL '1 month')::date);
        EXECUTE format('REVOKE ALL ON %I FROM beatplan_app', name);
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
        EXECUTE format($q$CREATE POLICY tenant_isolation_policy ON %I
          USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
          WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$q$, name);
        n := n + 1;
      EXCEPTION WHEN check_violation OR invalid_object_definition OR duplicate_table THEN
        -- the default partition already holds rows of that month (leave them there), or the table exists already
        NULL;
      END;
    END IF;
    m := (m + INTERVAL '1 month')::date;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION ensure_kpi_fact_partitions(DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_kpi_fact_partitions(DATE, INTEGER) TO beatplan_app;
