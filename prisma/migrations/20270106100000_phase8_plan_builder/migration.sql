-- Phase 8 module 2 (PHASE8_CONTRACT §2 / §11.2): plan templates + recurring visits (builder support, weekly generation).


-- CreateTable
CREATE TABLE "plan_templates" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "kind" TEXT NOT NULL DEFAULT 'WEEK',
    "owner_user_id" UUID,
    "items" JSONB NOT NULL DEFAULT '[]',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "plan_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plan_recurrences" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "pattern" TEXT NOT NULL,
    "weekday" INTEGER,
    "interval_weeks" INTEGER,
    "day_of_month" INTEGER,
    "start_date" DATE NOT NULL,
    "end_date" DATE,
    "purpose" TEXT,
    "priority" TEXT,
    "time_from" TEXT,
    "time_to" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "plan_recurrences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "plan_templates_tenant_id_owner_user_id_idx" ON "plan_templates"("tenant_id", "owner_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "plan_templates_tenant_id_id_key" ON "plan_templates"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "plan_recurrences_tenant_id_owner_user_id_idx" ON "plan_recurrences"("tenant_id", "owner_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "plan_recurrences_tenant_id_id_key" ON "plan_recurrences"("tenant_id", "id");


-- composite tenant FKs + shape checks
ALTER TABLE "plan_templates" ADD CONSTRAINT "plan_templates_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "plan_templates" ADD CONSTRAINT "plan_templates_items_array" CHECK (jsonb_typeof("items") = 'array');
ALTER TABLE "plan_recurrences" ADD CONSTRAINT "plan_recurrences_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "plan_recurrences" ADD CONSTRAINT "plan_recurrences_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "plan_recurrences" ADD CONSTRAINT "plan_recurrences_pattern_check" CHECK (
  ("pattern" IN ('WEEKLY', 'EVERY_N_WEEKS') AND "weekday" BETWEEN 1 AND 7)
  OR ("pattern" = 'MONTHLY_DAY' AND "day_of_month" BETWEEN 1 AND 31));
ALTER TABLE "plan_recurrences" ADD CONSTRAINT "plan_recurrences_dates_check" CHECK ("end_date" IS NULL OR "end_date" >= "start_date");
CREATE INDEX "plan_recurrences_tenant_customer_idx" ON "plan_recurrences"("tenant_id", "customer_id");

-- RLS: FORCE + tenant isolation policy
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['plan_templates', 'plan_recurrences'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON "plan_templates", "plan_recurrences" TO beatplan_app;
-- soft delete only
REVOKE DELETE ON TABLE "plan_templates", "plan_recurrences" FROM beatplan_app;
