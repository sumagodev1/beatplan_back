-- A2.9 alignment + audit context (traceability G-items).

-- Mobile is unique among ACTIVE users of a tenant (OTP / password login look users up by mobile).
CREATE UNIQUE INDEX "idx_users_active_mobile" ON "users" ("tenant_id", "mobile") WHERE "status" = 'ACTIVE';

-- Audit records carry the request context; admin actions carry a mandatory reason (enforced by the API contract).
ALTER TABLE "audit_logs" ADD COLUMN "ip" TEXT,
ADD COLUMN "user_agent" TEXT,
ADD COLUMN "device_id" TEXT,
ADD COLUMN "channel" TEXT,
ADD COLUMN "reason" TEXT;

ALTER TABLE "platform_audit_logs" ADD COLUMN "user_agent" TEXT,
ADD COLUMN "channel" TEXT,
ADD COLUMN "reason" TEXT;

-- RLS policy name per A2.9: tenant_isolation → tenant_isolation_policy (same USING / WITH CHECK, FORCE RLS kept).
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
