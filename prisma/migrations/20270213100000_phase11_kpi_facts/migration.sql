-- Phase 11 B3b — daily facts of the KPI engine (PHASE11_CONTRACT §2.4, §2.6, §8.1).
-- kpi_dirty_marks: (person, day) to calculate again, written by statement-level triggers in the transaction of every
-- counted change (no writer can forget them). kpi_daily_facts: one row per person and organization day (LIVE; the
-- CLOSED copy of a closed week comes with B4b), monthly partitions. kpi_period_facts: coverage per week / month,
-- assigned person and customer territory. kpi_fact_state: progress of the job steps per organization.
-- The facts are written only by the job `insights.facts`, the on-demand refresh and (B4b) the week closure.

-- ───────────────────────────── helpers ─────────────────────────────
-- the organization's day of a timestamp / today (triggers only: figure queries get today as a parameter, §2.10a)
CREATE FUNCTION kpi_today(p_tenant UUID) RETURNS DATE LANGUAGE sql STABLE AS $$
  SELECT (now() AT TIME ZONE COALESCE((SELECT t."timezone" FROM "tenants" t WHERE t."id" = p_tenant), 'UTC'))::date
$$;
GRANT EXECUTE ON FUNCTION kpi_today(UUID) TO beatplan_app;

-- ───────────────────────────── marks ─────────────────────────────
CREATE TABLE "kpi_dirty_marks" (
    "id" BIGINT GENERATED ALWAYS AS IDENTITY,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "marked_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_dirty_marks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "kpi_dirty_marks_tenant_id_idx" ON "kpi_dirty_marks"("tenant_id", "id");
CREATE INDEX "kpi_dirty_marks_tenant_user_date_idx" ON "kpi_dirty_marks"("tenant_id", "user_id", "date");
ALTER TABLE "kpi_dirty_marks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_dirty_marks" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_dirty_marks"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
-- append-only for the API role, except DELETE by the job (it deletes the marks it read, then reads the sources)
REVOKE UPDATE ON TABLE "kpi_dirty_marks" FROM beatplan_app;
GRANT SELECT, INSERT, DELETE ON TABLE "kpi_dirty_marks" TO beatplan_app;

-- ───────────────────────────── daily facts ─────────────────────────────
-- NULL in a measure column = not known (not calculated yet by its module, or deleted by retention); 0 = nothing.
CREATE TABLE "kpi_daily_facts" (
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "edition" TEXT NOT NULL DEFAULT 'LIVE',
    "org_node_id" UUID,
    "territory_node_id" UUID,
    -- attendance (B3c)
    "working_day" NUMERIC(14,3),
    "attended_days" NUMERIC(14,3),
    "half_days" NUMERIC(14,3),
    "absent_days" NUMERIC(14,3),
    "leave_days" NUMERIC(14,3),
    "late_days" NUMERIC(14,3),
    "early_exit_days" NUMERIC(14,3),
    "late_minutes" INTEGER,
    "worked_minutes" INTEGER,
    "worked_off_days" NUMERIC(14,3),
    -- plans and visits (B3b)
    "planned_visits" INTEGER,
    "planned_to_date" INTEGER,
    "completed_visits" INTEGER,
    "completed_planned_visits" INTEGER,
    "unplanned_visits" INTEGER,
    "productive_visits" INTEGER,
    "missed_visits" INTEGER,
    "pending_visits" INTEGER,
    "carry_forward_count" INTEGER,
    "rescheduled_visits" INTEGER,
    "reassigned_visits" INTEGER,
    "planned_activities" INTEGER,
    "activities_done" INTEGER,
    "new_customers" INTEGER,
    -- tasks, approvals, tracking, claims (B3c)
    "tasks_due" INTEGER,
    "tasks_closed" INTEGER,
    "tasks_on_time" INTEGER,
    "approvals_decided" INTEGER,
    "approval_minutes" INTEGER,
    "distance_km" NUMERIC(14,3),
    "expected_minutes" INTEGER,
    "tracked_minutes" INTEGER,
    "expense_approved" NUMERIC(18,2),
    "tracking_rule" JSONB,
    -- `field:<key>` / `outcome:<code>` of the active definitions (B3b)
    "dyn" JSONB NOT NULL DEFAULT '{}',
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_daily_facts_pkey" PRIMARY KEY ("date", "tenant_id", "user_id", "edition"),
    CONSTRAINT "kpi_daily_facts_edition_check" CHECK ("edition" IN ('LIVE', 'CLOSED'))
) PARTITION BY RANGE ("date");
CREATE INDEX "kpi_daily_facts_tenant_org_node_date_idx" ON "kpi_daily_facts"("tenant_id", "org_node_id", "date");
CREATE INDEX "kpi_daily_facts_tenant_territory_node_date_idx" ON "kpi_daily_facts"("tenant_id", "territory_node_id", "date");
CREATE INDEX "kpi_daily_facts_tenant_user_date_idx" ON "kpi_daily_facts"("tenant_id", "user_id", "date");
ALTER TABLE "kpi_daily_facts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_daily_facts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_daily_facts"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE DELETE ON TABLE "kpi_daily_facts" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE ON TABLE "kpi_daily_facts" TO beatplan_app;

-- the default partition (days outside the monthly partitions): same policy, no grant (reached through the parent only)
CREATE TABLE "kpi_daily_facts_default" PARTITION OF "kpi_daily_facts" DEFAULT;
REVOKE ALL ON TABLE "kpi_daily_facts_default" FROM beatplan_app;
ALTER TABLE "kpi_daily_facts_default" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_daily_facts_default" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_daily_facts_default"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- monthly partitions (as ensure_location_partitions): RLS on each, no grant for the API role
CREATE FUNCTION ensure_kpi_fact_partitions(p_from DATE, p_months INTEGER)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m DATE := date_trunc('month', p_from)::date;
  n INTEGER := 0;
  name TEXT;
BEGIN
  IF p_months < 1 OR p_months > 36 THEN
    RAISE EXCEPTION 'ensure_kpi_fact_partitions: months out of range';
  END IF;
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
      EXCEPTION WHEN check_violation OR invalid_object_definition THEN
        -- the default partition already holds rows of that month: leave them there
        NULL;
      END;
    END IF;
    m := (m + INTERVAL '1 month')::date;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION ensure_kpi_fact_partitions(DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_kpi_fact_partitions(DATE, INTEGER) TO beatplan_app;
-- 13 months back (the backfill reaches 400 days) to 3 months ahead; the job keeps creating ahead
SELECT ensure_kpi_fact_partitions((CURRENT_DATE - INTERVAL '14 months')::date, 18);

-- CLOSED rows (B4b) are never changed: refuse UPDATE and DELETE (retention drops whole partitions)
CREATE FUNCTION kpi_facts_closed_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."edition" = 'CLOSED' THEN
    RAISE EXCEPTION 'closed facts are never changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER kpi_daily_facts_closed_guard BEFORE UPDATE OR DELETE ON "kpi_daily_facts"
  FOR EACH ROW EXECUTE FUNCTION kpi_facts_closed_guard();

-- ───────────────────────────── period facts (coverage) ─────────────────────────────
CREATE TABLE "kpi_period_facts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "user_id" UUID,
    "customer_territory_node_id" UUID,
    "edition" TEXT NOT NULL DEFAULT 'LIVE',
    "org_node_id" UUID,
    "coverage_due" INTEGER NOT NULL DEFAULT 0,
    "coverage_visited" INTEGER NOT NULL DEFAULT 0,
    "coverage_planned" INTEGER NOT NULL DEFAULT 0,
    "visited_not_due" INTEGER NOT NULL DEFAULT 0,
    "no_frequency" INTEGER NOT NULL DEFAULT 0,
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_period_facts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kpi_period_facts_edition_check" CHECK ("edition" IN ('LIVE', 'CLOSED'))
);
CREATE UNIQUE INDEX "kpi_period_facts_key" ON "kpi_period_facts"("tenant_id", "period_id", "edition",
  COALESCE("user_id", '00000000-0000-0000-0000-000000000000'::uuid),
  COALESCE("customer_territory_node_id", '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX "kpi_period_facts_tenant_period_org_node_idx" ON "kpi_period_facts"("tenant_id", "period_id", "org_node_id");
CREATE INDEX "kpi_period_facts_tenant_period_territory_idx" ON "kpi_period_facts"("tenant_id", "period_id", "customer_territory_node_id");
ALTER TABLE "kpi_period_facts" ADD CONSTRAINT "kpi_period_facts_period_fk"
  FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "kpi_period_facts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_period_facts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_period_facts"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE ON TABLE "kpi_period_facts" FROM beatplan_app;
GRANT SELECT, INSERT, DELETE ON TABLE "kpi_period_facts" TO beatplan_app;
CREATE TRIGGER kpi_period_facts_closed_guard BEFORE UPDATE OR DELETE ON "kpi_period_facts"
  FOR EACH ROW EXECUTE FUNCTION kpi_facts_closed_guard();

-- ───────────────────────────── job state ─────────────────────────────
CREATE TABLE "kpi_fact_state" (
    "tenant_id" UUID NOT NULL,
    -- last organization day whose 00:10 rollover ran (yesterday and today marked for everybody)
    "rollover_day" DATE,
    -- last run of the period step (every 30 minutes)
    "period_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "kpi_fact_state_pkey" PRIMARY KEY ("tenant_id")
);
ALTER TABLE "kpi_fact_state" ADD CONSTRAINT "kpi_fact_state_tenant_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
ALTER TABLE "kpi_fact_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "kpi_fact_state" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "kpi_fact_state"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE DELETE ON TABLE "kpi_fact_state" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE ON TABLE "kpi_fact_state" TO beatplan_app;

-- ───────────────────────────── indexes the fact queries and triggers read ─────────────────────────────
CREATE INDEX IF NOT EXISTS "exception_events_tenant_id_plan_item_id_idx" ON "exception_events"("tenant_id", "plan_item_id");
CREATE INDEX IF NOT EXISTS "carry_forward_records_tenant_id_from_item_id_idx" ON "carry_forward_records"("tenant_id", "from_item_id");
CREATE INDEX IF NOT EXISTS "customers_tenant_id_created_by_idx" ON "customers"("tenant_id", "created_by");
CREATE INDEX IF NOT EXISTS "visits_tenant_id_customer_id_planned_date_idx" ON "visits"("tenant_id", "customer_id", "planned_date");
CREATE INDEX IF NOT EXISTS "plan_items_tenant_id_customer_id_date_idx" ON "plan_items"("tenant_id", "customer_id", "date");

-- ───────────────────────────── mark triggers (§2.6) ─────────────────────────────
-- Three statement-level triggers per table (INSERT, UPDATE, DELETE: PostgreSQL allows transition tables only on a
-- trigger with one event and no column list). UPDATE marks only when a counted column changed; old and new person
-- and day are both marked. The functions run as the caller, so RLS applies to the marks they write.

-- visits: the owner on the planned day
CREATE FUNCTION kpi_mark_visits() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, n.planned_date, 'visits' FROM new_rows n;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT o.tenant_id, o.user_id, o.planned_date, 'visits' FROM old_rows o;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.user_id, x.d, 'visits'
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id, o.planned_date), (n.tenant_id, n.user_id, n.planned_date))
           AS x(tenant_id, user_id, d)
     WHERE (o.status, o.workflow_version, o.planned_date, o.user_id, o.productive, o.outcome, o.flags, o.deleted_at)
           IS DISTINCT FROM
           (n.status, n.workflow_version, n.planned_date, n.user_id, n.productive, n.outcome, n.flags, n.deleted_at);
  END IF;
  RETURN NULL;
END $$;

-- plan items: the item's person and day; the visit it points at (planned / unplanned split); the item it was moved
-- from (counted once: the original counts only without a follow-up)
CREATE FUNCTION kpi_mark_plan_items() RETURNS trigger LANGUAGE plpgsql AS $$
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
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM ch r JOIN visits v ON v.id = r.visit_id
    UNION
    SELECT f.tenant_id, f.user_id, f.date, 'plan_items' FROM ch r JOIN plan_items f ON f.id = r.origin_item_id
     WHERE f.user_id IS NOT NULL AND f.date IS NOT NULL;
  ELSIF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM new_rows r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM new_rows r JOIN visits v ON v.id = r.visit_id
    UNION
    SELECT f.tenant_id, f.user_id, f.date, 'plan_items' FROM new_rows r JOIN plan_items f ON f.id = r.origin_item_id
     WHERE f.user_id IS NOT NULL AND f.date IS NOT NULL;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT r.tenant_id, r.user_id, r.date, 'plan_items' FROM old_rows r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
    UNION
    SELECT v.tenant_id, v.user_id, v.planned_date, 'plan_items' FROM old_rows r JOIN visits v ON v.id = r.visit_id
    UNION
    SELECT f.tenant_id, f.user_id, f.date, 'plan_items' FROM old_rows r JOIN plan_items f ON f.id = r.origin_item_id
     WHERE f.user_id IS NOT NULL AND f.date IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

-- plans: a change of state, liveness or kind changes what all its items count (and the items they were moved from)
CREATE FUNCTION kpi_mark_plans() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NULL; -- a new plan has no items yet; deleted items mark themselves
  END IF;
  WITH ch AS (
    SELECT i.tenant_id, i.user_id, i.date, i.origin_item_id
      FROM old_rows o JOIN new_rows n ON n.id = o.id
      JOIN plan_items i ON i.plan_id = n.id
     WHERE (o.status, o.workflow_version, o.deleted_at, o.live, o.kind, o.origin, o.owner_user_id, o.period_id)
           IS DISTINCT FROM
           (n.status, n.workflow_version, n.deleted_at, n.live, n.kind, n.origin, n.owner_user_id, n.period_id))
  INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
  SELECT r.tenant_id, r.user_id, r.date, 'plans' FROM ch r WHERE r.user_id IS NOT NULL AND r.date IS NOT NULL
  UNION
  SELECT f.tenant_id, f.user_id, f.date, 'plans' FROM ch r JOIN plan_items f ON f.id = r.origin_item_id
   WHERE f.user_id IS NOT NULL AND f.date IS NOT NULL;
  RETURN NULL;
END $$;

-- form submissions of a visit: the visit's owner on its planned day (`field:` measures)
CREATE FUNCTION kpi_mark_form_submissions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT v.tenant_id, v.user_id, v.planned_date, 'form_submissions'
      FROM new_rows r JOIN visits v ON v.id = r.record_id WHERE r.entity_key = 'visit';
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT v.tenant_id, v.user_id, v.planned_date, 'form_submissions'
      FROM old_rows r JOIN visits v ON v.id = r.record_id WHERE r.entity_key = 'visit';
  END IF;
  RETURN NULL;
END $$;

-- customers (new customers): the creator on the creation day and on the day of the first verification
CREATE FUNCTION kpi_mark_customers() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.created_by, (r.created_at AT TIME ZONE t.timezone)::date, 'customers'
      FROM new_rows r JOIN tenants t ON t.id = r.tenant_id WHERE r.created_by IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.created_by, (r.created_at AT TIME ZONE t.timezone)::date, 'customers'
      FROM old_rows r JOIN tenants t ON t.id = r.tenant_id WHERE r.created_by IS NOT NULL;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.created_by, x.d, 'customers'
      FROM old_rows o JOIN new_rows n ON n.id = o.id
      JOIN tenants t ON t.id = n.tenant_id
     CROSS JOIN LATERAL (
       SELECT o.tenant_id, o.created_by, (o.created_at AT TIME ZONE t.timezone)::date
       UNION ALL SELECT n.tenant_id, n.created_by, (n.created_at AT TIME ZONE t.timezone)::date
       UNION ALL SELECT n.tenant_id, n.created_by, (min(h.created_at) AT TIME ZONE t.timezone)::date
         FROM customer_history h WHERE h.customer_id = n.id AND h.action = 'VERIFIED'
       UNION ALL SELECT o.tenant_id, o.created_by, (min(h.created_at) AT TIME ZONE t.timezone)::date
         FROM customer_history h WHERE h.customer_id = o.id AND h.action = 'VERIFIED') AS x(tenant_id, created_by, d)
     WHERE x.created_by IS NOT NULL AND x.d IS NOT NULL
       AND (o.created_by, o.created_at, o.verification_status, o.deleted_at)
           IS DISTINCT FROM (n.created_by, n.created_at, n.verification_status, n.deleted_at);
  END IF;
  RETURN NULL;
END $$;

-- customer history (action VERIFIED): the customer's creator on the day of the row
CREATE FUNCTION kpi_mark_customer_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT c.tenant_id, c.created_by, (r.created_at AT TIME ZONE t.timezone)::date, 'customer_history'
      FROM new_rows r JOIN customers c ON c.id = r.customer_id JOIN tenants t ON t.id = r.tenant_id
     WHERE r.action = 'VERIFIED' AND c.created_by IS NOT NULL;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT c.tenant_id, c.created_by, (r.created_at AT TIME ZONE t.timezone)::date, 'customer_history'
      FROM old_rows r JOIN customers c ON c.id = r.customer_id JOIN tenants t ON t.id = r.tenant_id
     WHERE r.action = 'VERIFIED' AND c.created_by IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

-- placements (org_node_id / territory_node_id of each day): the days a row covers, from at most 400 days back to
-- today; an UPDATE that keeps person, tree, node and primary marks only the days that changed (an ended assignment:
-- the days after its new end)
CREATE FUNCTION kpi_mark_node_user_assignments() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'node_user_assignments'
      FROM new_rows r CROSS JOIN LATERAL generate_series(
             GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
             LEAST(COALESCE(r.effective_to, kpi_today(r.tenant_id)), kpi_today(r.tenant_id)), INTERVAL '1 day') d;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'node_user_assignments'
      FROM old_rows r CROSS JOIN LATERAL generate_series(
             GREATEST(r.effective_from, kpi_today(r.tenant_id) - 400),
             LEAST(COALESCE(r.effective_to, kpi_today(r.tenant_id)), kpi_today(r.tenant_id)), INTERVAL '1 day') d;
  ELSE
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT x.tenant_id, x.user_id, d::date, 'node_user_assignments'
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) AS x(tenant_id, user_id)
     CROSS JOIN LATERAL generate_series(
             GREATEST(LEAST(o.effective_from, n.effective_from), kpi_today(n.tenant_id) - 400),
             LEAST(GREATEST(COALESCE(o.effective_to, kpi_today(n.tenant_id)), COALESCE(n.effective_to, kpi_today(n.tenant_id))),
                   kpi_today(n.tenant_id)), INTERVAL '1 day') d
     WHERE (o.user_id, o.tree_key, o.node_id, o.is_primary, o.effective_from, o.effective_to)
           IS DISTINCT FROM (n.user_id, n.tree_key, n.node_id, n.is_primary, n.effective_from, n.effective_to)
       AND ((o.user_id, o.tree_key, o.node_id, o.is_primary) IS DISTINCT FROM (n.user_id, n.tree_key, n.node_id, n.is_primary)
            -- same placement: only the days inside one of the two periods
            OR ((d::date BETWEEN o.effective_from AND COALESCE(o.effective_to, 'infinity'::date))
                <> (d::date BETWEEN n.effective_from AND COALESCE(n.effective_to, 'infinity'::date))));
  END IF;
  RETURN NULL;
END $$;

-- people: a change of status (not a login), today
CREATE FUNCTION kpi_mark_users() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.id, kpi_today(n.tenant_id), 'users'
      FROM old_rows o JOIN new_rows n ON n.id = o.id
     WHERE n.tenant_id IS NOT NULL AND o.status IS DISTINCT FROM n.status;
  END IF;
  RETURN NULL;
END $$;

-- joining day: the days between the old and the new joining day (capped at 400 days back and today)
CREATE FUNCTION kpi_mark_employee_profiles() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT n.tenant_id, n.user_id, d::date, 'employee_profiles'
      FROM old_rows o JOIN new_rows n ON n.tenant_id = o.tenant_id AND n.user_id = o.user_id
     CROSS JOIN LATERAL generate_series(
             GREATEST(LEAST(COALESCE(o.joining_date, n.joining_date), COALESCE(n.joining_date, o.joining_date)),
                      kpi_today(n.tenant_id) - 400),
             LEAST(GREATEST(COALESCE(o.joining_date, n.joining_date), COALESCE(n.joining_date, o.joining_date)),
                   kpi_today(n.tenant_id)), INTERVAL '1 day') d
     WHERE o.joining_date IS DISTINCT FROM n.joining_date;
  END IF;
  RETURN NULL;
END $$;

-- status history (exit day): from the effective day to today (at most 400 days)
CREATE FUNCTION kpi_mark_employee_status_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, d::date, 'employee_status_history'
      FROM new_rows r CROSS JOIN LATERAL generate_series(
             GREATEST(r.effective_on, kpi_today(r.tenant_id) - 400), kpi_today(r.tenant_id), INTERVAL '1 day') d;
  END IF;
  RETURN NULL;
END $$;

-- exceptions of kind MISSED: the person and day of the exception and of its plan item
CREATE FUNCTION kpi_mark_exception_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, r.date, 'exception_events' FROM new_rows r WHERE r.kind = 'MISSED'
    UNION
    SELECT i.tenant_id, i.user_id, i.date, 'exception_events' FROM new_rows r JOIN plan_items i ON i.id = r.plan_item_id
     WHERE r.kind = 'MISSED' AND i.user_id IS NOT NULL AND i.date IS NOT NULL;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.user_id, r.date, 'exception_events' FROM old_rows r WHERE r.kind = 'MISSED'
    UNION
    SELECT i.tenant_id, i.user_id, i.date, 'exception_events' FROM old_rows r JOIN plan_items i ON i.id = r.plan_item_id
     WHERE r.kind = 'MISSED' AND i.user_id IS NOT NULL AND i.date IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

-- carry-forward records: the moved item's person and day (carried forward = on the item's own date)
CREATE FUNCTION kpi_mark_carry_forward_records() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.original_user_id, r.original_date, 'carry_forward_records' FROM new_rows r
    UNION
    SELECT i.tenant_id, i.user_id, i.date, 'carry_forward_records' FROM new_rows r JOIN plan_items i ON i.id = r.from_item_id
     WHERE i.user_id IS NOT NULL AND i.date IS NOT NULL;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
    SELECT DISTINCT r.tenant_id, r.original_user_id, r.original_date, 'carry_forward_records' FROM old_rows r
    UNION
    SELECT i.tenant_id, i.user_id, i.date, 'carry_forward_records' FROM old_rows r JOIN plan_items i ON i.id = r.from_item_id
     WHERE i.user_id IS NOT NULL AND i.date IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['visits', 'plan_items', 'plans', 'form_submissions', 'customers', 'customer_history',
                           'node_user_assignments', 'users', 'employee_profiles', 'employee_status_history',
                           'exception_events', 'carry_forward_records'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON %I REFERENCING NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_ins', t, 'kpi_mark_' || t);
    EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON %I REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_upd', t, 'kpi_mark_' || t);
    EXECUTE format('CREATE TRIGGER %I AFTER DELETE ON %I REFERENCING OLD TABLE AS old_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_del', t, 'kpi_mark_' || t);
  END LOOP;
END $$;
