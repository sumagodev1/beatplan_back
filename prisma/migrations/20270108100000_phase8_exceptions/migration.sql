-- Phase 8 module 4: planning exceptions, append-only actions and carry-forward history (PHASE8_CONTRACT §5 / §11.4).
-- CreateTable
CREATE TABLE "exception_events" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "customer_id" UUID,
    "visit_id" UUID,
    "plan_item_id" UUID,
    "date" DATE NOT NULL,
    "reason_code" TEXT,
    "remark" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "owner_user_id" UUID,
    "escalation_level" INTEGER NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL,
    "replanning_event_id" UUID,
    "pending_action" JSONB,
    "approval_request_id" UUID,
    "actioned_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exception_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exception_actions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "exception_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "new_plan_item_id" UUID,
    "new_visit_id" UUID,
    "new_user_id" UUID,
    "new_date" DATE,
    "reason" TEXT,
    "remark" TEXT,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exception_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "carry_forward_records" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "origin_item_id" UUID NOT NULL,
    "from_item_id" UUID NOT NULL,
    "to_item_id" UUID,
    "exception_id" UUID,
    "decision" TEXT NOT NULL,
    "customer_id" UUID,
    "original_user_id" UUID NOT NULL,
    "original_date" DATE NOT NULL,
    "original_period_id" UUID,
    "new_user_id" UUID NOT NULL,
    "new_date" DATE NOT NULL,
    "new_period_id" UUID,
    "reason_code" TEXT,
    "remark" TEXT,
    "chain_count" INTEGER NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "carry_forward_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "exception_events_tenant_id_status_date_idx" ON "exception_events"("tenant_id", "status", "date");

-- CreateIndex
CREATE INDEX "exception_events_tenant_id_user_id_date_idx" ON "exception_events"("tenant_id", "user_id", "date");

-- CreateIndex
CREATE INDEX "exception_events_tenant_id_owner_user_id_status_idx" ON "exception_events"("tenant_id", "owner_user_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "exception_events_tenant_id_id_key" ON "exception_events"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "exception_actions_tenant_id_exception_id_created_at_idx" ON "exception_actions"("tenant_id", "exception_id", "created_at");

-- CreateIndex
CREATE INDEX "carry_forward_records_tenant_id_origin_item_id_created_at_idx" ON "carry_forward_records"("tenant_id", "origin_item_id", "created_at");

-- CreateIndex
CREATE INDEX "carry_forward_records_tenant_id_new_user_id_new_date_idx" ON "carry_forward_records"("tenant_id", "new_user_id", "new_date");


-- Composite tenant foreign keys
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_item_fk" FOREIGN KEY ("tenant_id", "plan_item_id") REFERENCES "plan_items"("tenant_id", "id");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_approval_fk" FOREIGN KEY ("tenant_id", "approval_request_id") REFERENCES "approval_requests"("tenant_id", "id");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_kind_check" CHECK ("kind" IN ('MISSED', 'PENDING', 'ABSENCE', 'PRESENT_NO_VISIT'));
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_status_check" CHECK ("status" IN ('OPEN', 'ACTIONED', 'CLOSED'));
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_level_check" CHECK ("escalation_level" >= 0);
-- one exception of a kind per piece of planned work (the job and the phone may both see it)
CREATE UNIQUE INDEX "exception_events_one_per_item" ON "exception_events"("tenant_id", "plan_item_id", "kind") WHERE "plan_item_id" IS NOT NULL;

ALTER TABLE "exception_actions" ADD CONSTRAINT "exception_actions_exception_fk" FOREIGN KEY ("tenant_id", "exception_id") REFERENCES "exception_events"("tenant_id", "id");
ALTER TABLE "exception_actions" ADD CONSTRAINT "exception_actions_user_fk" FOREIGN KEY ("tenant_id", "new_user_id") REFERENCES "users"("tenant_id", "id");

ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_origin_fk" FOREIGN KEY ("tenant_id", "origin_item_id") REFERENCES "plan_items"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_from_fk" FOREIGN KEY ("tenant_id", "from_item_id") REFERENCES "plan_items"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_to_fk" FOREIGN KEY ("tenant_id", "to_item_id") REFERENCES "plan_items"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_exception_fk" FOREIGN KEY ("tenant_id", "exception_id") REFERENCES "exception_events"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_orig_user_fk" FOREIGN KEY ("tenant_id", "original_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_new_user_fk" FOREIGN KEY ("tenant_id", "new_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_orig_period_fk" FOREIGN KEY ("tenant_id", "original_period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_new_period_fk" FOREIGN KEY ("tenant_id", "new_period_id") REFERENCES "planning_periods"("tenant_id", "id");
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_decision_check" CHECK ("decision" IN ('RESCHEDULE', 'REASSIGN', 'CARRY_FORWARD'));
ALTER TABLE "carry_forward_records" ADD CONSTRAINT "carry_forward_records_count_check" CHECK ("chain_count" >= 1);

-- RLS: FORCE + tenant isolation policy
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['exception_events', 'exception_actions', 'carry_forward_records'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

-- Grants: exceptions change state (never deleted); actions and carry-forward history are append-only, except that a
-- waiting carry-forward record (to_item_id NULL) is linked to the item generated for it (column-level UPDATE only).
GRANT SELECT, INSERT, UPDATE ON "exception_events" TO beatplan_app;
REVOKE DELETE ON TABLE "exception_events" FROM beatplan_app;
GRANT SELECT, INSERT ON "exception_actions", "carry_forward_records" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "exception_actions", "carry_forward_records" FROM beatplan_app;
GRANT UPDATE ("to_item_id") ON "carry_forward_records" TO beatplan_app;
