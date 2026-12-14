-- Phase 3 module 2: manual payments, renewal reminders, scheduled job runs.

-- CreateTable
CREATE TABLE "subscription_payments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "paid_on" DATE NOT NULL,
    "method" TEXT NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "period_start" DATE,
    "period_end" DATE,
    "gateway" TEXT NOT NULL DEFAULT 'MANUAL',
    "gateway_ref" TEXT,
    "recorded_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "renewal_reminders" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "period_end" DATE NOT NULL,
    "days_before" INTEGER NOT NULL,
    "due_on" DATE NOT NULL,
    "status" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "recipient" TEXT,
    "sent_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "renewal_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_job_runs" (
    "id" UUID NOT NULL,
    "job_key" TEXT NOT NULL,
    "run_for" DATE NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "summary" JSONB,
    "error" TEXT,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    "triggered_by" UUID,

    CONSTRAINT "platform_job_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "subscription_payments_tenant_id_paid_on_idx" ON "subscription_payments"("tenant_id", "paid_on");

-- CreateIndex
CREATE INDEX "renewal_reminders_due_on_idx" ON "renewal_reminders"("due_on");

-- CreateIndex
CREATE UNIQUE INDEX "renewal_reminders_tenant_id_subscription_id_period_end_days_key" ON "renewal_reminders"("tenant_id", "subscription_id", "period_end", "days_before");

-- CreateIndex
CREATE INDEX "platform_job_runs_job_key_started_at_idx" ON "platform_job_runs"("job_key", "started_at");


DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['subscription_payments', 'renewal_reminders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t
    );
    EXECUTE format(
      'CREATE POLICY platform_access ON %I USING (current_setting(''app.platform_access'', true) = ''on'') WITH CHECK (current_setting(''app.platform_access'', true) = ''on'')',
      t
    );
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("tenant_id", "subscription_id") REFERENCES "tenant_subscriptions"("tenant_id", "id")', t, t || '_subscription_fk');
  END LOOP;
END
$$;

-- Payment records are append-only (corrections are new rows).
REVOKE UPDATE, DELETE ON TABLE "subscription_payments" FROM beatplan_app;
