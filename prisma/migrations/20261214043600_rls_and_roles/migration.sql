-- Tenant isolation: ENABLE + FORCE ROW LEVEL SECURITY on every tenant-owned table (BUILD_GUIDE F.2).
-- The API connects as a login role that is a member of `beatplan_app` (NOSUPERUSER, NOBYPASSRLS, not the owner),
-- and every tenant transaction runs `SET LOCAL app.current_tenant_id = '<uuid>'` (via set_config(..., true)).
-- NULLIF(...,'') hardening: on a pooled connection a previously SET LOCAL custom GUC reads back as '' (not NULL)
-- after the transaction ends; ''::uuid would raise an error instead of matching nothing.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beatplan_app') THEN
    CREATE ROLE beatplan_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO beatplan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO beatplan_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO beatplan_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO beatplan_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO beatplan_app;
-- The migration history table is owner-only.
REVOKE ALL ON TABLE "_prisma_migrations" FROM beatplan_app;
-- Audit log is append-only for the application role.
REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM beatplan_app;

DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'users', 'roles', 'user_roles', 'otp_challenges', 'devices', 'sessions', 'refresh_tokens',
    'audit_logs', 'outbox_events', 'idempotency_records', 'processed_sync_operations',
    'master_lists', 'master_values', 'tenant_terminology', 'workflow_definitions',
    'customers', 'visits', 'attendance_days'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
END
$$;

-- Composite foreign keys keep child rows inside the parent's tenant.
ALTER TABLE "users" ADD CONSTRAINT "users_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_fk" FOREIGN KEY ("tenant_id", "role_id") REFERENCES "roles"("tenant_id", "id");
ALTER TABLE "otp_challenges" ADD CONSTRAINT "otp_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_device_fk" FOREIGN KEY ("tenant_id", "device_id") REFERENCES "devices"("tenant_id", "id");
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_fk" FOREIGN KEY ("tenant_id", "session_id") REFERENCES "sessions"("tenant_id", "id");
ALTER TABLE "customers" ADD CONSTRAINT "customers_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "customers" ADD CONSTRAINT "customers_assigned_user_fk" FOREIGN KEY ("tenant_id", "assigned_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "visits" ADD CONSTRAINT "visits_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
