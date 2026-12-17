-- Security SEC2-L2 (docs/generated/PHASE7_SECURITY_AUDIT_2.md): the API role can no longer write
-- role_assignment_history directly (no forged or backdated periods, no closing open periods at will). The history is
-- written only by:
--   * the user_roles trigger (SECURITY DEFINER, fixed search_path), and
--   * role_assignment_history_end(user, at, actor, reason) for an exit (SECURITY DEFINER, EXITED people only).
-- Both run as the owner, which may bypass RLS (superuser in dev / test), so each names the tenant explicitly: the
-- trigger the tenant of the user_roles row (itself written under the API role's RLS), the end function the
-- transaction's app.current_tenant_id. FORCE RLS stays on the table.

ALTER FUNCTION role_assignment_history_track() SECURITY DEFINER;
ALTER FUNCTION role_assignment_history_track() SET search_path = public, pg_temp;

CREATE FUNCTION role_assignment_history_end(p_user_id UUID, p_at TIMESTAMPTZ, p_actor UUID, p_reason TEXT)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  v_n INTEGER;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'role_assignment_history_end: no tenant context' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_at IS NULL THEN
    RAISE EXCEPTION 'role_assignment_history_end: end time required' USING ERRCODE = 'check_violation';
  END IF;
  -- only an exited person's grants end outside user_roles (everyone else: delete the user_roles row)
  IF NOT EXISTS (SELECT 1 FROM "users" u
                  WHERE u."id" = p_user_id AND u."tenant_id" = v_tenant AND u."status" = 'EXITED') THEN
    RAISE EXCEPTION 'role_assignment_history_end: the person has not exited' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE "role_assignment_history"
     SET "valid_to" = greatest("valid_from", p_at), "ended_source" = 'EXIT', "ended_reason" = left(p_reason, 1000),
         "ended_by_user_id" = p_actor
   WHERE "tenant_id" = v_tenant AND "user_id" = p_user_id AND "valid_to" IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;
REVOKE ALL ON FUNCTION role_assignment_history_end(UUID, TIMESTAMPTZ, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION role_assignment_history_end(UUID, TIMESTAMPTZ, UUID, TEXT) TO beatplan_app;

REVOKE INSERT, UPDATE ON TABLE "role_assignment_history" FROM beatplan_app;
REVOKE UPDATE ("valid_to", "ended_source", "ended_reason", "ended_by_user_id") ON "role_assignment_history" FROM beatplan_app;
