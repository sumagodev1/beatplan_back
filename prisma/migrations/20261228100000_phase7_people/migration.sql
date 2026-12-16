-- Phase 7 module 2 (PHASE7_CONTRACT §2): employee profiles, status / transfer history, teams, team memberships.
-- Employee territories are TERRITORY-tree node_user_assignments (no new table).

-- CreateTable
CREATE TABLE "employee_profiles" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "department_code" TEXT,
    "designation_code" TEXT,
    "grade_code" TEXT,
    "employment_type_code" TEXT,
    "joining_date" DATE,
    "correction_request" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_status_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "from_status" TEXT,
    "to_status" TEXT NOT NULL,
    "effective_on" DATE NOT NULL,
    "reason" TEXT,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_transfer_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "effective_from" DATE NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "reassignments" JSONB NOT NULL DEFAULT '[]',
    "reason" TEXT NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_transfer_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "teams" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "lead_user_id" UUID,
    "territory_node_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "teams_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_memberships" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "team_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT true,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_memberships_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "employee_profiles_tenant_id_id_key" ON "employee_profiles"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "employee_profiles_tenant_id_user_id_key" ON "employee_profiles"("tenant_id", "user_id");

-- CreateIndex
CREATE INDEX "employee_status_history_tenant_id_user_id_created_at_idx" ON "employee_status_history"("tenant_id", "user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "employee_status_history_tenant_id_id_key" ON "employee_status_history"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "employee_transfer_history_tenant_id_user_id_effective_from_idx" ON "employee_transfer_history"("tenant_id", "user_id", "effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "employee_transfer_history_tenant_id_id_key" ON "employee_transfer_history"("tenant_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "teams_tenant_id_id_key" ON "teams"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "team_memberships_tenant_id_team_id_idx" ON "team_memberships"("tenant_id", "team_id");

-- CreateIndex
CREATE INDEX "team_memberships_tenant_id_user_id_idx" ON "team_memberships"("tenant_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "team_memberships_tenant_id_id_key" ON "team_memberships"("tenant_id", "id");


-- ───────────────────────────── constraints ─────────────────────────────
ALTER TABLE "employee_profiles"
  ADD CONSTRAINT "employee_profiles_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "employee_status_history"
  ADD CONSTRAINT "employee_status_history_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "employee_status_history_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "employee_status_history_status_chk" CHECK ("to_status" IN ('ACTIVE', 'INACTIVE', 'LOCKED', 'SUSPENDED', 'EXITED'));
ALTER TABLE "employee_transfer_history"
  ADD CONSTRAINT "employee_transfer_history_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "employee_transfer_history_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "employee_transfer_history_kind_chk" CHECK ("kind" IN ('TRANSFER', 'EXIT'));
ALTER TABLE "teams"
  ADD CONSTRAINT "teams_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "teams_lead_fk" FOREIGN KEY ("tenant_id", "lead_user_id") REFERENCES "users"("tenant_id", "id"),
  -- nodes are soft-deleted by the API; a hard delete (organization clean-up) only detaches the team
  ADD CONSTRAINT "teams_node_fk" FOREIGN KEY ("tenant_id", "territory_node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id")
    ON DELETE SET NULL ("territory_node_id");
-- Team code unique among live teams (case-insensitive).
CREATE UNIQUE INDEX "teams_code_live_key" ON "teams"("tenant_id", lower("code")) WHERE "deleted_at" IS NULL;
ALTER TABLE "team_memberships"
  ADD CONSTRAINT "team_memberships_team_fk" FOREIGN KEY ("tenant_id", "team_id") REFERENCES "teams"("tenant_id", "id"),
  ADD CONSTRAINT "team_memberships_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "team_memberships_range_chk" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from");
-- One row per team + person at a time; one PRIMARY team per person at a time.
ALTER TABLE "team_memberships" ADD CONSTRAINT "team_memberships_no_overlap"
  EXCLUDE USING gist ("tenant_id" WITH =, "team_id" WITH =, "user_id" WITH =,
                      daterange("effective_from", "effective_to", '[]') WITH &&);
ALTER TABLE "team_memberships" ADD CONSTRAINT "team_memberships_one_primary"
  EXCLUDE USING gist ("tenant_id" WITH =, "user_id" WITH =,
                      daterange("effective_from", "effective_to", '[]') WITH &&) WHERE ("is_primary");

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employee_profiles', 'employee_status_history', 'employee_transfer_history', 'teams',
                           'team_memberships'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "employee_profiles", "employee_status_history", "employee_transfer_history",
  "teams", "team_memberships" TO beatplan_app;
-- History is append-only; profiles and teams are kept (teams soft-deleted). Future (not yet started) memberships may be
-- replaced (DELETE allowed on team_memberships, like employee_calendars).
REVOKE UPDATE, DELETE ON TABLE "employee_status_history", "employee_transfer_history" FROM beatplan_app;
REVOKE DELETE ON TABLE "employee_profiles", "teams" FROM beatplan_app;

-- ───────────────────────────── existing people: one profile row each ─────────────────────────────
ALTER TABLE "employee_profiles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "users" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "employee_profiles" ("id", "tenant_id", "user_id", "updated_at")
SELECT gen_random_uuid(), u."tenant_id", u."id", CURRENT_TIMESTAMP FROM "users" u
 WHERE NOT EXISTS (SELECT 1 FROM "employee_profiles" p WHERE p."user_id" = u."id");
ALTER TABLE "employee_profiles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;
