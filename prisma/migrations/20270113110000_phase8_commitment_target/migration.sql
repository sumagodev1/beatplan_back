-- Phase 8 (web monthly commitment editor): monthly commitments above the node's target — warn (default) or block
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('planning.commitmentOverTarget', 'planning', 'select', ARRAY['WARN', 'BLOCK']::TEXT[], NULL, NULL, false, NULL, '"WARN"'::jsonb, '{"en":"Monthly commitments above the target"}'::jsonb, NULL, true, 610, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
