-- 2026-12-17 Phase 7 follow-up (PHASE7_CONTRACT §11.9.8): customer policy fields read by the mobile app and the
-- terminology term `pin_code`. Rows mirror prisma/seed-policy.ts / seed-masters.ts (sort orders = seed positions).

INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('customer.weakAccuracyM', 'customer', 'number', ARRAY[]::TEXT[], 5, 5000, true, 'm', '100'::jsonb, '{"en":"Weak GPS accuracy warning above"}'::jsonb, NULL, false, 450, true, CURRENT_TIMESTAMP),
  ('customer.maxContacts', 'customer', 'number', ARRAY[]::TEXT[], 1, 20, true, NULL, '5'::jsonb, '{"en":"Contacts per customer"}'::jsonb, NULL, false, 460, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

INSERT INTO "terminology_terms" ("key", "labels", "group_key", "sort_order") VALUES
  ('pin_code', '{"en":"Postal code","hi":"पिन कोड","mr":"पिन कोड"}'::jsonb, 'field', 250)
ON CONFLICT ("key") DO NOTHING;

-- devices re-read bootstrap (policy defaults + terminology)
UPDATE "tenants" t SET "config_version" = t."config_version" + 1;
