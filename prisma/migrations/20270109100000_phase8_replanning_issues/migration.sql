-- Phase 8 module 5: absence replanning events, coordination issues + append-only thread (PHASE8_CONTRACT §5.4 / §5.5 / §11.5).
-- CreateTable
CREATE TABLE "replanning_events" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "from_date" DATE NOT NULL,
    "to_date" DATE NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
    "reason" TEXT,
    "remark" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "owner_user_id" UUID,
    "affected_count" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMPTZ(3),

    CONSTRAINT "replanning_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issues" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "type_code" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL,
    "workflow_version" INTEGER NOT NULL,
    "raised_by_user_id" UUID,
    "owner_user_id" UUID,
    "customer_id" UUID,
    "visit_id" UUID,
    "exception_id" UUID,
    "escalation_level" INTEGER NOT NULL DEFAULT 0,
    "sla_due_at" TIMESTAMPTZ(3),
    "reminded_at" TIMESTAMPTZ(3),
    "resolved_at" TIMESTAMPTZ(3),
    "comment_count" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "issue_comments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "issue_id" UUID NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'COMMENT',
    "author_user_id" UUID,
    "body" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "issue_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "replanning_events_tenant_id_user_id_from_date_idx" ON "replanning_events"("tenant_id", "user_id", "from_date");

-- CreateIndex
CREATE INDEX "replanning_events_tenant_id_status_from_date_idx" ON "replanning_events"("tenant_id", "status", "from_date");

-- CreateIndex
CREATE UNIQUE INDEX "replanning_events_tenant_id_id_key" ON "replanning_events"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "issues_tenant_id_owner_user_id_status_idx" ON "issues"("tenant_id", "owner_user_id", "status");

-- CreateIndex
CREATE INDEX "issues_tenant_id_raised_by_user_id_created_at_idx" ON "issues"("tenant_id", "raised_by_user_id", "created_at");

-- CreateIndex
CREATE INDEX "issues_tenant_id_status_sla_due_at_idx" ON "issues"("tenant_id", "status", "sla_due_at");

-- CreateIndex
CREATE UNIQUE INDEX "issues_tenant_id_id_key" ON "issues"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "issue_comments_tenant_id_issue_id_created_at_idx" ON "issue_comments"("tenant_id", "issue_id", "created_at");


-- Composite tenant foreign keys + checks
ALTER TABLE "replanning_events" ADD CONSTRAINT "replanning_events_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "replanning_events" ADD CONSTRAINT "replanning_events_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "replanning_events" ADD CONSTRAINT "replanning_events_status_check" CHECK ("status" IN ('OPEN', 'DONE', 'CANCELLED'));
ALTER TABLE "replanning_events" ADD CONSTRAINT "replanning_events_dates_check" CHECK ("to_date" >= "from_date");
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_replanning_fk" FOREIGN KEY ("tenant_id", "replanning_event_id") REFERENCES "replanning_events"("tenant_id", "id");

ALTER TABLE "issues" ADD CONSTRAINT "issues_raised_by_fk" FOREIGN KEY ("tenant_id", "raised_by_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "issues" ADD CONSTRAINT "issues_owner_fk" FOREIGN KEY ("tenant_id", "owner_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "issues" ADD CONSTRAINT "issues_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "issues" ADD CONSTRAINT "issues_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");
ALTER TABLE "issues" ADD CONSTRAINT "issues_exception_fk" FOREIGN KEY ("tenant_id", "exception_id") REFERENCES "exception_events"("tenant_id", "id");
ALTER TABLE "issues" ADD CONSTRAINT "issues_level_check" CHECK ("escalation_level" >= 0);
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_issue_fk" FOREIGN KEY ("tenant_id", "issue_id") REFERENCES "issues"("tenant_id", "id");
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_author_fk" FOREIGN KEY ("tenant_id", "author_user_id") REFERENCES "users"("tenant_id", "id");

-- RLS: FORCE + tenant isolation policy
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['replanning_events', 'issues', 'issue_comments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;

-- Grants: events and issues change state (never deleted); the issue thread is append-only.
GRANT SELECT, INSERT, UPDATE ON "replanning_events", "issues" TO beatplan_app;
REVOKE DELETE ON TABLE "replanning_events", "issues" FROM beatplan_app;
GRANT SELECT, INSERT ON "issue_comments" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "issue_comments" FROM beatplan_app;
