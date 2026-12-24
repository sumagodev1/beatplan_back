-- Phase 10 (web review H5): Manager portal item "Records" (team custom records), same gate as the phone's Records hub:
-- module dynamic_entities + the view key of any organization entity (`entity.*.view`). navigation_items is platform
-- data (every organization gets it); upsert keeps re-runs and seeded databases consistent.
INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "pinned", "is_active", "updated_at") VALUES
  ('mgr-records', 'WEB_MANAGER', 'mgr.work', '{"en":"Records","hi":"रिकॉर्ड","mr":"नोंदी"}'::jsonb, 'Database', '/mgr/records', 120, ARRAY['entity.*.view']::TEXT[], NULL, 'dynamic_entities', FALSE, TRUE, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels",
  "icon" = EXCLUDED."icon", "route" = EXCLUDED."route", "order" = EXCLUDED."order",
  "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key",
  "is_active" = TRUE, "updated_at" = CURRENT_TIMESTAMP;
-- every organization re-reads its menu (served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
