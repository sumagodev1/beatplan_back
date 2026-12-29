-- Phase 11 B3d (PHASE11_CONTRACT §2.6, §12.1): backfill, retention, monthly node sums.

-- ───────────────────────────── progress of the steps (one row per organization) ─────────────────────────────
-- backfill_from: every day from here to today holds facts (NULL = not begun; days before it answer BUILDING);
-- backfill_until: the oldest day the backfill fills (400 days before its start, not before the organization's first
-- day); backfill_user: the last person done of the day before backfill_from (a stop goes on after them);
-- productive_*: the one-time filling of visits.productive (visits completed before productive_before, by id).
-- retention_day: the organization day whose night retention is done; node_months_through: first day of the newest
-- month whose node sums were written (or found not writable).
ALTER TABLE "kpi_fact_state"
  ADD COLUMN "backfill_from" DATE,
  ADD COLUMN "backfill_until" DATE,
  ADD COLUMN "backfill_user" UUID,
  ADD COLUMN "backfill_done_at" TIMESTAMPTZ(3),
  ADD COLUMN "productive_before" TIMESTAMPTZ(3),
  ADD COLUMN "productive_after" UUID,
  ADD COLUMN "productive_done_at" TIMESTAMPTZ(3),
  ADD COLUMN "retention_day" DATE,
  ADD COLUMN "node_months_through" DATE;

-- ───────────────────────────── kpi_node_months ─────────────────────────────
-- GPS figures of a whole month per node (whole subtree on each day, both trees), without a person: kept after the
-- figures of the person-days go (gps.summaryRetentionMonths); only for nodes with at least 5 people with figures in
-- that month and only when no day of the month is NULL (§2.6).
CREATE TABLE "kpi_node_months" (
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "node_id" UUID NOT NULL,
    "month" DATE NOT NULL,
    "people" INTEGER NOT NULL,
    "distance_km" DECIMAL(18,3) NOT NULL,
    "expected_minutes" BIGINT NOT NULL,
    "tracked_minutes" BIGINT NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_node_months_pkey" PRIMARY KEY ("tenant_id", "tree_key", "node_id", "month"),
    CONSTRAINT "kpi_node_months_month_ck" CHECK ("month" = date_trunc('month', "month")::date),
    CONSTRAINT "kpi_node_months_people_ck" CHECK ("people" >= 5)
);
ALTER TABLE "kpi_node_months" ADD CONSTRAINT "kpi_node_months_tenant_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
ALTER TABLE "kpi_node_months" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_node_months" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_node_months"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE ON TABLE "kpi_node_months" FROM beatplan_app;
GRANT SELECT, INSERT, DELETE ON TABLE "kpi_node_months" TO beatplan_app;

-- ───────────────────────────── purge of old daily facts ─────────────────────────────
-- The API role may not delete daily facts (20270213100000). The retention step deletes the days of ITS organization
-- older than insights.factsRetentionMonths through this function: SECURITY DEFINER with a fixed search_path; it works
-- only on the organization of the caller's own setting (app.current_tenant_id), never before 13 months (the minimum
-- of the policy field), at most p_limit rows per call (short transactions). EXECUTE only for the API role.
CREATE FUNCTION kpi_purge_daily_facts(p_before DATE, p_limit INTEGER) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  t UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  n INTEGER;
BEGIN
  IF t IS NULL THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: no organization';
  END IF;
  IF p_before > (kpi_today(t) - INTERVAL '13 months')::date THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: facts are kept at least 13 months';
  END IF;
  IF p_limit < 1 OR p_limit > 50000 THEN
    RAISE EXCEPTION 'kpi_purge_daily_facts: limit out of range';
  END IF;
  DELETE FROM kpi_daily_facts f
   USING (SELECT x.date, x.user_id, x.edition FROM kpi_daily_facts x
           WHERE x.tenant_id = t AND x.date < p_before ORDER BY x.date LIMIT p_limit) o
   WHERE f.tenant_id = t AND f.date = o.date AND f.user_id = o.user_id AND f.edition = o.edition;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION kpi_purge_daily_facts(DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kpi_purge_daily_facts(DATE, INTEGER) TO beatplan_app;

-- Monthly partitions that end before p_before (the longest time any organization may keep facts: the maximum of
-- insights.factsRetentionMonths): every organization has deleted their rows already, the empty table goes.
CREATE FUNCTION drop_kpi_fact_partitions_before(p_before DATE) RETURNS INTEGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
BEGIN
  IF p_before > (CURRENT_DATE - INTERVAL '13 months')::date THEN
    RAISE EXCEPTION 'drop_kpi_fact_partitions_before: facts are kept at least 13 months';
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

-- ───────────────────────────── policy field (prisma/seed-policy.ts) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "is_future", "sort_order", "is_active", "updated_at") VALUES
  ('insights.factsRetentionMonths', 'insights', 'number', ARRAY[]::TEXT[], 13, 60, true, 'months', '25'::jsonb, '{"en":"Keep daily KPI figures for","hi":"दैनिक KPI आँकड़े इतने समय तक रखें","mr":"दैनिक KPI आकडे इतका काळ ठेवा"}'::jsonb, NULL, true, false, 960, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
