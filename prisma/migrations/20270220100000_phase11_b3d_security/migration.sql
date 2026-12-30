-- Phase 11 B3d security and code review (P11-B81 … P11-B85).

-- ───────────── S1: a fixed search_path on every function of the schema ─────────────
-- A function without one resolves names through the caller's search_path, and a temporary table comes first there: the
-- API role could shadow pg_class (and so pass the owner checks of kpi_facts_closed_guard and location_summary_final) or
-- any table a trigger reads. Every function of `public` gets pg_catalog, public, pg_temp (temporary objects last).
-- CREATE OR REPLACE resets it: a catalogue test fails for any function without a fixed search_path.
DO $$
DECLARE f RECORD;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
             LEFT JOIN pg_catalog.pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
            WHERE n.nspname = 'public' AND d.objid IS NULL AND p.prokind = 'f'
              AND (p.proconfig IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%')) LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', f.sig);
  END LOOP;
END $$;
COMMENT ON FUNCTION kpi_facts_closed_guard() IS
  'CLOSED facts are never changed; only a DELETE as the owner of the table with app.kpi_retention on passes (the purge '
  'functions). A SECURITY DEFINER function runs as that owner: no definer function other than kpi_purge_daily_facts and '
  'kpi_purge_period_facts may touch kpi_daily_facts or kpi_period_facts (catalogue test).';
COMMENT ON FUNCTION location_summary_final() IS
  'A summary whose raw positions are deleted is final; only the owner of the table with app.summary_correction on may '
  'correct it. A SECURITY DEFINER function runs as that owner: no definer function may touch location_daily_summaries '
  '(catalogue test).';

-- ───────────── L3: the organization's own period of the facts ─────────────
-- The months the organization keeps its facts: its own value of insights.factsRetentionMonths when it is a whole number
-- in the field's range, else the field's default, never below the field's minimum; NULL when the field is not active.
CREATE FUNCTION kpi_facts_kept_months(p_tenant UUID) RETURNS INTEGER
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT GREATEST(f.min_value::int, COALESCE(
           CASE WHEN jsonb_typeof(o.v) = 'number' AND (o.v)::numeric = trunc((o.v)::numeric)
                     AND (o.v)::numeric BETWEEN f.min_value::numeric AND f.max_value::numeric THEN (o.v)::int END,
           CASE WHEN jsonb_typeof(f.default_value) = 'number' THEN (f.default_value)::int END,
           f.min_value::int))
    FROM policy_fields f
    LEFT JOIN LATERAL (SELECT t.policy_settings #> '{insights,factsRetentionMonths}' AS v FROM tenants t
                        WHERE t.id = p_tenant) o ON true
   WHERE f.path = 'insights.factsRetentionMonths' AND f.is_active AND f.min_value IS NOT NULL
$$;
REVOKE ALL ON FUNCTION kpi_facts_kept_months(UUID) FROM PUBLIC, beatplan_app;

-- The purge functions check the organization's own period (L3), on the organization's day (kpi_today).
CREATE OR REPLACE FUNCTION kpi_purge_daily_facts(p_before DATE, p_limit INTEGER) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  lo INTEGER;
  n INTEGER;
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: no organization';
  END IF;
  lo := kpi_facts_kept_months(t);
  IF lo IS NULL OR p_before IS NULL OR p_before > (kpi_today(t) - make_interval(months => lo))::date THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: facts are kept at least % months', lo;
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 50000 THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: limit out of range';
  END IF;
  PERFORM set_config('app.kpi_retention', 'on', true);
  DELETE FROM kpi_daily_facts f
   USING (SELECT x.date, x.user_id, x.edition FROM kpi_daily_facts x
           WHERE x.tenant_id = t AND x.date < p_before ORDER BY x.date LIMIT p_limit) o
   WHERE f.tenant_id = t AND f.date = o.date AND f.user_id = o.user_id AND f.edition = o.edition;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.kpi_retention', '', true);
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION kpi_purge_period_facts(p_period UUID) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  t UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  lo INTEGER;
  n INTEGER;
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'kpi_purge_period_facts: no organization';
  END IF;
  lo := kpi_facts_kept_months(t);
  IF lo IS NULL OR NOT EXISTS (SELECT 1 FROM planning_periods p WHERE p.id = p_period AND p.tenant_id = t
                                  AND p.end_date < (kpi_today(t) - make_interval(months => lo))::date) THEN
    RAISE EXCEPTION 'kpi_purge_period_facts: facts are kept at least % months', lo;
  END IF;
  PERFORM set_config('app.kpi_retention', 'on', true);
  DELETE FROM kpi_period_marks m WHERE m.tenant_id = t AND m.period_id = p_period;
  DELETE FROM kpi_period_facts f WHERE f.tenant_id = t AND f.period_id = p_period;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.kpi_retention', '', true);
  RETURN n;
END $$;

-- ───────────── S3 + L1: dropping partitions ─────────────
-- A DROP waits for every reader of the table, and every new reader of every organization waits behind it: each
-- partition is tried with a short lock_timeout and, when a long read holds it, left for the next night. The newest
-- organization day is at most one day after the database day (UTC database, organizations east of it): one day allowed.
CREATE OR REPLACE FUNCTION drop_kpi_fact_partitions_before(p_before DATE) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp SET lock_timeout = '1s' AS $$
DECLARE
  hi INTEGER := (SELECT b.max_months FROM kpi_facts_retention_bounds() b);
  r RECORD;
  n INTEGER := 0;
BEGIN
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
        n := n + 1;
      EXCEPTION WHEN lock_not_available THEN
        RAISE WARNING 'drop_kpi_fact_partitions_before: % is in use, left for the next night', r.relname;
      END;
    END IF;
  END LOOP;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION drop_location_partitions_before(p_before DATE)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
  SET lock_timeout = '1s' AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
  -- longest possible retention (365 days) + one month: a later date from the caller is clamped (one day allowed, L1)
  lim DATE := LEAST(p_before, (CURRENT_DATE + 1 - 395));
BEGIN
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'public.location_samples'::regclass AND c.relname ~ '^location_samples_p[0-9]{6}$'
            ORDER BY c.relname LOOP
    IF (to_date(substr(r.relname, 19), 'YYYYMM') + INTERVAL '1 month')::date <= lim THEN
      BEGIN
        EXECUTE format('DROP TABLE public.%I', r.relname);
        n := n + 1;
      EXCEPTION WHEN lock_not_available THEN
        RAISE WARNING 'drop_location_partitions_before: % is in use, left for the next night', r.relname;
      END;
    END IF;
  END LOOP;
  RETURN n;
END $$;

-- ───────────── code review M1: person-days set aside ─────────────
-- One row per person-day the job set aside (its facts could not be written): how often it failed and the first
-- organization day it is given back again (1, 2, 4 … 32 days after the last try). Deleted when its facts are written.
CREATE TABLE "kpi_set_aside_days" (
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 1,
    "retry_on" DATE NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_set_aside_days_pkey" PRIMARY KEY ("tenant_id", "user_id", "date"),
    CONSTRAINT "kpi_set_aside_days_tries_ck" CHECK ("tries" >= 1)
);
ALTER TABLE "kpi_set_aside_days" ADD CONSTRAINT "kpi_set_aside_days_tenant_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
-- the set-aside marks of before this migration: tried once, given back by the next rollover
INSERT INTO "kpi_set_aside_days" (tenant_id, user_id, date, tries, retry_on)
SELECT DISTINCT tenant_id, user_id, date, 1, CURRENT_DATE FROM kpi_dirty_marks WHERE reason LIKE 'failed:%'
ON CONFLICT DO NOTHING;
ALTER TABLE "kpi_set_aside_days" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_set_aside_days" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_set_aside_days"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE ALL ON TABLE "kpi_set_aside_days" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "kpi_set_aside_days" TO beatplan_app;

-- ───────────── S2 (security): how long retention waits for the backfill ─────────────
-- the organization day from which the retention step waits for node sums that cannot be made yet (backfill not done, a
-- person-day set aside); after RETENTION.waitDays the deletion period wins and the month goes without node sums
ALTER TABLE "kpi_fact_state" ADD COLUMN "retention_waiting_since" DATE;

-- ───────────── code review S2: the tasks of a visit ─────────────
CREATE INDEX IF NOT EXISTS "tasks_tenant_id_visit_id_idx" ON "tasks"("tenant_id", "visit_id") WHERE "visit_id" IS NOT NULL;
