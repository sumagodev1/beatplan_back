-- Phase 3: interim user levels (temporary level source until Phase 5) and daily usage metering.

-- CreateTable
CREATE TABLE "interim_user_levels" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "level_order" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "interim_user_levels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_daily" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "active_users_period" INTEGER NOT NULL,
    "active_users_day" INTEGER NOT NULL,
    "total_users" INTEGER NOT NULL,
    "enabled_users" INTEGER NOT NULL,
    "active_sessions" INTEGER NOT NULL,
    "active_devices" INTEGER NOT NULL,
    "hierarchy_depth" INTEGER NOT NULL,
    "storage_mb" INTEGER NOT NULL DEFAULT 0,
    "api_calls" INTEGER NOT NULL DEFAULT 0,
    "sync_operations" INTEGER NOT NULL,
    "device_builds" JSONB NOT NULL DEFAULT '{}',
    "modules" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "period_start" DATE NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_daily_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "interim_user_levels_tenant_id_tree_key_level_order_idx" ON "interim_user_levels"("tenant_id", "tree_key", "level_order");

-- CreateIndex
CREATE UNIQUE INDEX "interim_user_levels_tenant_id_user_id_tree_key_key" ON "interim_user_levels"("tenant_id", "user_id", "tree_key");

-- CreateIndex
CREATE INDEX "usage_daily_date_idx" ON "usage_daily"("date");

-- CreateIndex
CREATE UNIQUE INDEX "usage_daily_tenant_id_date_key" ON "usage_daily"("tenant_id", "date");


ALTER TABLE "interim_user_levels" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "interim_user_levels" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "interim_user_levels"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
ALTER TABLE "interim_user_levels" ADD CONSTRAINT "interim_user_levels_user_fk"
  FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

ALTER TABLE "usage_daily" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "usage_daily" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "usage_daily"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY platform_access ON "usage_daily"
  USING (current_setting('app.platform_access', true) = 'on')
  WITH CHECK (current_setting('app.platform_access', true) = 'on');
ALTER TABLE "usage_daily" ADD CONSTRAINT "usage_daily_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
