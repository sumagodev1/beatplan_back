-- Phase 5: territory.node.view / territory.node.manage open the TERRITORY tree of /admin/hierarchy (PHASE5_CONTRACT §11,
-- DECISIONS_LOG 2026-12-15). Platform data only: which keys open a tree for node reads / node writes. A tree without a
-- gate (ORG_REPORTING) is opened by hierarchy.node.view / hierarchy.node.manage alone. Same rows as
-- prisma/seed-rbac.ts PERMISSION_GATES.
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('hierarchy.tree.TERRITORY.view', ARRAY['hierarchy.node.view', 'territory.node.view']::TEXT[], 'Territory tree reads (/admin/hierarchy trees, levels, nodes, traversal, history, quotas)'),
  ('hierarchy.tree.TERRITORY.manage', ARRAY['hierarchy.node.manage', 'territory.node.manage']::TEXT[], 'Territory tree node writes (create, edit, move, delete)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description", "updated_at" = CURRENT_TIMESTAMP;
