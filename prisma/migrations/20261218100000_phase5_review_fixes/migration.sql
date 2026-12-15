-- Phase 5 review fixes (docs/generated/PHASE5_SECURITY_AUDIT.md, PHASE5_CODE_REVIEW_BACK.md; 2026-12-15).
-- Runs as ONE implicit transaction (Prisma sends the file as a single multi-statement script): the short NO FORCE RLS
-- window below never commits on its own.

-- ───────────────────────────── trees: rules as data, nightly catch-up marker ─────────────────────────────
-- settings: removed-node escalation and the default open-items rule of restructures (code review M7: data, not code).
-- processed_through: last organization-local day whose dated assignment changes the nightly job handled (M2 / L5).
ALTER TABLE "hierarchy_trees" ADD COLUMN "settings" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "hierarchy_trees" ADD COLUMN "processed_through" DATE;
ALTER TABLE "hierarchy_trees" NO FORCE ROW LEVEL SECURITY;
UPDATE "hierarchy_trees"
   SET "settings" = '{"removedNodeEscalation":"PARENT_THEN_ORG_ADMIN","openItems":"PARENT"}'::jsonb
 WHERE "settings" = '{}'::jsonb;
ALTER TABLE "hierarchy_trees" FORCE ROW LEVEL SECURITY;

-- Template bundles carry the default trees (labels, rules) and the fallback level label (seed data, M7).
UPDATE "tenant_templates"
   SET "bundle" = "bundle" || jsonb_build_object(
         'hierarchyTrees', '[
           {"key":"ORG_REPORTING","sortOrder":10,"labels":{"en":"Reporting structure","hi":"रिपोर्टिंग संरचना","mr":"अहवाल रचना"},"settings":{"removedNodeEscalation":"PARENT_THEN_ORG_ADMIN","openItems":"PARENT"}},
           {"key":"TERRITORY","sortOrder":20,"labels":{"en":"Territory","hi":"क्षेत्र","mr":"क्षेत्र"},"settings":{"removedNodeEscalation":"PARENT_THEN_ORG_ADMIN","openItems":"PARENT"}}
         ]'::jsonb,
         'hierarchyLevelFallbackLabels', '{"en":"Level {n}","hi":"स्तर {n}","mr":"स्तर {n}"}'::jsonb),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE NOT ("bundle" ? 'hierarchyTrees');

-- ───────────────────────────── history: action + structured params (M8) ─────────────────────────────
ALTER TABLE "hierarchy_versions" ADD COLUMN "params" JSONB NOT NULL DEFAULT '{}';

-- ───────────────────────────── "as of" performance (H5) ─────────────────────────────
CREATE INDEX "hierarchy_node_history_tenant_parent_idx" ON "hierarchy_node_history"("tenant_id", "parent_id") INCLUDE ("valid_from", "valid_to");

-- ───────────────────────────── closure / assignment keys and indexes (L8, L7) ─────────────────────────────
ALTER TABLE "hierarchy_closure" DROP CONSTRAINT "hierarchy_closure_pkey";
ALTER TABLE "hierarchy_closure" ADD CONSTRAINT "hierarchy_closure_pkey" PRIMARY KEY ("tenant_id", "ancestor_id", "descendant_id");
DROP INDEX IF EXISTS "hierarchy_closure_descendant_idx";
CREATE INDEX "hierarchy_closure_tenant_tree_idx" ON "hierarchy_closure"("tenant_id", "tree_key");
DROP INDEX IF EXISTS "node_user_assignments_node_idx";

-- Composite (tenant-bound) foreign keys of the history / log tables (security audit L8).
CREATE UNIQUE INDEX "restructure_operations_tenant_id_id_key" ON "restructure_operations"("tenant_id", "id");
ALTER TABLE "hierarchy_node_history" ADD CONSTRAINT "hierarchy_node_history_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "hierarchy_node_history" ADD CONSTRAINT "hierarchy_node_history_tree_fk" FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");
ALTER TABLE "hierarchy_versions" ADD CONSTRAINT "hierarchy_versions_tree_fk" FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");
ALTER TABLE "hierarchy_versions" ADD CONSTRAINT "hierarchy_versions_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "hierarchy_versions" ADD CONSTRAINT "hierarchy_versions_operation_fk" FOREIGN KEY ("tenant_id", "restructure_operation_id") REFERENCES "restructure_operations"("tenant_id", "id");
ALTER TABLE "restructure_operations" ADD CONSTRAINT "restructure_operations_tree_fk" FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");
ALTER TABLE "restructure_operations" ADD CONSTRAINT "restructure_operations_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "restructure_previews" ADD CONSTRAINT "restructure_previews_tree_fk" FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");
ALTER TABLE "restructure_previews" ADD CONSTRAINT "restructure_previews_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "users"("tenant_id", "id");

-- "Closed only" enforced by the database for the API role (L8): assignments may only be closed (end, ender, reason,
-- version), structure-history rows only get their valid_to.
REVOKE UPDATE ON TABLE "node_user_assignments" FROM beatplan_app;
GRANT UPDATE ("effective_to", "ended_by", "end_reason", "version", "updated_at") ON TABLE "node_user_assignments" TO beatplan_app;
REVOKE UPDATE ON TABLE "hierarchy_node_history" FROM beatplan_app;
GRANT UPDATE ("valid_to") ON TABLE "hierarchy_node_history" TO beatplan_app;

-- ───────────────────────────── people who left (decision 2026-12-15, L11 / M5b) ─────────────────────────────
-- EXITED people keep no current or future placement: open rows end the day before today (organization timezone),
-- rows not started yet are voided (effective_to = effective_from - 1). The nightly job applies the same rule.
ALTER TABLE "users" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "node_user_assignments" NO FORCE ROW LEVEL SECURITY;
UPDATE "node_user_assignments" a
   SET "effective_to" = GREATEST(a."effective_from" - 1, (now() AT TIME ZONE t."timezone")::date - 1),
       "end_reason" = 'Person exited (Phase 5 review migration)',
       "version" = a."version" + 1,
       "updated_at" = CURRENT_TIMESTAMP
  FROM "users" u, "tenants" t
 WHERE u."id" = a."user_id" AND t."id" = a."tenant_id" AND u."status" = 'EXITED'
   AND (a."effective_to" IS NULL OR a."effective_to" >= (now() AT TIME ZONE t."timezone")::date);
ALTER TABLE "node_user_assignments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "users" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── navigation: Phase 5 web routes ─────────────────────────────
-- The tree builder (/org/hierarchy, + assignments, restructure) and the territory tree (/org/territories, part of the
-- hierarchy since Phase 5: hierarchy.node.view OR territory.node.view) — the rows a migrated database must carry
-- (prisma/seed-rbac.ts NAVIGATION is the source; generated with scripts/gen-rbac-sql.ts navigation).
INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "module_key", "updated_at") VALUES
  ('org.customers', 'WEB_ORG', NULL, '{"en":"Customers & territory","hi":"ग्राहक और क्षेत्र","mr":"ग्राहक आणि क्षेत्र"}'::jsonb, NULL, NULL, 30, ARRAY[]::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-territories', 'WEB_ORG', 'org.customers', '{"en":"Territories","hi":"क्षेत्र","mr":"क्षेत्रे"}'::jsonb, 'Waypoints', '/org/territories', 20, ARRAY['hierarchy.node.view', 'territory.node.view']::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org.people', 'WEB_ORG', NULL, '{"en":"People & hierarchy","hi":"लोग और पदानुक्रम","mr":"लोक आणि पदानुक्रम"}'::jsonb, NULL, NULL, 40, ARRAY[]::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-hierarchy', 'WEB_ORG', 'org.people', '{"en":"Hierarchy builder","hi":"पदानुक्रम बिल्डर","mr":"पदानुक्रम बिल्डर"}'::jsonb, 'Network', '/org/hierarchy', 20, ARRAY['hierarchy.node.view']::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-assign', 'WEB_ORG', 'org.people', '{"en":"Node assignments","hi":"नोड असाइनमेंट","mr":"नोड नेमणुका"}'::jsonb, 'UserCog', '/org/hierarchy/assignments', 30, ARRAY['hierarchy.assignment.manage', 'hierarchy.node.view']::TEXT[], NULL, CURRENT_TIMESTAMP),
  ('org-restructure', 'WEB_ORG', 'org.people', '{"en":"Restructuring","hi":"पुनर्गठन","mr":"पुनर्रचना"}'::jsonb, 'GitFork', '/org/hierarchy/restructure', 40, ARRAY['hierarchy.restructure.execute']::TEXT[], NULL, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET
  "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels", "icon" = EXCLUDED."icon", "route" = EXCLUDED."route",
  "order" = EXCLUDED."order", "permission_keys" = EXCLUDED."permission_keys", "module_key" = EXCLUDED."module_key",
  "updated_at" = CURRENT_TIMESTAMP;
