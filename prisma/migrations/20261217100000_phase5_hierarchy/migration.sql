-- Phase 5 — dynamic hierarchy tree (docs/generated/PHASE5_CONTRACT.md).
-- Trees, levels, nodes, closure table, effective-dated node assignments, node structure history, tree versions,
-- restructure operations / previews. Every new tenant table: tenant_id + FORCE RLS + tenant_isolation_policy.
-- Existing organizations get both trees; their ORG_REPORTING tree is built from users.reports_to_user_id (one node per
-- person in a reporting chain, levels = depth in the chain) so every Phase 4 scope answers the same after the deploy.
-- PostGIS is not available on every environment (embedded dev PostgreSQL): the node boundary is a nullable JSONB
-- GeoJSON column (GAPS; swappable for geometry(MultiPolygon, 4326) in Phase 7 behind the node repository).

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- "Today" of the organization of the current transaction (tenant timezone). Used by scope / assignment validity.
CREATE OR REPLACE FUNCTION hierarchy_today() RETURNS date LANGUAGE sql STABLE AS $$
  SELECT (now() AT TIME ZONE COALESCE(
    (SELECT t."timezone" FROM "tenants" t WHERE t."id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid),
    'UTC'))::date
$$;

-- ───────────────────────────── tables ─────────────────────────────
CREATE TABLE "hierarchy_trees" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "hierarchy_trees_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "hierarchy_trees_tenant_id_key_key" ON "hierarchy_trees"("tenant_id", "key");
CREATE UNIQUE INDEX "hierarchy_trees_tenant_id_id_key" ON "hierarchy_trees"("tenant_id", "id");
ALTER TABLE "hierarchy_trees" ADD CONSTRAINT "hierarchy_trees_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");

CREATE TABLE "hierarchy_levels" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "level_order" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "draft_settings" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "removed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "hierarchy_levels_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "hierarchy_levels_tenant_id_id_key" ON "hierarchy_levels"("tenant_id", "id");
CREATE UNIQUE INDEX "hierarchy_levels_live_key_uq" ON "hierarchy_levels"("tenant_id", "tree_key", "key") WHERE "removed_at" IS NULL;
CREATE UNIQUE INDEX "hierarchy_levels_live_order_uq" ON "hierarchy_levels"("tenant_id", "tree_key", "level_order") WHERE "removed_at" IS NULL;
ALTER TABLE "hierarchy_levels" ADD CONSTRAINT "hierarchy_levels_tree_fk" FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");

CREATE TABLE "hierarchy_nodes" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "level_id" UUID NOT NULL,
    "parent_id" UUID,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    -- GeoJSON (Polygon / MultiPolygon, WGS84) until PostGIS is available everywhere (GAPS, Phase 7 polygon editing).
    "boundary" JSONB,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "hierarchy_nodes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "hierarchy_nodes_status_ck" CHECK ("status" IN ('ACTIVE', 'INACTIVE')),
    CONSTRAINT "hierarchy_nodes_not_own_parent" CHECK ("parent_id" IS NULL OR "parent_id" <> "id")
);
CREATE UNIQUE INDEX "hierarchy_nodes_tenant_id_id_key" ON "hierarchy_nodes"("tenant_id", "id");
CREATE UNIQUE INDEX "hierarchy_nodes_live_code_uq" ON "hierarchy_nodes"("tenant_id", "tree_key", lower("code")) WHERE "deleted_at" IS NULL;
CREATE INDEX "hierarchy_nodes_tenant_id_parent_id_idx" ON "hierarchy_nodes"("tenant_id", "parent_id");
CREATE INDEX "hierarchy_nodes_tenant_id_level_id_idx" ON "hierarchy_nodes"("tenant_id", "level_id");
CREATE INDEX "hierarchy_nodes_tenant_id_tree_key_idx" ON "hierarchy_nodes"("tenant_id", "tree_key");
ALTER TABLE "hierarchy_nodes" ADD CONSTRAINT "hierarchy_nodes_level_fk" FOREIGN KEY ("tenant_id", "level_id") REFERENCES "hierarchy_levels"("tenant_id", "id");
ALTER TABLE "hierarchy_nodes" ADD CONSTRAINT "hierarchy_nodes_parent_fk" FOREIGN KEY ("tenant_id", "parent_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "hierarchy_nodes" ADD CONSTRAINT "hierarchy_nodes_tree_fk" FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");

-- Closure table of the LIVE structure (self rows depth 0). History of the structure: hierarchy_node_history.
CREATE TABLE "hierarchy_closure" (
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "ancestor_id" UUID NOT NULL,
    "descendant_id" UUID NOT NULL,
    "depth" INTEGER NOT NULL,
    CONSTRAINT "hierarchy_closure_pkey" PRIMARY KEY ("ancestor_id", "descendant_id"),
    CONSTRAINT "hierarchy_closure_depth_ck" CHECK ("depth" >= 0)
);
CREATE INDEX "hierarchy_closure_tenant_descendant_depth_idx" ON "hierarchy_closure"("tenant_id", "descendant_id", "depth");
CREATE INDEX "hierarchy_closure_tenant_ancestor_depth_idx" ON "hierarchy_closure"("tenant_id", "ancestor_id", "depth");
CREATE INDEX "hierarchy_closure_descendant_idx" ON "hierarchy_closure"("descendant_id");
ALTER TABLE "hierarchy_closure" ADD CONSTRAINT "hierarchy_closure_ancestor_fk" FOREIGN KEY ("tenant_id", "ancestor_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "hierarchy_closure" ADD CONSTRAINT "hierarchy_closure_descendant_fk" FOREIGN KEY ("tenant_id", "descendant_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");

-- Effective-dated assignments. A row whose effective_to = effective_from - 1 was superseded on its first day (never
-- valid, kept for history). Rows are never deleted.
CREATE TABLE "node_user_assignments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "node_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role_id" UUID,
    "is_primary" BOOLEAN NOT NULL DEFAULT true,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "ended_by" UUID,
    "end_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "node_user_assignments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "node_user_assignments_dates_ck" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from" - 1),
    -- At most one primary assignment per user and tree on any date (C: exclusion constraint).
    CONSTRAINT "node_user_assignments_one_primary_xc" EXCLUDE USING gist (
      "tenant_id" WITH =, "tree_key" WITH =, "user_id" WITH =,
      daterange("effective_from", "effective_to" + 1, '[)') WITH &&
    ) WHERE ("is_primary"),
    -- The same person never sits twice on one node at the same time.
    CONSTRAINT "node_user_assignments_one_per_node_xc" EXCLUDE USING gist (
      "tenant_id" WITH =, "node_id" WITH =, "user_id" WITH =,
      daterange("effective_from", "effective_to" + 1, '[)') WITH &&
    )
);
CREATE UNIQUE INDEX "node_user_assignments_tenant_id_id_key" ON "node_user_assignments"("tenant_id", "id");
CREATE INDEX "node_user_assignments_tenant_node_idx" ON "node_user_assignments"("tenant_id", "node_id");
CREATE INDEX "node_user_assignments_tenant_user_tree_idx" ON "node_user_assignments"("tenant_id", "user_id", "tree_key");
CREATE INDEX "node_user_assignments_node_idx" ON "node_user_assignments"("node_id");
ALTER TABLE "node_user_assignments" ADD CONSTRAINT "node_user_assignments_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "node_user_assignments" ADD CONSTRAINT "node_user_assignments_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "node_user_assignments" ADD CONSTRAINT "node_user_assignments_role_fk" FOREIGN KEY ("tenant_id", "role_id") REFERENCES "roles"("tenant_id", "id");

-- Temporal structure history: one row per node state; [valid_from, valid_to). "As of" queries read this table.
CREATE TABLE "hierarchy_node_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "node_id" UUID NOT NULL,
    "parent_id" UUID,
    "level_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "valid_from" TIMESTAMPTZ(3) NOT NULL,
    "valid_to" TIMESTAMPTZ(3),
    CONSTRAINT "hierarchy_node_history_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "hierarchy_node_history_tenant_tree_valid_idx" ON "hierarchy_node_history"("tenant_id", "tree_key", "valid_from");
CREATE INDEX "hierarchy_node_history_node_open_idx" ON "hierarchy_node_history"("node_id") WHERE "valid_to" IS NULL;
CREATE INDEX "hierarchy_node_history_tenant_node_idx" ON "hierarchy_node_history"("tenant_id", "node_id");

-- Tree version log (GET /trees/:tree/history); restructures carry a snapshot (levels before / after + counts).
CREATE TABLE "hierarchy_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "entity_id" TEXT,
    "summary" TEXT NOT NULL,
    "reason" TEXT,
    "actor_user_id" UUID,
    "restructure_operation_id" UUID,
    "snapshot" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "hierarchy_versions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "hierarchy_versions_tenant_tree_created_idx" ON "hierarchy_versions"("tenant_id", "tree_key", "created_at");

CREATE TABLE "restructure_operations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "impact" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "actor_user_id" UUID,
    "tree_version_before" INTEGER NOT NULL,
    "tree_version_after" INTEGER NOT NULL,
    "duration_ms" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "restructure_operations_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "restructure_operations_tenant_tree_idx" ON "restructure_operations"("tenant_id", "tree_key", "created_at");

CREATE TABLE "restructure_previews" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "tree_version" INTEGER NOT NULL,
    "params_hash" TEXT NOT NULL,
    "impact" JSONB NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "restructure_previews_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "restructure_previews_tenant_idx" ON "restructure_previews"("tenant_id", "created_at");

-- ───────────────────────────── permission catalogue ─────────────────────────────
-- Back-dated assignments (PHASE5_CONTRACT §3) need their own sensitive key; the Org Admin template holds every WEB key.
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('org.hierarchy.backdate', 'hierarchy', NULL, '{"en":"Back-date hierarchy assignments","hi":"पदानुक्रम असाइनमेंट पिछली तारीख से करें","mr":"पदानुक्रम नेमणूक मागील तारखेपासून करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 225, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

UPDATE "role_templates"
   SET "permission_keys" = "permission_keys" || ARRAY['org.hierarchy.backdate']::TEXT[], "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'ORG_ADMIN' AND NOT ('org.hierarchy.backdate' = ANY ("permission_keys"));

UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{roles}', (
         SELECT jsonb_agg(
                  CASE WHEN r ->> 'key' = 'ORG_ADMIN'
                            AND NOT (COALESCE(r -> 'permissionKeys', '[]'::jsonb) ? 'org.hierarchy.backdate') THEN
                    jsonb_set(r, '{permissionKeys}', COALESCE(r -> 'permissionKeys', '[]'::jsonb) || '["org.hierarchy.backdate"]'::jsonb)
                  ELSE r END
                  ORDER BY ord)
           FROM jsonb_array_elements(tt."bundle" -> 'roles') WITH ORDINALITY AS t(r, ord)))
 WHERE jsonb_typeof(tt."bundle" -> 'roles') = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(tt."bundle" -> 'roles') x WHERE x ->> 'key' = 'ORG_ADMIN');

-- ───────────────────────────── existing organizations ─────────────────────────────
-- Runs as the owner with RLS lifted briefly on the tables it reads / writes. Prisma sends this file as ONE multi-statement
-- script (one implicit transaction): the NO FORCE window below is never committed on its own.
ALTER TABLE "users" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "tenant_hierarchy_quotas" NO FORCE ROW LEVEL SECURITY;

-- System ORG_ADMIN roles: + org.hierarchy.backdate (WEB key, channel unchanged).
CREATE TEMP TABLE "_p5_role_add" ("role_id" UUID PRIMARY KEY, "tenant_id" UUID NOT NULL);
INSERT INTO "_p5_role_add"
SELECT r."id", r."tenant_id" FROM "roles" r
 WHERE r."key" = 'ORG_ADMIN' AND r."is_system_role" AND r."deleted_at" IS NULL
   AND NOT ('org.hierarchy.backdate' = ANY (r."permission_keys"));
UPDATE "roles" r
   SET "permission_keys" = r."permission_keys" || ARRAY['org.hierarchy.backdate']::TEXT[],
       "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p5_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Sumago seed update: back-dated hierarchy assignments permission (Phase 5)'
  FROM "roles" r JOIN "_p5_role_add" c ON c."role_id" = r."id";

-- 1) Both trees for every organization.
INSERT INTO "hierarchy_trees" ("id", "tenant_id", "key", "labels", "is_system", "sort_order")
SELECT gen_random_uuid(), t."id", v."key", v."labels"::jsonb, true, v."sort_order"
  FROM "tenants" t
 CROSS JOIN (VALUES
   ('ORG_REPORTING', '{"en":"Reporting structure","hi":"रिपोर्टिंग संरचना","mr":"अहवाल रचना"}', 10),
   ('TERRITORY', '{"en":"Territory","hi":"क्षेत्र","mr":"क्षेत्र"}', 20)) AS v("key", "labels", "sort_order");

-- 2) Reporting chains: every person who manages someone or reports to someone, with depth from the top of the chain.
--    People in neither are left unplaced (Phase 4: their subtree was themselves; unplaced people see only their own
--    data through subtree scopes — same answer).
CREATE TEMP TABLE "_p5_members" AS
WITH RECURSIVE chain("user_id", "tenant_id", "manager_id", "depth") AS (
  SELECT u."id", u."tenant_id", NULL::uuid, 1
    FROM "users" u
   WHERE u."reports_to_user_id" IS NULL
     AND EXISTS (SELECT 1 FROM "users" c WHERE c."tenant_id" = u."tenant_id" AND c."reports_to_user_id" = u."id")
  UNION ALL
  SELECT c."id", c."tenant_id", chain."user_id", chain."depth" + 1
    FROM "users" c JOIN chain ON c."tenant_id" = chain."tenant_id" AND c."reports_to_user_id" = chain."user_id"
   WHERE chain."depth" < 200
)
SELECT DISTINCT ON ("user_id") "user_id", "tenant_id", "manager_id", "depth", gen_random_uuid() AS "node_id"
  FROM chain ORDER BY "user_id", "depth";

-- 3) Levels: as deep as the chains, the level quotas or the organization template (capped by the plan depth).
--    Names: the quota's level name, else the template's, else "Level N" (tenant data, editable).
INSERT INTO "hierarchy_levels" ("id", "tenant_id", "tree_key", "level_order", "key", "labels", "active", "settings")
SELECT gen_random_uuid(), t."id", tk."tree_key", n * 10, 'L' || n,
       jsonb_build_object('en', COALESCE(
         (SELECT q."level_name" FROM "tenant_hierarchy_quotas" q WHERE q."tenant_id" = t."id" AND q."tree_key" = tk."tree_key" AND q."level_order" = n),
         (SELECT l ->> 'name' FROM "tenant_templates" tt, jsonb_array_elements(COALESCE(tt."bundle" -> 'hierarchyLevels', '[]'::jsonb)) l
           WHERE tt."key" = t."template_key" AND l ->> 'treeKey' = tk."tree_key" AND (l ->> 'levelOrder')::int = n LIMIT 1),
         'Level ' || n)),
       true, '{}'::jsonb
  FROM "tenants" t
 CROSS JOIN (VALUES ('ORG_REPORTING'), ('TERRITORY')) AS tk("tree_key")
 CROSS JOIN LATERAL generate_series(1, GREATEST(
   CASE WHEN tk."tree_key" = 'ORG_REPORTING'
        THEN COALESCE((SELECT max(m."depth") FROM "_p5_members" m WHERE m."tenant_id" = t."id"), 0) ELSE 0 END,
   COALESCE((SELECT max(q."level_order") FROM "tenant_hierarchy_quotas" q WHERE q."tenant_id" = t."id" AND q."tree_key" = tk."tree_key"), 0),
   LEAST(t."max_hierarchy_levels", COALESCE((
     SELECT max((l ->> 'levelOrder')::int) FROM "tenant_templates" tt, jsonb_array_elements(COALESCE(tt."bundle" -> 'hierarchyLevels', '[]'::jsonb)) l
      WHERE tt."key" = t."template_key" AND l ->> 'treeKey' = tk."tree_key"), 0))
 )) AS n;

-- 4) One node per person in a chain, below the node of their manager. Node codes are unique case-insensitively per
--    tree while employee codes are unique only case-sensitively (and case-insensitively among ACTIVE people), so
--    codes that collide ignoring case are de-duplicated: the ACTIVE / oldest person keeps the plain code, the others
--    get "<code>~<first 8 of the user id>"; a missing employee code becomes "U-<first 8 of the user id>" (review M6).
--    EXITED people placed here are closed by 20261218100000_phase5_review_fixes and the nightly job (GAPS).
INSERT INTO "hierarchy_nodes" ("id", "tenant_id", "tree_key", "level_id", "parent_id", "code", "name", "metadata", "created_at", "updated_at")
SELECT m."node_id", m."tenant_id", 'ORG_REPORTING', lv."id", pm."node_id",
       CASE WHEN row_number() OVER (PARTITION BY m."tenant_id", lower(COALESCE(u."employee_code", 'U-' || left(u."id"::text, 8)))
                                   ORDER BY (u."status" = 'ACTIVE') DESC, u."created_at", u."id") = 1
            THEN COALESCE(u."employee_code", 'U-' || left(u."id"::text, 8))
            ELSE COALESCE(u."employee_code", 'U-' || left(u."id"::text, 8)) || '~' || left(u."id"::text, 8) END,
       u."full_name",
       jsonb_build_object('migratedFromUserId', u."id"), u."created_at", CURRENT_TIMESTAMP
  FROM "_p5_members" m
  JOIN "users" u ON u."id" = m."user_id"
  JOIN "hierarchy_levels" lv ON lv."tenant_id" = m."tenant_id" AND lv."tree_key" = 'ORG_REPORTING' AND lv."level_order" = m."depth" * 10
  LEFT JOIN "_p5_members" pm ON pm."user_id" = m."manager_id";

-- 5) Closure rows (self + every ancestor).
INSERT INTO "hierarchy_closure" ("tenant_id", "tree_key", "ancestor_id", "descendant_id", "depth")
WITH RECURSIVE up("tenant_id", "ancestor_id", "descendant_id", "depth", "next_user") AS (
  SELECT m."tenant_id", m."node_id", m."node_id", 0, m."manager_id" FROM "_p5_members" m
  UNION ALL
  SELECT up."tenant_id", pm."node_id", up."descendant_id", up."depth" + 1, pm."manager_id"
    FROM up JOIN "_p5_members" pm ON pm."user_id" = up."next_user"
)
SELECT "tenant_id", 'ORG_REPORTING', "ancestor_id", "descendant_id", "depth" FROM up;

-- 6) Primary assignments from the day the person was created (tenant timezone) so "as of" reports work backwards.
INSERT INTO "node_user_assignments" ("id", "tenant_id", "tree_key", "node_id", "user_id", "is_primary", "effective_from")
SELECT gen_random_uuid(), m."tenant_id", 'ORG_REPORTING', m."node_id", m."user_id", true,
       (u."created_at" AT TIME ZONE t."timezone")::date
  FROM "_p5_members" m JOIN "users" u ON u."id" = m."user_id" JOIN "tenants" t ON t."id" = m."tenant_id";

-- 7) Structure history + tree version 1.
INSERT INTO "hierarchy_node_history" ("id", "tenant_id", "tree_key", "node_id", "parent_id", "level_id", "code", "name", "status", "valid_from")
SELECT gen_random_uuid(), n."tenant_id", n."tree_key", n."id", n."parent_id", n."level_id", n."code", n."name", n."status", n."created_at"
  FROM "hierarchy_nodes" n;
INSERT INTO "hierarchy_versions" ("id", "tenant_id", "tree_key", "version", "action", "summary", "reason")
SELECT gen_random_uuid(), tr."tenant_id", tr."key", 1, 'tree.migrated',
       CASE WHEN tr."key" = 'ORG_REPORTING'
            THEN 'Built from the Phase 4 reporting lines: ' || (SELECT count(*) FROM "_p5_members" m WHERE m."tenant_id" = tr."tenant_id") || ' people placed'
            ELSE 'Created empty' END,
       'Phase 5 migration'
  FROM "hierarchy_trees" tr;

UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1, "config_version" = t."config_version" + 1;

DROP TABLE "_p5_members";
DROP TABLE "_p5_role_add";

ALTER TABLE "tenant_hierarchy_quotas" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;

-- interim_user_levels: superseded by node assignments; kept read-only for audit (GAPS: drop after Phase 7).
REVOKE INSERT, UPDATE, DELETE ON TABLE "interim_user_levels" FROM beatplan_app;

-- ───────────────────────────── RLS ─────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hierarchy_trees', 'hierarchy_levels', 'hierarchy_nodes', 'hierarchy_closure',
                           'node_user_assignments', 'hierarchy_node_history', 'hierarchy_versions',
                           'restructure_operations', 'restructure_previews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "hierarchy_trees", "hierarchy_levels", "hierarchy_nodes", "hierarchy_closure",
  "node_user_assignments", "hierarchy_node_history", "hierarchy_versions", "restructure_operations",
  "restructure_previews" TO beatplan_app;
GRANT EXECUTE ON FUNCTION hierarchy_today() TO beatplan_app;
-- History is append-only for the API role (node history rows are only closed: valid_to).
REVOKE UPDATE, DELETE ON TABLE "hierarchy_versions" FROM beatplan_app;
REVOKE DELETE ON TABLE "hierarchy_node_history" FROM beatplan_app;
REVOKE DELETE ON TABLE "node_user_assignments" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "restructure_operations" FROM beatplan_app;
