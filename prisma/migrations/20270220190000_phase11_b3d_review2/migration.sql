-- Phase 11 B3d, second look of the security and code review (2026-12-30).
-- A partition that is in use is left for the next night (20270220100000); the caller now learns how many were left, so
-- a partition skipped every night shows up in the job's summary (factPartitionsBusy / locationPartitionsBusy).
-- The return type changes (dropped, busy), so the functions are dropped and created again with the same rights.

DROP FUNCTION IF EXISTS drop_kpi_fact_partitions_before(DATE);
CREATE FUNCTION drop_kpi_fact_partitions_before(p_before DATE, OUT dropped INTEGER, OUT busy INTEGER)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '1s' AS $$
DECLARE
  hi INTEGER := (SELECT b.max_months FROM kpi_facts_retention_bounds() b);
  r RECORD;
BEGIN
  dropped := 0;
  busy := 0;
  IF hi IS NULL OR p_before IS NULL OR p_before > (CURRENT_DATE + 1 - make_interval(months => hi))::date THEN
    RAISE EXCEPTION 'drop_kpi_fact_partitions_before: facts may be kept % months', hi;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ensure_kpi_fact_partitions'));
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.kpi_daily_facts'::regclass AND c.relname ~ '^kpi_daily_facts_p[0-9]{6}$'
            ORDER BY c.relname LOOP
    IF (to_date(substr(r.relname, 18), 'YYYYMM') + INTERVAL '1 month')::date <= p_before THEN
      BEGIN
        EXECUTE format('DROP TABLE public.%I', r.relname);
        dropped := dropped + 1;
      EXCEPTION WHEN lock_not_available THEN
        busy := busy + 1;
        RAISE WARNING 'drop_kpi_fact_partitions_before: % is in use, left for the next night', r.relname;
      END;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION drop_kpi_fact_partitions_before(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION drop_kpi_fact_partitions_before(DATE) TO beatplan_app;

DROP FUNCTION IF EXISTS drop_location_partitions_before(DATE);
CREATE FUNCTION drop_location_partitions_before(p_before DATE, OUT dropped INTEGER, OUT busy INTEGER)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '1s' AS $$
DECLARE
  r RECORD;
  -- longest possible retention (365 days) + one month: a later date from the caller is clamped (one day allowed, L1)
  lim DATE := LEAST(p_before, (CURRENT_DATE + 1 - 395));
BEGIN
  dropped := 0;
  busy := 0;
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.location_samples'::regclass AND c.relname ~ '^location_samples_p[0-9]{6}$'
            ORDER BY c.relname LOOP
    IF (to_date(substr(r.relname, 19), 'YYYYMM') + INTERVAL '1 month')::date <= lim THEN
      BEGIN
        EXECUTE format('DROP TABLE public.%I', r.relname);
        dropped := dropped + 1;
      EXCEPTION WHEN lock_not_available THEN
        busy := busy + 1;
        RAISE WARNING 'drop_location_partitions_before: % is in use, left for the next night', r.relname;
      END;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION drop_location_partitions_before(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION drop_location_partitions_before(DATE) TO beatplan_app;
