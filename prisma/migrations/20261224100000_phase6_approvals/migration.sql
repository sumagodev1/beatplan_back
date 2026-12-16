-- Phase 6 module 6 (PHASE6_CONTRACT §5, §11.6): approval & rule engine — rules (draft + append-only published
-- versions), requests, steps, approvers, actions (append-only, idempotent on operation_id), delegations, escalations.
-- Every table: tenant_id + FORCE RLS + tenant_isolation_policy; composite (tenant_id, id) foreign keys never cross tenants.

CREATE TYPE "ApprovalRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED');

-- CreateTable
CREATE TABLE "approval_rules" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "entity_key" TEXT NOT NULL,
    "status" "DynamicEntityStatus" NOT NULL DEFAULT 'DRAFT',
    "published_version" INTEGER,
    "draft" JSONB NOT NULL DEFAULT '{}',
    "draft_dirty" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_rule_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "rule_key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "published_by" UUID,
    "reason" TEXT NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_rule_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_requests" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "rule_key" TEXT NOT NULL,
    "rule_version" INTEGER NOT NULL,
    "entity_key" TEXT NOT NULL,
    "record_id" UUID NOT NULL,
    "record_version" INTEGER NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "workflow_key" TEXT,
    "workflow_version" INTEGER,
    "action" TEXT NOT NULL,
    "from_state" TEXT,
    "to_state" TEXT,
    "requester_user_id" UUID NOT NULL,
    "requester_node_id" UUID,
    "owner_user_id" UUID,
    "node_id" UUID,
    "node_tree_key" TEXT,
    "status" "ApprovalRequestStatus" NOT NULL DEFAULT 'PENDING',
    "current_step" INTEGER NOT NULL DEFAULT 0,
    "step_count" INTEGER NOT NULL,
    "comment" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "decided_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_steps" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "step_index" INTEGER NOT NULL,
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'WAITING',
    "started_at" TIMESTAMPTZ(3),
    "due_at" TIMESTAMPTZ(3),
    "reminders_sent" INTEGER NOT NULL DEFAULT 0,
    "escalation_level" INTEGER NOT NULL DEFAULT 0,
    "decided_at" TIMESTAMPTZ(3),

    CONSTRAINT "approval_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_step_approvers" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "step_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "node_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "via" TEXT NOT NULL,
    "delegated_from_user_id" UUID,
    "reason" TEXT NOT NULL,
    "decided_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_step_approvers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_actions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "step_index" INTEGER,
    "action" TEXT NOT NULL,
    "actor_user_id" UUID,
    "on_behalf_of_user_id" UUID,
    "comment" TEXT,
    "details" JSONB NOT NULL DEFAULT '{}',
    "operation_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_delegations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "from_user_id" UUID NOT NULL,
    "to_user_id" UUID NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "entity_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "reason" TEXT NOT NULL,
    "created_by" UUID,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_delegations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_escalations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "request_id" UUID,
    "step_id" UUID,
    "cause" TEXT NOT NULL,
    "source_event_id" UUID,
    "from_user_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "to_user_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_escalations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "approval_rules_tenant_id_id_key" ON "approval_rules"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "approval_rules_tenant_id_key_key" ON "approval_rules"("tenant_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "approval_rule_versions_tenant_id_rule_key_version_key" ON "approval_rule_versions"("tenant_id", "rule_key", "version");

-- CreateIndex
CREATE INDEX "approval_requests_tenant_id_status_created_at_idx" ON "approval_requests"("tenant_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "approval_requests_tenant_id_requester_user_id_created_at_idx" ON "approval_requests"("tenant_id", "requester_user_id", "created_at");

-- CreateIndex
CREATE INDEX "approval_requests_tenant_id_record_id_idx" ON "approval_requests"("tenant_id", "record_id");

-- CreateIndex
CREATE UNIQUE INDEX "approval_requests_tenant_id_id_key" ON "approval_requests"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "approval_steps_tenant_id_status_due_at_idx" ON "approval_steps"("tenant_id", "status", "due_at");

-- CreateIndex
CREATE UNIQUE INDEX "approval_steps_tenant_id_id_key" ON "approval_steps"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "approval_steps_tenant_id_request_id_step_index_key" ON "approval_steps"("tenant_id", "request_id", "step_index");

-- CreateIndex
CREATE INDEX "approval_step_approvers_tenant_id_user_id_status_idx" ON "approval_step_approvers"("tenant_id", "user_id", "status");

-- CreateIndex
CREATE INDEX "approval_step_approvers_tenant_id_step_id_idx" ON "approval_step_approvers"("tenant_id", "step_id");

-- CreateIndex
CREATE INDEX "approval_step_approvers_tenant_id_request_id_idx" ON "approval_step_approvers"("tenant_id", "request_id");

-- CreateIndex
CREATE INDEX "approval_actions_tenant_id_request_id_created_at_idx" ON "approval_actions"("tenant_id", "request_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "approval_actions_tenant_id_operation_id_key" ON "approval_actions"("tenant_id", "operation_id");

-- CreateIndex
CREATE INDEX "approval_delegations_tenant_id_from_user_id_idx" ON "approval_delegations"("tenant_id", "from_user_id");

-- CreateIndex
CREATE INDEX "approval_delegations_tenant_id_to_user_id_idx" ON "approval_delegations"("tenant_id", "to_user_id");

-- CreateIndex
CREATE INDEX "approval_escalations_tenant_id_request_id_idx" ON "approval_escalations"("tenant_id", "request_id");

-- CreateIndex
CREATE INDEX "approval_escalations_tenant_id_source_event_id_idx" ON "approval_escalations"("tenant_id", "source_event_id");


-- Constraints (keys, states, periods) and same-tenant foreign keys.
ALTER TABLE "approval_rules"
  ADD CONSTRAINT "approval_rules_key_chk" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,63}$'),
  ADD CONSTRAINT "approval_rules_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
ALTER TABLE "approval_rule_versions"
  ADD CONSTRAINT "approval_rule_versions_rule_fk" FOREIGN KEY ("tenant_id", "rule_id") REFERENCES "approval_rules"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "approval_requests"
  ADD CONSTRAINT "approval_requests_steps_chk" CHECK ("step_count" BETWEEN 1 AND 5 AND "current_step" BETWEEN 0 AND "step_count" - 1),
  ADD CONSTRAINT "approval_requests_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "approval_requests_record_fk" FOREIGN KEY ("tenant_id", "record_id") REFERENCES "entity_records"("tenant_id", "id"),
  ADD CONSTRAINT "approval_requests_requester_fk" FOREIGN KEY ("tenant_id", "requester_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "approval_steps"
  ADD CONSTRAINT "approval_steps_mode_chk" CHECK ("mode" IN ('ANY', 'ALL')),
  ADD CONSTRAINT "approval_steps_status_chk" CHECK ("status" IN ('WAITING', 'PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED')),
  ADD CONSTRAINT "approval_steps_request_fk" FOREIGN KEY ("tenant_id", "request_id") REFERENCES "approval_requests"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "approval_step_approvers"
  ADD CONSTRAINT "approval_step_approvers_status_chk" CHECK ("status" IN ('PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'REMOVED', 'SKIPPED')),
  ADD CONSTRAINT "approval_step_approvers_via_chk" CHECK ("via" IN ('ROUTE', 'DELEGATED', 'FALLBACK', 'ESCALATED', 'REROUTED')),
  ADD CONSTRAINT "approval_step_approvers_step_fk" FOREIGN KEY ("tenant_id", "step_id") REFERENCES "approval_steps"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "approval_step_approvers_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "approval_actions"
  ADD CONSTRAINT "approval_actions_action_chk" CHECK ("action" IN ('SUBMIT', 'APPROVE', 'REJECT', 'RETURN', 'DELEGATE', 'COMMENT', 'REMIND', 'ESCALATE', 'REROUTE', 'CANCEL')),
  ADD CONSTRAINT "approval_actions_request_fk" FOREIGN KEY ("tenant_id", "request_id") REFERENCES "approval_requests"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "approval_delegations"
  ADD CONSTRAINT "approval_delegations_period_chk" CHECK ("ends_on" >= "starts_on"),
  ADD CONSTRAINT "approval_delegations_self_chk" CHECK ("from_user_id" <> "to_user_id"),
  ADD CONSTRAINT "approval_delegations_from_fk" FOREIGN KEY ("tenant_id", "from_user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "approval_delegations_to_fk" FOREIGN KEY ("tenant_id", "to_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "approval_escalations"
  ADD CONSTRAINT "approval_escalations_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE;
-- Each hierarchy.nodes_removed event is consumed once per organization (marker row without a request).
CREATE UNIQUE INDEX "approval_escalations_event_marker_uq" ON "approval_escalations"("tenant_id", "source_event_id") WHERE "request_id" IS NULL;
-- Inbox: pending approver rows of a person.
CREATE INDEX "approval_step_approvers_pending_idx" ON "approval_step_approvers"("tenant_id", "user_id", "request_id") WHERE "status" = 'PENDING';
-- At most one pending request per record.
CREATE UNIQUE INDEX "approval_requests_pending_record_uq" ON "approval_requests"("tenant_id", "record_id") WHERE "status" = 'PENDING';

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['approval_rules', 'approval_rule_versions', 'approval_requests', 'approval_steps',
                           'approval_step_approvers', 'approval_actions', 'approval_delegations', 'approval_escalations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "approval_rules", "approval_rule_versions", "approval_requests", "approval_steps",
  "approval_step_approvers", "approval_actions", "approval_delegations", "approval_escalations" TO beatplan_app;
-- Published versions, decisions / events and escalation records are append-only for the API role.
REVOKE UPDATE, DELETE ON TABLE "approval_rule_versions", "approval_actions", "approval_escalations" FROM beatplan_app;
REVOKE DELETE ON TABLE "approval_rules", "approval_requests", "approval_steps", "approval_step_approvers", "approval_delegations" FROM beatplan_app;

-- Workflow history: a RETURNED approval (record stays, requester may edit and resubmit).
ALTER TABLE "workflow_transitions_log" DROP CONSTRAINT "workflow_transitions_log_outcome_chk";
ALTER TABLE "workflow_transitions_log" ADD CONSTRAINT "workflow_transitions_log_outcome_chk"
  CHECK ("outcome" IN ('APPLIED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED'));
