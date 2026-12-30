-- Phase 11 B3d: the partition race of 20270213440000, also for the raw positions (Phase 9). Two sessions creating the
-- same new month at once (two job instances) both saw no table; the second CREATE failed with 42P07 and failed its
-- step. The function now takes a transaction-level advisory lock first and also skips duplicate_table. Body otherwise
-- unchanged (20270118100000).
CREATE OR REPLACE FUNCTION ensure_location_partitions(p_from DATE, p_months INTEGER)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m DATE := date_trunc('month', p_from)::date;
  n INTEGER := 0;
  name TEXT;
BEGIN
  IF p_months < 1 OR p_months > 24 THEN
    RAISE EXCEPTION 'ensure_location_partitions: months out of range';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ensure_location_partitions'));
  FOR k IN 0 .. p_months - 1 LOOP
    name := 'location_samples_p' || to_char(m, 'YYYYMM');
    IF to_regclass(name) IS NULL THEN
      BEGIN
        EXECUTE format('CREATE TABLE %I PARTITION OF location_samples FOR VALUES FROM (%L) TO (%L)',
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
REVOKE ALL ON FUNCTION ensure_location_partitions(DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_location_partitions(DATE, INTEGER) TO beatplan_app;
