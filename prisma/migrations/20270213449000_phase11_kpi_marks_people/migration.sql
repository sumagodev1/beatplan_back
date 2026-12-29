-- Phase 11 B3c, security check of f153a02 (N1): a change of roles or of a person's own policy marked each person
-- through a range mark of their own (20270213448000). The facts job expands range marks one at a time, two short
-- transactions each, before it works on fresh marks: a role given to 3,000 people in one statement used a whole 60 s
-- run on expanding and calculated 20 person-days; the bulk move of a role's holders (insert for everybody, then delete)
-- left two per person. The two triggers now write the person's two days (yesterday and today of the organization's
-- time) straight into kpi_dirty_marks, in one set-based INSERT per organization and statement: the job works them off
-- like every other mark, in its normal chunks. Changes that concern everybody (a role's permissions, masters, the
-- organization's or a role's policy) keep their one range mark per organization. kpi_range_mark_user is not used any
-- more and goes.

-- Yesterday and today of the organization for these people (fixed search_path, sets and restores the organization's
-- setting like kpi_range_mark, EXECUTE for nobody).
CREATE FUNCTION kpi_mark_user_days(p_tenant UUID, p_users UUID[], p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  prev TEXT := current_setting('app.current_tenant_id', true);
  t DATE;
BEGIN
  IF p_tenant IS NULL OR p_users IS NULL OR cardinality(p_users) = 0 THEN
    RETURN;
  END IF;
  t := kpi_today(p_tenant);
  PERFORM set_config('app.current_tenant_id', p_tenant::text, true);
  INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
  SELECT p_tenant, u, d, p_reason
    FROM (SELECT DISTINCT u FROM unnest(p_users) u WHERE u IS NOT NULL) x
   CROSS JOIN (VALUES (t - 1), (t)) y(d);
  PERFORM set_config('app.current_tenant_id', COALESCE(prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION kpi_mark_user_days(UUID, UUID[], TEXT) FROM PUBLIC, beatplan_app;

-- roles given, taken away or moved: the person (old and new)
CREATE OR REPLACE FUNCTION kpi_mark_user_roles() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT n.tenant_id, array_agg(DISTINCT n.user_id) AS users FROM new_rows n GROUP BY n.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'roles');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT o.tenant_id, array_agg(DISTINCT o.user_id) AS users FROM old_rows o GROUP BY o.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'roles');
    END LOOP;
  ELSE
    FOR r IN SELECT x.tenant_id, array_agg(DISTINCT x.user_id) AS users
               FROM old_rows o JOIN new_rows n ON n.id = o.id
              CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) x(tenant_id, user_id)
              WHERE (o.user_id, o.role_id) IS DISTINCT FROM (n.user_id, n.role_id)
              GROUP BY x.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'roles');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

-- a person's own policy
CREATE OR REPLACE FUNCTION kpi_mark_user_policy_overrides() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT n.tenant_id, array_agg(DISTINCT n.user_id) AS users FROM new_rows n GROUP BY n.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'policy');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT o.tenant_id, array_agg(DISTINCT o.user_id) AS users FROM old_rows o GROUP BY o.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'policy');
    END LOOP;
  ELSE
    FOR r IN SELECT x.tenant_id, array_agg(DISTINCT x.user_id) AS users
               FROM old_rows o JOIN new_rows n ON n.id = o.id
              CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) x(tenant_id, user_id)
              WHERE (o.policy, o.user_id) IS DISTINCT FROM (n.policy, n.user_id)
              GROUP BY x.tenant_id LOOP
      PERFORM kpi_mark_user_days(r.tenant_id, r.users, 'policy');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

DROP FUNCTION kpi_range_mark_user(UUID, UUID, DATE, DATE, TEXT);

-- CREATE OR REPLACE keeps the grants; said again so the rule stands next to the code (S1, 20270213446000)
REVOKE ALL ON FUNCTION kpi_mark_user_roles() FROM PUBLIC, beatplan_app;
REVOKE ALL ON FUNCTION kpi_mark_user_policy_overrides() FROM PUBLIC, beatplan_app;
