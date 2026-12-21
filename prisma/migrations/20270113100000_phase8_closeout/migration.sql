-- Phase 8 close-out (requirements audit P8-B4, P8-S4, P8-S5)

-- P8-B4: proactive moves of still-planned work are recorded as exceptions of kind PLANNED_MOVE (same history,
-- carry-forward records and approval routing as exception moves)
ALTER TABLE "exception_events" DROP CONSTRAINT "exception_events_kind_check";
ALTER TABLE "exception_events" ADD CONSTRAINT "exception_events_kind_check"
  CHECK ("kind" IN ('MISSED', 'PENDING', 'ABSENCE', 'PRESENT_NO_VISIT', 'PLANNED_MOVE'));

-- P8-S4: operational windows become organization policy (defaults = the former code constants)
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('planning.syncPullWindowDays', 'planning', 'number', ARRAY[]::TEXT[], 7, 120, true, 'd', '35'::jsonb, '{"en":"Phone keeps plans that ended up to this many days ago"}'::jsonb, NULL, true, 560, true, CURRENT_TIMESTAMP),
  ('planning.pendingLookbackDays', 'planning', 'number', ARRAY[]::TEXT[], 1, 31, true, 'd', '7'::jsonb, '{"en":"Flag still-planned visits as pending for this many past days"}'::jsonb, NULL, true, 570, true, CURRENT_TIMESTAMP),
  ('planning.closureLookbackDays', 'planning', 'number', ARRAY[]::TEXT[], 7, 120, true, 'd', '35'::jsonb, '{"en":"Close ended weeks up to this many days late"}'::jsonb, NULL, true, 580, true, CURRENT_TIMESTAMP),
  ('planning.absenceMaxDays', 'planning', 'number', ARRAY[]::TEXT[], 1, 90, true, 'd', '31'::jsonb, '{"en":"Longest absence that can be marked at once"}'::jsonb, NULL, true, 590, true, CURRENT_TIMESTAMP),
  ('planning.replanSuggestions', 'planning', 'number', ARRAY[]::TEXT[], 1, 10, true, NULL, '3'::jsonb, '{"en":"Teammates suggested per affected visit"}'::jsonb, NULL, true, 600, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- P8-S5: plan change request display text is terminology (seed data, renameable per organization)
INSERT INTO "terminology_terms" ("key", "labels", "group_key", "sort_order") VALUES
  ('plan_change', '{"en":"Plan change","hi":"प्लान परिवर्तन","mr":"प्लॅन बदल"}'::jsonb, 'planning', 270),
  ('plan_change_request', '{"en":"Request change","hi":"परिवर्तन का अनुरोध","mr":"बदलाची विनंती"}'::jsonb, 'planning', 280),
  ('plan_change_pending', '{"en":"Pending","hi":"लंबित","mr":"प्रलंबित"}'::jsonb, 'planning', 290),
  ('plan_change_approved', '{"en":"Approved","hi":"स्वीकृत","mr":"मंजूर"}'::jsonb, 'planning', 300),
  ('plan_change_rejected', '{"en":"Rejected","hi":"अस्वीकृत","mr":"नाकारले"}'::jsonb, 'planning', 310),
  ('plan_change_cancelled', '{"en":"Cancelled","hi":"रद्द","mr":"रद्द"}'::jsonb, 'planning', 320)
ON CONFLICT ("key") DO NOTHING;
