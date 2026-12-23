-- Simulator part 2 (PHASE10_CONTRACT §11.11): the requester hears what was decided, for which days, and why.
-- N3: approval.decided names the request type (leave type), its period, the decision and the decider's reason; its
--     link is the requester's own item (sent by the producer; the catalogue link stays the fallback).
-- N6: plan.rejected carries the reason, and its link the plan's first day.
-- Platform rows only (written by migrations; organizations override in tenant_notification_templates, untouched).
-- Repeatable: plain UPDATEs and upserts.
UPDATE "notification_template_catalogue" SET "variables" = ARRAY['entityLabel', 'detail', 'period', 'status', 'comment']::TEXT[], "push_variables" = ARRAY['entityLabel', 'status']::TEXT[], "deep_link" = '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, "recipients_hint" = 'requester (link: their own item, approvalOwnLink)', "updated_at" = CURRENT_TIMESTAMP WHERE "template_key" = 'approval.decided';
UPDATE "notification_template_catalogue" SET "variables" = ARRAY['date', 'comment']::TEXT[], "push_variables" = ARRAY['date']::TEXT[], "deep_link" = '{"route":"plans","params":{"id":"planId","date":"date"}}'::jsonb, "recipients_hint" = 'plan owner when someone else submitted it', "updated_at" = CURRENT_TIMESTAMP WHERE "template_key" = 'plan.rejected';
INSERT INTO "notification_templates" ("key", "channel", "locale", "subject", "body", "updated_at") VALUES
  ('approval.decided', 'IN_APP', 'en', 'Your request was decided', '{{entityLabel}} {{detail}} {{period}} — {{status}}. {{comment}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'PUSH', 'en', 'Your request was decided', '{{entityLabel}} · {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'IN_APP', 'hi', 'आपके अनुरोध पर निर्णय हुआ', '{{entityLabel}} {{detail}} {{period}} — {{status}}। {{comment}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'PUSH', 'hi', 'आपके अनुरोध पर निर्णय हुआ', '{{entityLabel}} · {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'IN_APP', 'mr', 'तुमच्या विनंतीवर निर्णय झाला', '{{entityLabel}} {{detail}} {{period}} — {{status}}. {{comment}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'PUSH', 'mr', 'तुमच्या विनंतीवर निर्णय झाला', '{{entityLabel}} · {{status}}', CURRENT_TIMESTAMP),
  ('plan.rejected', 'IN_APP', 'en', 'Plan rejected', 'Your plan from {{date}} was rejected. {{comment}}', CURRENT_TIMESTAMP),
  ('plan.rejected', 'PUSH', 'en', 'Plan rejected', '{{date}}', CURRENT_TIMESTAMP),
  ('plan.rejected', 'IN_APP', 'hi', 'प्लान अस्वीकृत', '{{date}} से आपका प्लान अस्वीकृत हुआ। {{comment}}', CURRENT_TIMESTAMP),
  ('plan.rejected', 'PUSH', 'hi', 'प्लान अस्वीकृत', '{{date}}', CURRENT_TIMESTAMP),
  ('plan.rejected', 'IN_APP', 'mr', 'प्लॅन नामंजूर', '{{date}} पासूनचा तुमचा प्लॅन नामंजूर झाला. {{comment}}', CURRENT_TIMESTAMP),
  ('plan.rejected', 'PUSH', 'mr', 'प्लॅन नामंजूर', '{{date}}', CURRENT_TIMESTAMP)
ON CONFLICT ("key", "channel", "locale") DO UPDATE SET "subject" = EXCLUDED."subject", "body" = EXCLUDED."body", "updated_at" = CURRENT_TIMESTAMP;
