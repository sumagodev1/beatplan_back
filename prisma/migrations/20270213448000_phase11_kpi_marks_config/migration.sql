-- Phase 11 B3c round (code review of eafaae1, C5; PHASE11_CONTRACT §2.6 "Changes of a policy, of roles and
-- permissions, and of the masters for outcomes and statuses mark today and yesterday"): these changes had no mark.
-- Today and yesterday of the organization's time, as range marks (only the stored days, worked off in short chunks by
-- the facts job): one per organization for a change that concerns everybody (organization policy, a role's
-- permissions or policy, any master value — which lists the facts read is data, so every list counts), one per person
-- for a change of one person (roles given or taken, the person's own policy).

-- One range mark for one person (the person's variant of kpi_range_mark, same safety: fixed search_path, sets and
-- restores the organization's setting, EXECUTE for nobody).
CREATE FUNCTION kpi_range_mark_user(p_tenant UUID, p_user UUID, p_from DATE, p_to DATE, p_reason TEXT) RETURNS VOID
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  prev TEXT := current_setting('app.current_tenant_id', true);
BEGIN
  IF p_tenant IS NULL OR p_user IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RETURN;
  END IF;
  PERFORM set_config('app.current_tenant_id', p_tenant::text, true);
  INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
  VALUES (p_tenant, p_user, p_from, p_to, true, p_reason);
  PERFORM set_config('app.current_tenant_id', COALESCE(prev, ''), true);
END $$;
REVOKE ALL ON FUNCTION kpi_range_mark_user(UUID, UUID, DATE, DATE, TEXT) FROM PUBLIC, beatplan_app;

-- roles given, taken away or moved: the person (old and new)
CREATE FUNCTION kpi_mark_user_roles() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT DISTINCT n.tenant_id, n.user_id FROM new_rows n LOOP
      PERFORM kpi_range_mark_user(r.tenant_id, r.user_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'roles');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT DISTINCT o.tenant_id, o.user_id FROM old_rows o LOOP
      PERFORM kpi_range_mark_user(r.tenant_id, r.user_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'roles');
    END LOOP;
  ELSE
    FOR r IN SELECT DISTINCT x.tenant_id, x.user_id FROM old_rows o JOIN new_rows n ON n.id = o.id
               CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) x(tenant_id, user_id)
              WHERE (o.user_id, o.role_id) IS DISTINCT FROM (n.user_id, n.role_id) LOOP
      PERFORM kpi_range_mark_user(r.tenant_id, r.user_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'roles');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

-- a role's permissions, status or deletion: everybody of the organization (a role reaches many people)
CREATE FUNCTION kpi_mark_roles() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o JOIN new_rows n ON n.id = o.id
            WHERE (o.permission_keys, o.status, o.deleted_at) IS DISTINCT FROM (n.permission_keys, n.status, n.deleted_at) LOOP
    PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'roles');
  END LOOP;
  RETURN NULL;
END $$;

-- master values (outcomes, attendance statuses and their kind, work types, …): everybody of the organization
CREATE FUNCTION kpi_mark_master_values() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT DISTINCT n.tenant_id FROM new_rows n LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'masters');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT DISTINCT o.tenant_id FROM old_rows o LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'masters');
    END LOOP;
  ELSE
    FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o JOIN new_rows n ON n.id = o.id
              WHERE (o.code, o.active, o.metadata, o.parent_value_id, o.deleted_at, o.list_id)
                    IS DISTINCT FROM (n.code, n.active, n.metadata, n.parent_value_id, n.deleted_at, n.list_id) LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'masters');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

-- policies: the organization's (tenants.policy_settings) and a role's for everybody, a person's for the person
CREATE FUNCTION kpi_mark_tenant_policy() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT n.id FROM old_rows o JOIN new_rows n ON n.id = o.id
            WHERE o.policy_settings IS DISTINCT FROM n.policy_settings LOOP
    PERFORM kpi_range_mark(r.id, kpi_today(r.id) - 1, kpi_today(r.id), 'policy');
  END LOOP;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_role_policy_overrides() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT DISTINCT n.tenant_id FROM new_rows n LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT DISTINCT o.tenant_id FROM old_rows o LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  ELSE
    FOR r IN SELECT DISTINCT n.tenant_id FROM old_rows o JOIN new_rows n ON n.id = o.id
              WHERE (o.policy, o.role_id) IS DISTINCT FROM (n.policy, n.role_id) LOOP
      PERFORM kpi_range_mark(r.tenant_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
CREATE FUNCTION kpi_mark_user_policy_overrides() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOR r IN SELECT DISTINCT n.tenant_id, n.user_id FROM new_rows n LOOP
      PERFORM kpi_range_mark_user(r.tenant_id, r.user_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  ELSIF TG_OP = 'DELETE' THEN
    FOR r IN SELECT DISTINCT o.tenant_id, o.user_id FROM old_rows o LOOP
      PERFORM kpi_range_mark_user(r.tenant_id, r.user_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  ELSE
    FOR r IN SELECT DISTINCT x.tenant_id, x.user_id FROM old_rows o JOIN new_rows n ON n.id = o.id
               CROSS JOIN LATERAL (VALUES (o.tenant_id, o.user_id), (n.tenant_id, n.user_id)) x(tenant_id, user_id)
              WHERE (o.policy, o.user_id) IS DISTINCT FROM (n.policy, n.user_id) LOOP
      PERFORM kpi_range_mark_user(r.tenant_id, r.user_id, kpi_today(r.tenant_id) - 1, kpi_today(r.tenant_id), 'policy');
    END LOOP;
  END IF;
  RETURN NULL;
END $$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_roles', 'master_values', 'role_policy_overrides', 'user_policy_overrides'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON %I REFERENCING NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_ins', t, 'kpi_mark_' || t);
    EXECUTE format('CREATE TRIGGER %I AFTER UPDATE ON %I REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_upd', t, 'kpi_mark_' || t);
    EXECUTE format('CREATE TRIGGER %I AFTER DELETE ON %I REFERENCING OLD TABLE AS old_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION %I()', 'kpi_mark_' || t || '_del', t, 'kpi_mark_' || t);
  END LOOP;
END $$;
CREATE TRIGGER kpi_mark_roles_upd AFTER UPDATE ON "roles" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_roles();
CREATE TRIGGER kpi_mark_tenant_policy_upd AFTER UPDATE ON "tenants" REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION kpi_mark_tenant_policy();

-- S1 (20270213446000): no EXECUTE on a definer trigger function
REVOKE ALL ON FUNCTION kpi_mark_user_roles() FROM PUBLIC, beatplan_app;
REVOKE ALL ON FUNCTION kpi_mark_roles() FROM PUBLIC, beatplan_app;
REVOKE ALL ON FUNCTION kpi_mark_master_values() FROM PUBLIC, beatplan_app;
REVOKE ALL ON FUNCTION kpi_mark_tenant_policy() FROM PUBLIC, beatplan_app;
REVOKE ALL ON FUNCTION kpi_mark_role_policy_overrides() FROM PUBLIC, beatplan_app;
REVOKE ALL ON FUNCTION kpi_mark_user_policy_overrides() FROM PUBLIC, beatplan_app;
