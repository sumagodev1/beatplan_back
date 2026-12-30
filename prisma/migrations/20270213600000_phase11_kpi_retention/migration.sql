-- Phase 11 B3d (PHASE11_CONTRACT §2.6 v2.5, §2.7 v2.5, §12.1): retention of the KPI facts and the monthly node sums.

-- ───────────────────────────── progress of the step `retention` ─────────────────────────────
-- retention_day: the organization day whose night retention is done; node_months_through: first day of the newest month
-- whose node sums were written (or found not writable); gps_cut / gps_codes: the GPS cut of the last run and the KPI codes
-- of which any version uses a GPS measure (directly or in a score), read by the guard of kpi_snapshots below.
ALTER TABLE "kpi_fact_state"
  ADD COLUMN "retention_day" DATE,
  ADD COLUMN "node_months_through" DATE,
  ADD COLUMN "gps_cut" DATE,
  ADD COLUMN "gps_codes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- ───────────────────────────── kpi_node_months ─────────────────────────────
CREATE TABLE "kpi_node_months" (
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "node_id" UUID NOT NULL,
    "month" DATE NOT NULL,
    "people" INTEGER NOT NULL,
    "distance_km" DECIMAL(18,3),
    "expected_minutes" BIGINT,
    "tracked_minutes" BIGINT,
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_node_months_pkey" PRIMARY KEY ("tenant_id", "tree_key", "node_id", "month"),
    CONSTRAINT "kpi_node_months_tree_ck" CHECK ("tree_key" = 'ORG_REPORTING'),
    CONSTRAINT "kpi_node_months_month_ck" CHECK ("month" = date_trunc('month', "month")::date),
    CONSTRAINT "kpi_node_months_people_ck" CHECK ("people" >= 5),
    CONSTRAINT "kpi_node_months_value_ck"
      CHECK ("distance_km" IS NOT NULL OR "expected_minutes" IS NOT NULL OR "tracked_minutes" IS NOT NULL)
);
COMMENT ON TABLE "kpi_node_months" IS
  'GPS sums of a whole month per reporting node (whole subtree, no person), kept after the person-days lose them '
  '(PHASE11 §2.6 v2.5): only nodes that stood still all month with at least 5 people and no NULL day; a measure is NULL '
  'when its rest (person-days in no node below with a value for it) has 1 to 4 people with a sum that is not 0. Read '
  'only with ORG scope on gps.timeline.view and without filters; everybody else gets RETENTION. Written by the step '
  'retention (B3d); the reader is not part of B3d.';
ALTER TABLE "kpi_node_months" ADD CONSTRAINT "kpi_node_months_tenant_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
ALTER TABLE "kpi_node_months" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_node_months" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_node_months"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE ALL ON TABLE "kpi_node_months" FROM beatplan_app;
GRANT SELECT, INSERT, DELETE ON TABLE "kpi_node_months" TO beatplan_app;

-- ───────────────────────────── purge of old facts ─────────────────────────────
-- CLOSED rows are never changed, except DELETE by retention (§2.7): the guard lets a DELETE through only inside the two
-- purge functions below (SECURITY DEFINER: they run as the owner of the tables and set app.kpi_retention for their own
-- transaction). The API role can set the setting, but it never runs as the owner of a table.
CREATE OR REPLACE FUNCTION kpi_facts_closed_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."edition" = 'CLOSED'
     AND NOT (TG_OP = 'DELETE' AND current_setting('app.kpi_retention', true) = 'on'
              AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID)) THEN
    RAISE EXCEPTION 'closed facts are never changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

-- The least number of months any organization keeps facts: the minimum of the policy field (data, not a number here).
CREATE FUNCTION kpi_facts_retention_bounds(OUT min_months INTEGER, OUT max_months INTEGER)
  LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT f.min_value::int, f.max_value::int FROM policy_fields f WHERE f.path = 'insights.factsRetentionMonths'
$$;
REVOKE ALL ON FUNCTION kpi_facts_retention_bounds() FROM PUBLIC, beatplan_app;

-- The daily facts (LIVE and CLOSED) of the caller's own organization (app.current_tenant_id) before p_before, at most
-- p_limit rows per call (short transactions). Never newer than the field's minimum. The API role may not DELETE daily
-- facts itself (20270213100000). EXECUTE only for the API role.
CREATE FUNCTION kpi_purge_daily_facts(p_before DATE, p_limit INTEGER) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  lo INTEGER := (SELECT b.min_months FROM kpi_facts_retention_bounds() b);
  n INTEGER;
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: no organization';
  END IF;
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
REVOKE ALL ON FUNCTION kpi_purge_daily_facts(DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kpi_purge_daily_facts(DATE, INTEGER) TO beatplan_app;

-- The period facts (LIVE and CLOSED) and period marks of one period of the caller's organization that ended before the
-- field's minimum. EXECUTE only for the API role.
CREATE FUNCTION kpi_purge_period_facts(p_period UUID) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  lo INTEGER := (SELECT b.min_months FROM kpi_facts_retention_bounds() b);
  n INTEGER;
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'kpi_purge_period_facts: no organization';
  END IF;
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
REVOKE ALL ON FUNCTION kpi_purge_period_facts(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kpi_purge_period_facts(UUID) TO beatplan_app;

-- Monthly partitions that end before p_before, which must be at least the field's maximum ago (the longest time any
-- organization may keep facts): every organization has deleted their rows already, the empty table goes.
CREATE FUNCTION drop_kpi_fact_partitions_before(p_before DATE) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  hi INTEGER := (SELECT b.max_months FROM kpi_facts_retention_bounds() b);
  r RECORD;
  n INTEGER := 0;
BEGIN
  IF hi IS NULL OR p_before IS NULL OR p_before > (CURRENT_DATE - make_interval(months => hi))::date THEN
    RAISE EXCEPTION 'drop_kpi_fact_partitions_before: facts may be kept % months', hi;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ensure_kpi_fact_partitions'));
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'kpi_daily_facts'::regclass AND c.relname ~ '^kpi_daily_facts_p[0-9]{6}$' LOOP
    IF (to_date(substr(r.relname, 18), 'YYYYMM') + INTERVAL '1 month')::date <= p_before THEN
      EXECUTE format('DROP TABLE %I', r.relname);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION drop_kpi_fact_partitions_before(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION drop_kpi_fact_partitions_before(DATE) TO beatplan_app;

-- ───────────────────────────── kpi_snapshots after the GPS retention (§2.7 v2.5) ─────────────────────────────
-- The step retention empties actual_value, gap and achievement_pct of the GPS KPI codes of periods that ended before the
-- GPS cut (people and nodes, frozen or not). No writer puts them back: this guard empties them again on every INSERT
-- and UPDATE (the snapshot job, the week closure, anything else).
CREATE FUNCTION kpi_snapshots_gps_retained() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.actual_value IS NOT NULL OR NEW.gap IS NOT NULL OR NEW.achievement_pct IS NOT NULL)
     AND EXISTS (SELECT 1 FROM kpi_fact_state s JOIN planning_periods p ON p.id = NEW.period_id
                  WHERE s.tenant_id = NEW.tenant_id AND s.gps_cut IS NOT NULL AND p.end_date < s.gps_cut
                    AND NEW.kpi_code = ANY(s.gps_codes)) THEN
    NEW.actual_value := NULL;
    NEW.gap := NULL;
    NEW.achievement_pct := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER kpi_snapshots_gps_retained BEFORE INSERT OR UPDATE ON "kpi_snapshots"
  FOR EACH ROW EXECUTE FUNCTION kpi_snapshots_gps_retained();

-- ───────────────────────────── policy field (prisma/seed-policy.ts) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "is_future", "sort_order", "is_active", "updated_at") VALUES
  ('insights.factsRetentionMonths', 'insights', 'number', ARRAY[]::TEXT[], 13, 60, true, 'months', '25'::jsonb, '{"en":"Keep daily KPI figures for","hi":"दैनिक KPI आँकड़े इतने समय तक रखें","mr":"दैनिक KPI आकडे इतका काळ ठेवा"}'::jsonb, NULL, true, false, 960, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
