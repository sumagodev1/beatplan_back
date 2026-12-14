-- Phase 3 review (C-M10): usage metering, support overview and dashboards filter these tables by tenant and time
-- window (created_at range); without a (tenant_id, created_at) index every nightly run scans the tenant's history.
CREATE INDEX IF NOT EXISTS "login_history_tenant_id_created_at_idx" ON "login_history"("tenant_id", "created_at");
CREATE INDEX IF NOT EXISTS "processed_sync_operations_tenant_id_created_at_idx" ON "processed_sync_operations"("tenant_id", "created_at");

-- Phase 3 review (S-L7): one RLS policy name everywhere. A2.9 named the tenant policy `tenant_isolation_policy`
-- (20261214120100); the Phase 3 governance / billing tables were created with `tenant_isolation`. Same USING /
-- WITH CHECK, FORCE RLS kept; only the name changes. New tables must use `tenant_isolation_policy` (asserted by
-- test/integration/rls-catalogue.int-spec.ts).
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
  LOOP
    EXECUTE format('ALTER POLICY tenant_isolation ON %I RENAME TO tenant_isolation_policy', t);
  END LOOP;
END
$$;
