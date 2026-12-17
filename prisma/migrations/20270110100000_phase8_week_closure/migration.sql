-- Phase 8 module 6: week closure runs + frozen per-employee week summaries (PHASE8_CONTRACT §6 / §11.6).
-- CreateTable
CREATE TABLE "week_closures" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "closed_by" UUID,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    "duration_ms" INTEGER,
    "employees" INTEGER NOT NULL DEFAULT 0,
    "pending_flagged" INTEGER NOT NULL DEFAULT 0,
    "carried_forward" INTEGER NOT NULL DEFAULT 0,
    "plans_completed" INTEGER NOT NULL DEFAULT 0,
    "totals" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "week_closures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "week_summaries" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "closure_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "node_id" UUID,
    "planned" INTEGER NOT NULL DEFAULT 0,
    "completed" INTEGER NOT NULL DEFAULT 0,
    "missed" INTEGER NOT NULL DEFAULT 0,
    "pending" INTEGER NOT NULL DEFAULT 0,
    "carried_forward" INTEGER NOT NULL DEFAULT 0,
    "rescheduled" INTEGER NOT NULL DEFAULT 0,
    "reassigned" INTEGER NOT NULL DEFAULT 0,
    "cancelled" INTEGER NOT NULL DEFAULT 0,
    "unplanned" INTEGER NOT NULL DEFAULT 0,
    "productive" INTEGER NOT NULL DEFAULT 0,
    "sales" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "collection" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "customers" INTEGER NOT NULL DEFAULT 0,
    "customers_visited" INTEGER NOT NULL DEFAULT 0,
    "coverage_pct" DECIMAL(9,2),
    "productive_pct" DECIMAL(9,2),
    "adherence_pct" DECIMAL(9,2),
    "target" DECIMAL(18,2),
    "achievement_pct" DECIMAL(9,2),
    "gap" DECIMAL(18,2),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "week_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "week_closures_tenant_id_id_key" ON "week_closures"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "week_closures_tenant_id_period_id_key" ON "week_closures"("tenant_id", "period_id");

-- CreateIndex
CREATE INDEX "week_summaries_tenant_id_closure_id_idx" ON "week_summaries"("tenant_id", "closure_id");

-- CreateIndex
CREATE INDEX "week_summaries_tenant_id_period_id_node_id_idx" ON "week_summaries"("tenant_id", "period_id", "node_id");

-- CreateIndex
CREATE UNIQUE INDEX "week_summaries_tenant_id_period_id_user_id_key" ON "week_summaries"("tenant_id", "period_id", "user_id");

-- CreateIndex
CREATE INDEX "plan_items_tenant_id_source_item_id_idx" ON "plan_items"("tenant_id", "source_item_id");


ALTER TABLE "week_closures" ADD CONSTRAINT "week_closures_period_fk" FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "week_closures" ADD CONSTRAINT "week_closures_closed_by_fk" FOREIGN KEY ("tenant_id", "closed_by") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "week_closures" ADD CONSTRAINT "week_closures_status_check" CHECK ("status" IN ('RUNNING', 'DONE'));
ALTER TABLE "week_summaries" ADD CONSTRAINT "week_summaries_closure_fk" FOREIGN KEY ("tenant_id", "closure_id") REFERENCES "week_closures"("tenant_id", "id");
ALTER TABLE "week_summaries" ADD CONSTRAINT "week_summaries_period_fk" FOREIGN KEY ("tenant_id", "period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "week_summaries" ADD CONSTRAINT "week_summaries_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "week_summaries" ADD CONSTRAINT "week_summaries_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");

-- RLS: FORCE + tenant isolation policy
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['week_closures', 'week_summaries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

-- Grants: closure runs are updated while running (never deleted); summaries are frozen (append-only).
GRANT SELECT, INSERT, UPDATE ON "week_closures" TO beatplan_app;
REVOKE DELETE ON TABLE "week_closures" FROM beatplan_app;
GRANT SELECT, INSERT ON "week_summaries" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "week_summaries" FROM beatplan_app;
