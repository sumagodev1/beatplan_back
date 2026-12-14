-- Phase 3 module 1 (cont.): add-on catalogue and subscription add-ons (entitlement inputs).

-- CreateTable
CREATE TABLE "addons" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "feature_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "limit_increment" INTEGER,
    "prices" JSONB NOT NULL DEFAULT '{}',
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "addons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tenant_subscription_addons" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "addon_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "reason" TEXT,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tenant_subscription_addons_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "addons_key_key" ON "addons"("key");

-- CreateIndex
CREATE INDEX "tenant_subscription_addons_tenant_id_subscription_id_idx" ON "tenant_subscription_addons"("tenant_id", "subscription_id");

-- AddForeignKey
ALTER TABLE "tenant_subscription_addons" ADD CONSTRAINT "tenant_subscription_addons_addon_id_fkey" FOREIGN KEY ("addon_id") REFERENCES "addons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE "tenant_subscription_addons" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_subscription_addons" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "tenant_subscription_addons"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY platform_access ON "tenant_subscription_addons"
  USING (current_setting('app.platform_access', true) = 'on')
  WITH CHECK (current_setting('app.platform_access', true) = 'on');
ALTER TABLE "tenant_subscription_addons" ADD CONSTRAINT "tenant_subscription_addons_tenant_fk"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "tenant_subscription_addons" ADD CONSTRAINT "tenant_subscription_addons_subscription_fk"
  FOREIGN KEY ("tenant_id", "subscription_id") REFERENCES "tenant_subscriptions"("tenant_id", "id");
