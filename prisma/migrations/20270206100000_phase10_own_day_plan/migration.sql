-- Phase 10 (PHASE10_CONTRACT §11.9.1, J.3-12): permission plan.own.create (MOBILE, beat_planning; in no role template)
-- and gate mobile.plan.own. Seed: prisma/seed-rbac.ts (single source). No role changes: organizations grant it.
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('plan.own.create', 'bpl', 'beat_planning', '{"en":"Create own daily plan","hi":"अपना दैनिक प्लान बनाएँ","mr":"स्वतःचा दैनंदिन प्लॅन तयार करणे"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 1310, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.plan.own', ARRAY['plan.own.create']::TEXT[], 'Create, edit, submit and withdraw my own daily plan (online; PHASE10_CONTRACT §11.9.1)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
