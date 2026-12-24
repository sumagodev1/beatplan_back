-- Phase 11 B3b review (2026-12-24): marks that reached too little.
-- 1. kpi_range_marks: many people × many days to calculate again (a new own measure of a KPI definition, a change of
--    the organization's time zone, a published workflow version that changes what counts, a rollover that missed
--    days). The job expands them in short chunks, newest day first, into kpi_dirty_marks.
-- 2. kpi_period_marks: periods whose coverage must be calculated again (a late change in an older week or month).
-- 3. Placements mark up to the person's last stored fact day (planned days ahead were calculated already).
-- 4. Work moved more than once: every item of the same origin is marked.

-- ───────────────────────────── range marks ─────────────────────────────
CREATE TABLE "kpi_range_marks" (
    "id" BIGINT GENERATED ALWAYS AS IDENTITY,
    "tenant_id" UUID NOT NULL,
    -- NULL = everybody: with only_stored the people who have a LIVE fact row on the day, else all people
    "user_id" UUID,
    "from_day" DATE NOT NULL,
    "to_day" DATE NOT NULL,
    "only_stored" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_range_marks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "kpi_range_marks_tenant_id_idx" ON "kpi_range_marks"("tenant_id", "id");
ALTER TABLE "kpi_range_marks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_range_marks" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_range_marks"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "kpi_range_marks" TO beatplan_app;

-- ───────────────────────────── period marks ─────────────────────────────
CREATE TABLE "kpi_period_marks" (
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "marked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_period_marks_pkey" PRIMARY KEY ("tenant_id", "period_id")
);
ALTER TABLE "kpi_period_marks" ADD CONSTRAINT "kpi_period_marks_period_fk"
  FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "kpi_period_marks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_period_marks" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_period_marks"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE ON TABLE "kpi_period_marks" FROM beatplan_app;
GRANT SELECT, INSERT, DELETE ON TABLE "kpi_period_marks" TO beatplan_app;

-- the own measures the stored facts hold (a new one makes the job queue every stored day)
ALTER TABLE "kpi_fact_state" ADD COLUMN "dyn_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- ───────────────────────────── helpers ─────────────────────────────
-- the last day with a LIVE fact of a person (planned days ahead are calculated too)
CREATE FUNCTION kpi_last_fact_day(p_tenant UUID, p_user UUID) RETURNS DATE LANGUAGE sql STABLE AS $$
  SELECT max(f.date) FROM kpi_daily_facts f
   WHERE f.tenant_id = p_tenant AND f.user_id = p_user AND f.edition = 'LIVE'
$$;
GRANT EXECUTE ON FUNCTION kpi_last_fact_day(UUID, UUID) TO beatplan_app;

-- every stored day of an organization again (time zone, workflow): SECURITY DEFINER, because a platform change of an
-- organization runs without the organization's session setting
CREATE FUNCTION kpi_mark_all_stored(p_tenant UUID, p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  lo DATE;
  hi DATE;
BEGIN
  SELECT min(f.date), max(f.date) INTO lo, hi FROM kpi_daily_facts f
   WHERE f.tenant_id = p_tenant AND f.edition = 'LIVE';
  -- a change of the time zone leaves the days of closed weeks as they are (§2.2 v2.2)
  IF p_reason = 'timezone' THEN
    SELECT GREATEST(lo, max(pp.end_date) + 1) INTO lo FROM planning_periods pp
     WHERE pp.tenant_id = p_tenant AND pp.kind = 'WEEK' AND pp.closed_at IS NOT NULL;
  END IF;
  IF lo IS NOT NULL AND lo <= hi THEN
    INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
    VALUES (p_tenant, NULL, lo, hi, true, p_reason);
  END IF;
END $$;
REVOKE ALL ON FUNCTION kpi_mark_all_stored(UUID, TEXT) FROM PUBLIC;

-- the organization's time zone changes: every open day is calculated again in the new zone (coordinator's decision;
-- closed weeks keep theirs, B4b)
CREATE FUNCTION kpi_mark_tenants() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT n.id FROM old_rows o JOIN new_rows n ON n.id = o.id
            WHERE o.timezone IS DISTINCT FROM n.timezone LOOP
    PERFORM kpi_mark_all_stored(r.id, 'timezone');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_tenants_upd AFTER UPDATE ON "tenants" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_tenants();

-- a published workflow version of a counted record changes which states count (categories); two functions, because
-- an INSERT trigger has no old_rows
CREATE FUNCTION kpi_mark_workflow_definitions_ins() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT n.tenant_id FROM new_rows n
            WHERE n.is_published AND n.key IN ('visit', 'plan', 'task', 'expense_claim', 'customer_verification') LOOP
    PERFORM kpi_mark_all_stored(r.tenant_id, 'workflow');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_workflow_definitions_upd() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o JOIN new_rows n ON n.id = o.id
            WHERE n.is_published AND n.key IN ('visit', 'plan', 'task', 'expense_claim', 'customer_verification')
              AND (o.definition::text, o.is_published) IS DISTINCT FROM (n.definition::text, n.is_published) LOOP
    PERFORM kpi_mark_all_stored(r.tenant_id, 'workflow');
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_mark_workflow_definitions_ins AFTER INSERT ON "workflow_definitions"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_workflow_definitions_ins();
CREATE TRIGGER kpi_mark_workflow_definitions_upd AFTER UPDATE ON "workflow_definitions"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
  EXECUTE FUNCTION kpi_mark_workflow_definitions_upd();

-- ───────────────────────────── placements: up to the last stored day ─────────────────────────────
CREATE OR REPLACE FUNCTION kpi_mark_node_user_assignments() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'node_user_assignments'
      FROM new_rows r
     CROSS JOIN LATERAL (SELECT GREATEST(kpi_today(r.tenant_id), COALESCE(kpi_last_fact_day(r.tenant_id, r.user_id),
                                kpi_today(r.tenant_id))) AS last) l
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, l.last), l.last), INTERVAL '1 day') d;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'node_user_assignments'
      FROM old_rows r
     CROSS JOIN LATERAL (SELECT GREATEST(kpi_today(r.tenant_id), COALESCE(kpi_last_fact_day(r.tenant_id, r.user_id),
                                kpi_today(r.tenant_id))) AS last) l
     CROSS JOIN LATERAL generate_series(GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
                                        LEAST(COALESCE(r.effective_to, l.last), l.last), INTERVAL '1 day') d;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.user_id, d::date, 'node_user_assignments'
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) AS x(tenant_id, user_id)
     CROSS JOIN LATERAL (SELECT GREATEST(kpi_today(x.tenant_id), COALESCE(kpi_last_fact_day(x.tenant_id, x.user_id),
                                kpi_today(x.tenant_id))) AS last) l
     CROSS JOIN LATERAL generate_series(
             GREATEST(LEAST(o.effective_from, n.effective_from), kpi_today(n.tenant_id) - 400),
             LEAST(GREATEST(COALESCE(o.effective_to, l.last), COALESCE(n.effective_to, l.last)), l.last),
             INTERVAL '1 day') d
     WHERE (o.user_id, o.tree_key, o.node_id, o.is_primary, o.effective_from, o.effective_to)
           IS DISTINCT FROM (n.user_id, n.tree_key, n.node_id, n.is_primary, n.effective_from, n.effective_to)
       AND ((o.user_id, o.tree_key, o.node_id, o.is_primary) IS DISTINCT FROM (n.user_id, n.tree_key, n.node_id, n.is_primary)
            OR ((d::date BETWEEN o.effective_from AND COALESCE(o.effective_to, 'infinity'::date))
                <> (d::date BETWEEN n.effective_from AND COALESCE(n.effective_to, 'infinity'::date))));
  END IF;
  RETURN NULL;
END $$;

-- ───────────────────────────── work moved more than once: the whole chain ─────────────────────────────
-- the persons and days of every item of the same origin as the changed items (and of the origin itself)
CREATE FUNCTION kpi_mark_item_chains(p_ids UUID[], p_reason TEXT) RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
  SELECT DISTINCT f.tenant_id, f.user_id, f.date, p_reason
    FROM (SELECT DISTINCT COALESCE(i.origin_item_id, i.id) AS root FROM plan_items i WHERE i.id = ANY(p_ids)
          UNION SELECT unnest(p_ids)) r
    JOIN plan_items f ON f.id = r.root OR f.origin_item_id = r.root
   WHERE f.user_id IS NOT NULL AND f.date IS NOT NULL
$$;
GRANT EXECUTE ON FUNCTION kpi_mark_item_chains(UUID[], TEXT) TO beatplan_app;

CREATE OR REPLACE FUNCTION kpi_mark_plan_items() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ids UUID[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    WITH ch AS (
      SELECT x.* FROM old_rows o JOIN new_rows n ON n.id = o.id
       CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id, o.date, o.visit_id, o.origin_item_id),
                                  (n.tenant_id, n.user_id, n.date, n.visit_id, n.origin_item_id))
             AS x(tenant_id, user_id, date, visit_id, origin_item_id)
       WHERE (o.state, o.date, o.user_id, o.deleted_at, o.item_type, o.plan_id, o.visit_id, o.origin_item_id,
              o.source_item_id)
             IS DISTINCT FROM
             (n.state, n.date, n.user_id, n.deleted_at, n.item_type, n.plan_id, n.visit_id, n.origin_item_id,
              n.source_item_id))
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM ch r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM ch r JOIN visits v ON v.id = r.visit_id;
    SELECT array_agg(DISTINCT x) INTO ids FROM (
      SELECT n.id FROM old_rows o JOIN new_rows n ON n.id = o.id
       WHERE (o.state, o.date, o.user_id, o.deleted_at, o.item_type, o.plan_id, o.visit_id, o.origin_item_id,
              o.source_item_id)
             IS DISTINCT FROM
             (n.state, n.date, n.user_id, n.deleted_at, n.item_type, n.plan_id, n.visit_id, n.origin_item_id,
              n.source_item_id)
      UNION ALL SELECT o.origin_item_id FROM old_rows o WHERE o.origin_item_id IS NOT NULL) s(x);
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM new_rows r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM new_rows r JOIN visits v ON v.id = r.visit_id;
    SELECT array_agg(DISTINCT r.id) INTO ids FROM new_rows r;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM old_rows r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM old_rows r JOIN visits v ON v.id = r.visit_id;
    -- the deleted rows are gone: their origins (the rest of each chain)
    SELECT array_agg(DISTINCT r.origin_item_id) INTO ids FROM old_rows r WHERE r.origin_item_id IS NOT NULL;
  END IF;
  IF ids IS NOT NULL THEN
    PERFORM kpi_mark_item_chains(ids, 'plan_items');
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION kpi_mark_plans() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ids UUID[];
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NULL; -- a new plan has no items yet; deleted items mark themselves
  END IF;
  SELECT array_agg(i.id) INTO ids
    FROM old_rows o JOIN new_rows n ON n.id = o.id
    JOIN plan_items i ON i.plan_id = n.id
   WHERE (o.status, o.workflow_version, o.deleted_at, o.live, o.kind, o.origin, o.owner_user_id, o.period_id)
         IS DISTINCT FROM
         (n.status, n.workflow_version, n.deleted_at, n.live, n.kind, n.origin, n.owner_user_id, n.period_id);
  IF ids IS NOT NULL THEN
    PERFORM kpi_mark_item_chains(ids, 'plans');
  END IF;
  RETURN NULL;
END $$;

-- ───────────────────────────── coverage inputs kept at the end of a period (§2.4 v2.2) ─────────────────────────────
-- the first period run after the end of a period keeps, for every customer that counts, whether it was active and
-- its interval; later runs read these, never the customer or the master of today
CREATE TABLE "kpi_period_inputs" (
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "active" BOOLEAN NOT NULL,
    "every_days" INTEGER,
    CONSTRAINT "kpi_period_inputs_pkey" PRIMARY KEY ("tenant_id", "period_id", "customer_id")
);
ALTER TABLE "kpi_period_inputs" ADD CONSTRAINT "kpi_period_inputs_period_fk"
  FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "kpi_period_inputs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_period_inputs" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_period_inputs"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE, DELETE ON TABLE "kpi_period_inputs" FROM beatplan_app;
GRANT SELECT, INSERT ON TABLE "kpi_period_inputs" TO beatplan_app;

-- a period whose inputs are complete (written in chunks; the period uses them only once this row exists)
CREATE TABLE "kpi_period_kept" (
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "kept_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_period_kept_pkey" PRIMARY KEY ("tenant_id", "period_id")
);
ALTER TABLE "kpi_period_kept" ADD CONSTRAINT "kpi_period_kept_period_fk"
  FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "kpi_period_kept" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_period_kept" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_period_kept"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE, DELETE ON TABLE "kpi_period_kept" FROM beatplan_app;
GRANT SELECT, INSERT ON TABLE "kpi_period_kept" TO beatplan_app;
