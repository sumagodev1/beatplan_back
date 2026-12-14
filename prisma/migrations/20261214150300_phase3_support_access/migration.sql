-- Phase 3 module 5: support access grants.

-- CreateTable
CREATE TABLE "support_access_grants" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "platform_user_id" UUID NOT NULL,
    "granted_by" UUID NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'READ_ONLY',
    "reason" TEXT NOT NULL,
    "ticket_ref" TEXT,
    "starts_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_by_type" TEXT,
    "revoked_by" UUID,
    "revoke_reason" TEXT,
    "last_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_access_grants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "support_access_grants_tenant_id_expires_at_idx" ON "support_access_grants"("tenant_id", "expires_at");

-- CreateIndex
CREATE INDEX "support_access_grants_platform_user_id_expires_at_idx" ON "support_access_grants"("platform_user_id", "expires_at");


ALTER TABLE "support_access_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "support_access_grants" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "support_access_grants"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY platform_access ON "support_access_grants"
  USING (current_setting('app.platform_access', true) = 'on')
  WITH CHECK (current_setting('app.platform_access', true) = 'on');
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_platform_user_fk" FOREIGN KEY ("platform_user_id") REFERENCES "platform_users"("id");
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_window_chk" CHECK ("expires_at" > "starts_at");
ALTER TABLE "support_access_grants" ADD CONSTRAINT "support_access_grants_scope_chk" CHECK ("scope" = 'READ_ONLY');
