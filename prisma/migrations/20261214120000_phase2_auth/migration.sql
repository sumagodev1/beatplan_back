-- Phase 2: platform identity boundary, release catalogue, maintenance windows, tenant password credentials,
-- login history, lockout, device revoke/wipe fields, and A2.9 v2.0 column-name alignment (renames only —
-- no behaviour change; the Prisma field names stay the same through @map).

-- CreateEnum
CREATE TYPE "MaintenanceScope" AS ENUM ('GLOBAL', 'TENANT');
CREATE TYPE "PlatformUserStatus" AS ENUM ('ACTIVE', 'INACTIVE');
ALTER TYPE "UserStatus" ADD VALUE 'SUSPENDED';
ALTER TYPE "UserStatus" ADD VALUE 'EXITED';

-- A2.9 renames (data preserved)
ALTER TABLE "tenants" RENAME COLUMN "code" TO "tenant_code";
ALTER INDEX "tenants_code_key" RENAME TO "tenants_tenant_code_key";
ALTER TABLE "tenants" RENAME COLUMN "branding" TO "branding_settings";
ALTER TABLE "tenants" RENAME COLUMN "policy_defaults" TO "policy_settings";
ALTER TABLE "users" RENAME COLUMN "name" TO "full_name";
ALTER TABLE "roles" RENAME COLUMN "is_system" TO "is_system_role";
ALTER TABLE "tenant_terminology" RENAME COLUMN "key" TO "term_key";
ALTER INDEX "tenant_terminology_tenant_id_key_key" RENAME TO "tenant_terminology_tenant_id_term_key_key";

-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "battery_level" INTEGER,
ADD COLUMN     "location_permission" TEXT,
ADD COLUMN     "revoke_reason" TEXT,
ADD COLUMN     "revoked_by" UUID,
ADD COLUMN     "wipe_requested" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "otp_challenges" ADD COLUMN     "purpose" TEXT NOT NULL DEFAULT 'LOGIN';

ALTER TABLE "roles" ADD COLUMN     "channel" TEXT NOT NULL DEFAULT 'MOBILE';

ALTER TABLE "sessions" ADD COLUMN     "ip" TEXT,
ADD COLUMN     "method" TEXT,
ADD COLUMN     "user_agent" TEXT;

ALTER TABLE "users" ADD COLUMN     "failed_login_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "last_login_at" TIMESTAMPTZ(3),
ADD COLUMN     "locked_until" TIMESTAMPTZ(3),
ADD COLUMN     "profile_confirmed_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "tenant_domains" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "domain" TEXT NOT NULL,
    "verified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_domains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_platform_versions" (
    "id" UUID NOT NULL,
    "platform" "AppPlatform" NOT NULL,
    "version_name" TEXT NOT NULL,
    "build_number" INTEGER NOT NULL,
    "release_notes" TEXT,
    "store_url" TEXT NOT NULL,
    "force_update" BOOLEAN NOT NULL DEFAULT false,
    "grace_period_hours" INTEGER,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "app_platform_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_windows" (
    "id" UUID NOT NULL,
    "scope" "MaintenanceScope" NOT NULL,
    "tenant_id" UUID,
    "platforms" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "message" JSONB NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3),
    "allow_login" BOOLEAN NOT NULL DEFAULT false,
    "disabled_at" TIMESTAMPTZ(3),
    "disabled_by" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "maintenance_windows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role_keys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "PlatformUserStatus" NOT NULL DEFAULT 'ACTIVE',
    "failed_login_count" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "mfa_enabled" BOOLEAN NOT NULL DEFAULT false,
    "last_login_at" TIMESTAMPTZ(3),
    "password_changed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "platform_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_sessions" (
    "id" UUID NOT NULL,
    "platform_user_id" UUID NOT NULL,
    "ip" TEXT,
    "user_agent" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revoke_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_refresh_tokens" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "parent_id" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_login_history" (
    "id" UUID NOT NULL,
    "platform_user_id" UUID,
    "email" TEXT NOT NULL,
    "success" BOOLEAN NOT NULL,
    "failure_reason" TEXT,
    "ip" TEXT,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_login_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_security_events" (
    "id" UUID NOT NULL,
    "platform_user_id" UUID,
    "type" TEXT NOT NULL,
    "ip" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_security_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_password_resets" (
    "id" UUID NOT NULL,
    "platform_user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_password_resets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_audit_logs" (
    "id" UUID NOT NULL,
    "actor_platform_user_id" UUID,
    "action" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "entity_id" TEXT,
    "tenant_id" UUID,
    "request_id" TEXT,
    "ip" TEXT,
    "before" JSONB,
    "after" JSONB,
    "metadata" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "user_credentials" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "password_hash" TEXT NOT NULL,
    "password_changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "user_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "login_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID,
    "identifier" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "success" BOOLEAN NOT NULL,
    "failure_reason" TEXT,
    "ip" TEXT,
    "user_agent" TEXT,
    "device_key" TEXT,
    "session_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "login_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tenant_domains_domain_key" ON "tenant_domains"("domain");

-- CreateIndex
CREATE INDEX "tenant_domains_tenant_id_idx" ON "tenant_domains"("tenant_id");

-- CreateIndex
CREATE UNIQUE INDEX "app_platform_versions_platform_build_number_key" ON "app_platform_versions"("platform", "build_number");

-- CreateIndex
CREATE INDEX "maintenance_windows_disabled_at_starts_at_idx" ON "maintenance_windows"("disabled_at", "starts_at");

-- CreateIndex
CREATE UNIQUE INDEX "platform_users_email_key" ON "platform_users"("email");

-- CreateIndex
CREATE INDEX "platform_sessions_platform_user_id_idx" ON "platform_sessions"("platform_user_id");

-- CreateIndex
CREATE INDEX "platform_refresh_tokens_session_id_idx" ON "platform_refresh_tokens"("session_id");

-- CreateIndex
CREATE INDEX "platform_login_history_platform_user_id_created_at_idx" ON "platform_login_history"("platform_user_id", "created_at");

-- CreateIndex
CREATE INDEX "platform_security_events_type_created_at_idx" ON "platform_security_events"("type", "created_at");

-- CreateIndex
CREATE INDEX "platform_password_resets_platform_user_id_idx" ON "platform_password_resets"("platform_user_id");

-- CreateIndex
CREATE INDEX "platform_audit_logs_entity_entity_id_idx" ON "platform_audit_logs"("entity", "entity_id");

-- CreateIndex
CREATE INDEX "platform_audit_logs_created_at_idx" ON "platform_audit_logs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "user_credentials_tenant_id_user_id_key" ON "user_credentials"("tenant_id", "user_id");

-- CreateIndex
CREATE INDEX "login_history_tenant_id_user_id_created_at_idx" ON "login_history"("tenant_id", "user_id", "created_at");

-- AddForeignKey
ALTER TABLE "platform_sessions" ADD CONSTRAINT "platform_sessions_platform_user_id_fkey" FOREIGN KEY ("platform_user_id") REFERENCES "platform_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_refresh_tokens" ADD CONSTRAINT "platform_refresh_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "platform_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Tenant-owned tables: FORCE RLS (same policy as the other tenant tables)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_credentials', 'login_history'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
END
$$;

ALTER TABLE "user_credentials" ADD CONSTRAINT "user_credentials_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "login_history" ADD CONSTRAINT "login_history_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "tenant_domains" ADD CONSTRAINT "tenant_domains_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "maintenance_windows" ADD CONSTRAINT "maintenance_windows_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "maintenance_windows" ADD CONSTRAINT "maintenance_windows_scope_tenant_chk"
  CHECK (("scope" = 'GLOBAL' AND "tenant_id" IS NULL) OR ("scope" = 'TENANT' AND "tenant_id" IS NOT NULL));

-- New tables inherit the beatplan_app default privileges; make audit trails append-only for the API role.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO beatplan_app;
REVOKE ALL ON TABLE "_prisma_migrations" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "platform_audit_logs" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "login_history" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "platform_login_history" FROM beatplan_app;
