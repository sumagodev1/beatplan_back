-- Phase 7 module 6 (PHASE7_CONTRACT §5 / §11.6): beats, ordered beat customers, effective-dated assignments (employee
-- or team), append-only beat history.

-- CreateTable
CREATE TABLE "beats" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "description" TEXT,
    "territory_node_id" UUID,
    "preferred_days" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "frequency" TEXT,
    "priority" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "beats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "beat_customers" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "beat_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "added_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "beat_customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "beat_assignments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "beat_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "user_id" UUID,
    "team_id" UUID,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "reason" TEXT,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_by" UUID,
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "beat_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "beat_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "beat_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "changes" JSONB NOT NULL DEFAULT '{}',
    "reason" TEXT,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "beat_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "beats_tenant_id_territory_node_id_idx" ON "beats"("tenant_id", "territory_node_id");

-- CreateIndex
CREATE INDEX "beats_tenant_id_updated_at_id_idx" ON "beats"("tenant_id", "updated_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "beats_tenant_id_id_key" ON "beats"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "beat_customers_tenant_id_customer_id_idx" ON "beat_customers"("tenant_id", "customer_id");

-- CreateIndex
CREATE UNIQUE INDEX "beat_customers_tenant_id_id_key" ON "beat_customers"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "beat_customers_tenant_id_beat_id_customer_id_key" ON "beat_customers"("tenant_id", "beat_id", "customer_id");

-- CreateIndex
CREATE INDEX "beat_assignments_tenant_id_beat_id_idx" ON "beat_assignments"("tenant_id", "beat_id");

-- CreateIndex
CREATE INDEX "beat_assignments_tenant_id_user_id_idx" ON "beat_assignments"("tenant_id", "user_id");

-- CreateIndex
CREATE INDEX "beat_assignments_tenant_id_team_id_idx" ON "beat_assignments"("tenant_id", "team_id");

-- CreateIndex
CREATE UNIQUE INDEX "beat_assignments_tenant_id_id_key" ON "beat_assignments"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "beat_history_tenant_id_beat_id_created_at_idx" ON "beat_history"("tenant_id", "beat_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "beat_history_tenant_id_id_key" ON "beat_history"("tenant_id", "id");


-- ───────────────────────────── constraints ─────────────────────────────
ALTER TABLE "beats"
  ADD CONSTRAINT "beats_territory_node_fk" FOREIGN KEY ("tenant_id", "territory_node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id")
    ON DELETE SET NULL ("territory_node_id"),
  ADD CONSTRAINT "beats_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "beats_preferred_days_chk" CHECK ("preferred_days" <@ ARRAY[1, 2, 3, 4, 5, 6, 7]);
-- Code unique among live beats (trimmed, case-insensitive).
CREATE UNIQUE INDEX "beats_code_live_key" ON "beats"("tenant_id", upper(btrim("code"))) WHERE "deleted_at" IS NULL;

ALTER TABLE "beat_customers"
  ADD CONSTRAINT "beat_customers_beat_fk" FOREIGN KEY ("tenant_id", "beat_id") REFERENCES "beats"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "beat_customers_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "beat_customers_sequence_chk" CHECK ("sequence" >= 1);
CREATE UNIQUE INDEX "beat_customers_sequence_key" ON "beat_customers"("tenant_id", "beat_id", "sequence");

ALTER TABLE "beat_assignments"
  ADD CONSTRAINT "beat_assignments_beat_fk" FOREIGN KEY ("tenant_id", "beat_id") REFERENCES "beats"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "beat_assignments_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "beat_assignments_team_fk" FOREIGN KEY ("tenant_id", "team_id") REFERENCES "teams"("tenant_id", "id"),
  ADD CONSTRAINT "beat_assignments_kind_chk" CHECK (
    ("kind" = 'USER' AND "user_id" IS NOT NULL AND "team_id" IS NULL) OR
    ("kind" = 'TEAM' AND "team_id" IS NOT NULL AND "user_id" IS NULL)),
  -- effective_to = effective_from - 1 marks an assignment cancelled before it started
  ADD CONSTRAINT "beat_assignments_range_chk" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from" - 1);

ALTER TABLE "beat_history"
  ADD CONSTRAINT "beat_history_beat_fk" FOREIGN KEY ("tenant_id", "beat_id") REFERENCES "beats"("tenant_id", "id") ON DELETE CASCADE;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['beats', 'beat_customers', 'beat_assignments', 'beat_history'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "beats", "beat_customers", "beat_assignments", "beat_history" TO beatplan_app;
-- Beats are soft-deleted; assignments are ended (never deleted); history is append-only. beat_customers holds the
-- current list only (its changes are in beat_history), so rows may be deleted.
REVOKE DELETE ON TABLE "beats", "beat_assignments" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "beat_history" FROM beatplan_app;
