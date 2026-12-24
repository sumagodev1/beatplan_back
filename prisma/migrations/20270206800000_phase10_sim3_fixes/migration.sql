-- Simulator round 3 (PHASE10_CONTRACT §11.12).
-- S1: a visit's form submission keeps the visit's customer. Existing visit submissions without a customer get the
--     customer of their visit (same organization). Only rows with customer_id NULL are touched: a second run finds
--     nothing to change.
-- Decision notices: leave.decided / expense.decided are the requester's one notice per decision — they now carry the
--     decider's reason (and the claim's days). Platform rows only (written by migrations; organizations override in
--     tenant_notification_templates, untouched). Repeatable: plain UPDATEs and upserts.
ALTER TABLE "form_submissions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "visits" NO FORCE ROW LEVEL SECURITY;
UPDATE "form_submissions" s SET "customer_id" = v."customer_id"
  FROM "visits" v
 WHERE s."entity_key" = 'visit' AND s."customer_id" IS NULL AND s."record_id" = v."id"
   AND v."tenant_id" = s."tenant_id" AND v."customer_id" IS NOT NULL;
ALTER TABLE "form_submissions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "visits" FORCE ROW LEVEL SECURITY;
UPDATE "notification_template_catalogue" SET "variables" = ARRAY['leaveType', 'period', 'from', 'to', 'status', 'comment']::TEXT[], "push_variables" = ARRAY['period', 'status']::TEXT[], "updated_at" = CURRENT_TIMESTAMP WHERE "template_key" = 'leave.decided';
UPDATE "notification_template_catalogue" SET "variables" = ARRAY['number', 'period', 'status', 'comment']::TEXT[], "push_variables" = ARRAY['number', 'status']::TEXT[], "updated_at" = CURRENT_TIMESTAMP WHERE "template_key" = 'expense.decided';
INSERT INTO "notification_templates" ("key", "channel", "locale", "subject", "body", "updated_at") VALUES
  ('leave.decided', 'IN_APP', 'en', 'Leave decided', 'Your leave ({{leaveType}}) {{period}}: {{status}}. {{comment}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'PUSH', 'en', 'Leave decided', '{{period}} · {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'IN_APP', 'hi', 'छुट्टी पर निर्णय', 'आपकी छुट्टी ({{leaveType}}) {{period}}: {{status}}। {{comment}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'PUSH', 'hi', 'छुट्टी पर निर्णय', '{{period}} · {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'IN_APP', 'mr', 'रजेवर निर्णय', 'तुमची रजा ({{leaveType}}) {{period}}: {{status}}. {{comment}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'PUSH', 'mr', 'रजेवर निर्णय', '{{period}} · {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'IN_APP', 'en', 'Expense claim decided', 'Claim {{number}} ({{period}}): {{status}}. {{comment}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'PUSH', 'en', 'Expense claim decided', '{{number}} · {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'IN_APP', 'hi', 'खर्च दावे पर निर्णय', 'दावा {{number}} ({{period}}): {{status}}। {{comment}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'PUSH', 'hi', 'खर्च दावे पर निर्णय', '{{number}} · {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'IN_APP', 'mr', 'खर्च दाव्यावर निर्णय', 'दावा {{number}} ({{period}}): {{status}}. {{comment}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'PUSH', 'mr', 'खर्च दाव्यावर निर्णय', '{{number}} · {{status}}', CURRENT_TIMESTAMP)
ON CONFLICT ("key", "channel", "locale") DO UPDATE SET "subject" = EXCLUDED."subject", "body" = EXCLUDED."body", "updated_at" = CURRENT_TIMESTAMP;
