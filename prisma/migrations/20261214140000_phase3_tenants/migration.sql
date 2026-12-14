-- Phase 3 module 1: tenant lifecycle (state machine as data), templates, plan catalogue, subscriptions,
-- entitlement overrides / history, hierarchy quotas, config snapshots, platform idempotency.

-- CreateEnum
CREATE TYPE "BillingCycle" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUAL');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIAL', 'ACTIVE', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'PAID', 'OVERDUE', 'WAIVED');

-- AlterTable
ALTER TABLE "tenants" ADD COLUMN     "activated_at" TIMESTAMPTZ(3),
ADD COLUMN     "address" TEXT,
ADD COLUMN     "contact_email" TEXT,
ADD COLUMN     "contact_name" TEXT,
ADD COLUMN     "contact_phone" TEXT,
ADD COLUMN     "created_by" UUID,
ADD COLUMN     "entitlement_version" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "max_hierarchy_levels" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "template_key" TEXT;

-- CreateTable
CREATE TABLE "tenant_status_transitions" (
    "from_status" "TenantStatus" NOT NULL,
    "to_status" "TenantStatus" NOT NULL,
    "action" TEXT NOT NULL,
    "revokes_sessions" BOOLEAN NOT NULL DEFAULT false,
    "requires_reason" BOOLEAN NOT NULL DEFAULT true,
    "labels" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "tenant_status_transitions_pkey" PRIMARY KEY ("from_status","to_status")
);

-- CreateTable
CREATE TABLE "tenant_templates" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "industry" TEXT,
    "bundle" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenant_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "feature_catalogue" (
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "labels" JSONB NOT NULL,
    "description" TEXT,
    "unit" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "feature_catalogue_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "subscription_plans" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "tier_order" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "trial_days" INTEGER NOT NULL DEFAULT 14,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_entitlements" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "feature_key" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "limit_value" INTEGER,

    CONSTRAINT "plan_entitlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_prices" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "billing_cycle" "BillingCycle" NOT NULL,
    "min_levels" INTEGER NOT NULL DEFAULT 1,
    "max_levels" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "amount" DECIMAL(12,2) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "plan_prices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_idempotency_records" (
    "id" UUID NOT NULL,
    "platform_user_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "response_body" JSONB,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_status_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "from_status" "TenantStatus",
    "to_status" "TenantStatus" NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT,
    "actor_type" TEXT NOT NULL,
    "actor_platform_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_subscriptions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "billing_cycle" "BillingCycle" NOT NULL,
    "status" "SubscriptionStatus" NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "trial_ends_on" DATE,
    "price_amount" DECIMAL(12,2),
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "levels_band" INTEGER NOT NULL,
    "payment_status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "auto_renew" BOOLEAN NOT NULL DEFAULT true,
    "scheduled_plan_id" UUID,
    "scheduled_billing_cycle" "BillingCycle",
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenant_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" TEXT,
    "effective_date" DATE NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_platform_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_entitlement_overrides" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "feature_key" TEXT NOT NULL,
    "enabled" BOOLEAN,
    "limit_value" INTEGER,
    "unlimited" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenant_entitlement_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "entitlement_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "feature_key" TEXT NOT NULL,
    "previous" JSONB,
    "new_value" JSONB,
    "source" TEXT NOT NULL,
    "reason" TEXT,
    "effective_date" DATE NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_platform_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "entitlement_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_hierarchy_quotas" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "level_order" INTEGER NOT NULL,
    "level_name" TEXT,
    "max_users_in_level" INTEGER,
    "max_users_per_node" INTEGER,
    "max_child_nodes" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenant_hierarchy_quotas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_config_snapshots" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "config_version" INTEGER NOT NULL,
    "snapshot_data" JSONB NOT NULL,
    "change_type" TEXT NOT NULL,
    "reason" TEXT,
    "actor_type" TEXT NOT NULL,
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_config_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tenant_templates_key_key" ON "tenant_templates"("key");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_plans_key_key" ON "subscription_plans"("key");

-- CreateIndex
CREATE UNIQUE INDEX "plan_entitlements_plan_id_feature_key_key" ON "plan_entitlements"("plan_id", "feature_key");

-- CreateIndex
CREATE UNIQUE INDEX "plan_prices_plan_id_billing_cycle_min_levels_key" ON "plan_prices"("plan_id", "billing_cycle", "min_levels");

-- CreateIndex
CREATE UNIQUE INDEX "platform_idempotency_records_platform_user_id_key_key" ON "platform_idempotency_records"("platform_user_id", "key");

-- CreateIndex
CREATE INDEX "tenant_status_history_tenant_id_created_at_idx" ON "tenant_status_history"("tenant_id", "created_at");

-- CreateIndex
CREATE INDEX "tenant_subscriptions_tenant_id_status_idx" ON "tenant_subscriptions"("tenant_id", "status");

-- CreateIndex
CREATE INDEX "tenant_subscriptions_status_end_date_idx" ON "tenant_subscriptions"("status", "end_date");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_subscriptions_tenant_id_id_key" ON "tenant_subscriptions"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "subscription_history_tenant_id_created_at_idx" ON "subscription_history"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_entitlement_overrides_tenant_id_feature_key_key" ON "tenant_entitlement_overrides"("tenant_id", "feature_key");

-- CreateIndex
CREATE INDEX "entitlement_history_tenant_id_created_at_idx" ON "entitlement_history"("tenant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_hierarchy_quotas_tenant_id_tree_key_level_order_key" ON "tenant_hierarchy_quotas"("tenant_id", "tree_key", "level_order");

-- CreateIndex
CREATE UNIQUE INDEX "tenant_config_snapshots_tenant_id_config_version_key" ON "tenant_config_snapshots"("tenant_id", "config_version");

-- CreateIndex
CREATE INDEX "tenants_status_idx" ON "tenants"("status");

-- AddForeignKey
ALTER TABLE "plan_entitlements" ADD CONSTRAINT "plan_entitlements_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ───────────── Tenant governance tables: tenant_id + FORCE RLS ─────────────
-- Policy 1 (tenant_isolation): identical to every other tenant table — a tenant transaction (withTenant) sees only its
-- own rows. Policy 2 (platform_access): the Super Admin boundary and platform jobs read across tenants only inside
-- PrismaService.withPlatform(), which sets app.platform_access = 'on' for that transaction (SET LOCAL). Tenant
-- request code never sets it (DECISIONS_LOG 2026-12-14 "platform_access policy").
DO $$
DECLARE
  t text;
  governance_tables text[] := ARRAY[
    'tenant_status_history', 'tenant_subscriptions', 'subscription_history', 'tenant_entitlement_overrides',
    'entitlement_history', 'tenant_hierarchy_quotas', 'tenant_config_snapshots'
  ];
BEGIN
  FOREACH t IN ARRAY governance_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t
    );
    EXECUTE format('DROP POLICY IF EXISTS platform_access ON %I', t);
    EXECUTE format(
      'CREATE POLICY platform_access ON %I USING (current_setting(''app.platform_access'', true) = ''on'') WITH CHECK (current_setting(''app.platform_access'', true) = ''on'')',
      t
    );
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")', t, t || '_tenant_fk');
  END LOOP;
END
$$;

-- History rows are append-only for the API role.
REVOKE UPDATE, DELETE ON TABLE "tenant_status_history" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "subscription_history" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "entitlement_history" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "tenant_config_snapshots" FROM beatplan_app;

-- History rows stay inside their subscription's tenant.
ALTER TABLE "subscription_history" ADD CONSTRAINT "subscription_history_subscription_fk"
  FOREIGN KEY ("tenant_id", "subscription_id") REFERENCES "tenant_subscriptions"("tenant_id", "id");
ALTER TABLE "tenant_subscriptions" ADD CONSTRAINT "tenant_subscriptions_plan_fk"
  FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id");
ALTER TABLE "tenant_subscriptions" ADD CONSTRAINT "tenant_subscriptions_scheduled_plan_fk"
  FOREIGN KEY ("scheduled_plan_id") REFERENCES "subscription_plans"("id");

-- One current subscription (TRIAL or ACTIVE) per tenant.
CREATE UNIQUE INDEX "idx_tenant_subscriptions_one_current" ON "tenant_subscriptions" ("tenant_id")
  WHERE "status" IN ('TRIAL', 'ACTIVE');

-- Platform reference data: the lifecycle transition table (C-7). Allowed transitions are rows, not code.
INSERT INTO "tenant_status_transitions" ("from_status", "to_status", "action", "revokes_sessions", "requires_reason", "labels") VALUES
  ('TRIAL',     'ACTIVE',    'activate',   false, true, '{"en":"Activate"}'),
  ('TRIAL',     'SUSPENDED', 'suspend',    true,  true, '{"en":"Suspend"}'),
  ('TRIAL',     'EXPIRED',   'expire',     true,  true, '{"en":"Expire"}'),
  ('ACTIVE',    'SUSPENDED', 'suspend',    true,  true, '{"en":"Suspend"}'),
  ('ACTIVE',    'EXPIRED',   'expire',     true,  true, '{"en":"Expire"}'),
  ('ACTIVE',    'ARCHIVED',  'archive',    false, true, '{"en":"Archive"}'),
  ('SUSPENDED', 'ACTIVE',    'reactivate', false, true, '{"en":"Reactivate"}'),
  ('SUSPENDED', 'EXPIRED',   'expire',     true,  true, '{"en":"Expire"}'),
  ('SUSPENDED', 'ARCHIVED',  'archive',    false, true, '{"en":"Archive"}'),
  ('EXPIRED',   'ACTIVE',    'reactivate', false, true, '{"en":"Reactivate"}'),
  ('EXPIRED',   'ARCHIVED',  'archive',    false, true, '{"en":"Archive"}')
ON CONFLICT DO NOTHING;

-- Existing organizations that are already live keep their code immutable.
UPDATE "tenants" SET "activated_at" = "created_at" WHERE "status" <> 'TRIAL' AND "activated_at" IS NULL;
