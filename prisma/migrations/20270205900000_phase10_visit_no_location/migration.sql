-- Phase 10 simulator report H8: policy field visit.noLocationAction (BLOCK | FLAG, default FLAG). A visit check-in
-- without a usable location is flagged NO_LOCATION (FLAG) or refused with reason LOCATION_REQUIRED (BLOCK, when the
-- customer has a location). Default FLAG keeps older app builds working. Seed: prisma/seed-policy.ts (single source).
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "is_future", "sort_order", "is_active", "updated_at") VALUES
  ('visit.noLocationAction', 'visit', 'select', ARRAY['BLOCK', 'FLAG']::TEXT[], NULL, NULL, false, NULL, '"FLAG"'::jsonb, '{"en":"Visit check-in without location","hi":"बिना लोकेशन के विज़िट चेक-इन","mr":"लोकेशनशिवाय भेट चेक-इन"}'::jsonb, NULL, false, false, 930, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
