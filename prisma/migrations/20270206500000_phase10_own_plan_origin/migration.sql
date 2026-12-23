-- Phase 10 security audit 2 (PHASE10_CONTRACT §11.9.7): what an "own plan" is, and the reads it needs.

-- 1. SEC10-2 L5: the origin of a plan. OWN = made by its owner through POST /mobile/plans/day (plan.own.create); null =
--    any other way (web, generated, templates). Plans made before this column have no origin (none was made on a
--    released build: the own-plan route ships with this phase).
ALTER TABLE "plans" ADD COLUMN IF NOT EXISTS "origin" TEXT;

-- 2. SEC10-2 L8: GET /mobile/forms/submissions (my submissions, newest first, keyset)
CREATE INDEX IF NOT EXISTS "form_submissions_tenant_id_submitted_by_created_at_id_idx"
  ON "form_submissions"("tenant_id", "submitted_by", "created_at" DESC, "id" DESC);

-- 3. SEC10-2 H1 / M4: the owner hears that their own daily plan was cancelled by the system (a weekly plan now covers the
--    day, the day is no longer a working day, none of its customers can be visited any more). Platform catalogue
--    mirror of src/notifications/catalogue.ts; organization overrides are separate rows and stay untouched.
INSERT INTO "notification_template_catalogue" ("template_key", "event_code", "variables", "push_variables", "deep_link", "recipients_hint", "mandatory", "urgent") VALUES
  ('plan.cancelled', 'WORKFLOW_UPDATE', ARRAY['date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"plans","params":{"id":"planId"}}'::jsonb, 'owner of an own daily plan the system cancelled (week covers, non-working day, nothing left to visit)', false, false)
ON CONFLICT ("template_key") DO UPDATE SET "variables" = EXCLUDED."variables", "push_variables" = EXCLUDED."push_variables", "updated_at" = CURRENT_TIMESTAMP;
INSERT INTO "notification_templates" ("key", "channel", "locale", "subject", "body", "updated_at") VALUES
  ('plan.cancelled', 'IN_APP', 'en', 'Plan cancelled', 'Your plan from {{date}} was cancelled', CURRENT_TIMESTAMP),
  ('plan.cancelled', 'PUSH', 'en', 'Plan cancelled', '{{date}}', CURRENT_TIMESTAMP),
  ('plan.cancelled', 'IN_APP', 'hi', 'प्लान रद्द', '{{date}} से आपका प्लान रद्द हुआ', CURRENT_TIMESTAMP),
  ('plan.cancelled', 'PUSH', 'hi', 'प्लान रद्द', '{{date}}', CURRENT_TIMESTAMP),
  ('plan.cancelled', 'IN_APP', 'mr', 'प्लॅन रद्द', '{{date}} पासूनचा तुमचा प्लॅन रद्द झाला', CURRENT_TIMESTAMP),
  ('plan.cancelled', 'PUSH', 'mr', 'प्लॅन रद्द', '{{date}}', CURRENT_TIMESTAMP)
ON CONFLICT ("key", "channel", "locale") DO UPDATE SET "subject" = EXCLUDED."subject", "body" = EXCLUDED."body", "updated_at" = CURRENT_TIMESTAMP;
