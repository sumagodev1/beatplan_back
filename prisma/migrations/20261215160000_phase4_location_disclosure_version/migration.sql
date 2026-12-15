-- Phase 4 fix round 2 (item 4): the background-location disclosure text version users must accept (platform data,
-- PHASE4_CONTRACT §11). Seeded to the mobile app's current text; later Super Admin edits are kept.
INSERT INTO "platform_settings" ("key", "value", "version", "updated_at") VALUES
  ('location_disclosure.current_version', '"2026-12-v1"'::jsonb, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
