-- Phase 9 requirements audit (TRACEABILITY (l), PHASE9 §11.13). Upgrade-safe: guarded inserts / updates only.

-- ───────────── P9-B6: A2.6 future flags (policy data, off) ─────────────
-- generated: npx tsx scripts/gen-phase9-sql.ts --part policy --paths …
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('attendance.faceMatch', 'attendance', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Selfie face match (future)"}'::jsonb, NULL, true, 850, true, CURRENT_TIMESTAMP),
  ('tracking.routePlayback', 'tracking', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Route playback (future)"}'::jsonb, NULL, true, 860, true, CURRENT_TIMESTAMP),
  ('tasks.autoEscalate', 'tasks', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Automatic task escalation (future)"}'::jsonb, NULL, true, 870, true, CURRENT_TIMESTAMP),
  ('tasks.recurring', 'tasks', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Recurring tasks (future)"}'::jsonb, NULL, true, 880, true, CURRENT_TIMESTAMP),
  ('tasks.subTasks', 'tasks', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Sub-tasks (future)"}'::jsonb, NULL, true, 890, true, CURRENT_TIMESTAMP),
  ('notification.digest', 'notification', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Notification digest (future)"}'::jsonb, NULL, true, 900, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;
