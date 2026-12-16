-- Phase 6 audit additions (2026-12-16, PHASE6_CONTRACT §11.9, P6-S2 / CR-004): approval chains are 1…N levels, limited
-- per organization by the plan limit `max_approval_levels` (default 5 on every plan). The platform raises it per
-- organization with the existing entitlement overrides (a value, or unlimited = the absolute ceiling of 15 in code).
INSERT INTO "feature_catalogue" ("key", "kind", "category", "labels", "unit", "sort_order", "updated_at") VALUES
  ('max_approval_levels', 'LIMIT', 'LIMIT', '{"en":"Approval levels per rule"}'::jsonb, 'levels',
   (SELECT COALESCE(max("sort_order"), 0) + 1 FROM "feature_catalogue"), CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "plan_entitlements" ("id", "plan_id", "feature_key", "enabled", "limit_value")
SELECT gen_random_uuid(), p."id", 'max_approval_levels', true, 5
  FROM "subscription_plans" p
 WHERE NOT EXISTS (SELECT 1 FROM "plan_entitlements" e WHERE e."plan_id" = p."id" AND e."feature_key" = 'max_approval_levels');
