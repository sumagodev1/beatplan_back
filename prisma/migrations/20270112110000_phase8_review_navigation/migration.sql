-- Phase 8 review (PHASE8_CONTRACT §11.9): org-daily item, week-closure readable by plan / exception viewers,
-- legacy mgr-beat retired. Rows of the org.field / mgr.work groups re-synced from prisma/seed-rbac.ts (orders follow it).
INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "is_active", "updated_at") VALUES
  ('org-beat', 'WEB_ORG', 'org.field', '{"en":"Beat plans","hi":"बीट प्लान","mr":"बीट प्लॅन"}'::jsonb, 'Route', '/org/beat-plans', 10, ARRAY['plan.record.view']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('org-targets', 'WEB_ORG', 'org.field', '{"en":"Targets","hi":"लक्ष्य","mr":"लक्ष्य"}'::jsonb, 'Target', '/org/targets', 20, ARRAY['target.record.view', 'target.record.edit']::TEXT[], NULL, 'targets', TRUE, CURRENT_TIMESTAMP),
  ('org-exceptions', 'WEB_ORG', 'org.field', '{"en":"Exceptions centre","hi":"अपवाद केंद्र","mr":"अपवाद केंद्र"}'::jsonb, 'AlertTriangle', '/org/exceptions', 30, ARRAY['exception.record.view', 'exception.record.action']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('org-issues', 'WEB_ORG', 'org.field', '{"en":"Issues","hi":"समस्याएँ","mr":"अडचणी"}'::jsonb, 'MessageSquareWarning', '/org/issues', 40, ARRAY['issue.record.view']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('org-daily', 'WEB_ORG', 'org.field', '{"en":"Daily plan publish","hi":"दैनिक योजना प्रकाशन","mr":"दैनिक योजना प्रकाशन"}'::jsonb, 'CalendarCheck', '/org/beat-plans/daily', 50, ARRAY['plan.record.publish']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('org-week-closure', 'WEB_ORG', 'org.field', '{"en":"Week closure","hi":"सप्ताह समापन","mr":"आठवडा समाप्ती"}'::jsonb, 'CalendarCheck2', '/org/week-closure', 60, ARRAY['plan.record.view', 'period.record.close', 'exception.record.view']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('org-tracking', 'WEB_ORG', 'org.field', '{"en":"Live tracking","hi":"लाइव ट्रैकिंग","mr":"थेट ट्रॅकिंग"}'::jsonb, 'MapPin', '/org/tracking', 70, ARRAY['gps.live.view', 'gps.timeline.view']::TEXT[], NULL, 'gps_tracking', TRUE, CURRENT_TIMESTAMP),
  ('org-attendance', 'WEB_ORG', 'org.field', '{"en":"Attendance & leave","hi":"उपस्थिति और छुट्टी","mr":"उपस्थिती आणि रजा"}'::jsonb, 'CalendarCheck', '/org/attendance', 80, ARRAY['att.record.view']::TEXT[], NULL, 'attendance', TRUE, CURRENT_TIMESTAMP),
  ('org-visits', 'WEB_ORG', 'org.field', '{"en":"Visits","hi":"विज़िट","mr":"भेटी"}'::jsonb, 'ClipboardCheck', '/org/visits', 90, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', TRUE, CURRENT_TIMESTAMP),
  ('org-tasks', 'WEB_ORG', 'org.field', '{"en":"Tasks","hi":"कार्य","mr":"कामे"}'::jsonb, 'ListTodo', '/org/tasks', 100, ARRAY['task.record.view']::TEXT[], NULL, 'tasks', TRUE, CURRENT_TIMESTAMP),
  ('org-expenses', 'WEB_ORG', 'org.field', '{"en":"Expenses & claims","hi":"खर्च और दावे","mr":"खर्च आणि दावे"}'::jsonb, 'Receipt', '/org/expenses', 110, ARRAY['exp.claim.view']::TEXT[], NULL, 'expenses', TRUE, CURRENT_TIMESTAMP),
  ('mgr-approvals', 'WEB_MANAGER', 'mgr.work', '{"en":"Approvals inbox","hi":"अनुमोदन इनबॉक्स","mr":"मंजुरी इनबॉक्स"}'::jsonb, 'Inbox', '/mgr/approvals', 10, ARRAY['approval.inbox.view', 'approval.request.act']::TEXT[], NULL, 'approvals', TRUE, CURRENT_TIMESTAMP),
  ('mgr-plan-builder', 'WEB_MANAGER', 'mgr.work', '{"en":"Plan builder","hi":"प्लान बिल्डर","mr":"प्लॅन बिल्डर"}'::jsonb, 'CalendarRange', '/mgr/plan-builder', 20, ARRAY['plan.record.create', 'plan.record.edit']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('mgr-daily-publish', 'WEB_MANAGER', 'mgr.work', '{"en":"Daily plan publish","hi":"दैनिक प्लान प्रकाशन","mr":"दैनंदिन प्लॅन प्रकाशन"}'::jsonb, 'Send', '/mgr/daily-plans', 30, ARRAY['plan.record.publish']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('mgr-targets', 'WEB_MANAGER', 'mgr.work', '{"en":"Team targets","hi":"टीम लक्ष्य","mr":"टीम लक्ष्य"}'::jsonb, 'Target', '/mgr/targets', 40, ARRAY['target.record.view', 'target.record.allocate']::TEXT[], NULL, 'targets', TRUE, CURRENT_TIMESTAMP),
  ('mgr-exceptions', 'WEB_MANAGER', 'mgr.work', '{"en":"Exceptions","hi":"अपवाद","mr":"अपवाद"}'::jsonb, 'AlertTriangle', '/mgr/exceptions', 50, ARRAY['exception.record.view', 'exception.record.action']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('mgr-replanning', 'WEB_MANAGER', 'mgr.work', '{"en":"Absence replanning","hi":"अनुपस्थिति पुनर्योजना","mr":"गैरहजेरी पुनर्नियोजन"}'::jsonb, 'UserX', '/mgr/replanning', 60, ARRAY['replan.record.manage']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('mgr-issues', 'WEB_MANAGER', 'mgr.work', '{"en":"Issues","hi":"समस्याएँ","mr":"अडचणी"}'::jsonb, 'MessageSquareWarning', '/mgr/issues', 70, ARRAY['issue.record.view', 'issue.record.respond']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('mgr-week-closure', 'WEB_MANAGER', 'mgr.work', '{"en":"Week closure","hi":"सप्ताह समापन","mr":"आठवडा समाप्ती"}'::jsonb, 'CalendarCheck2', '/mgr/week-closure', 80, ARRAY['plan.record.view', 'period.record.close', 'exception.record.view']::TEXT[], NULL, 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('mgr-visits', 'WEB_MANAGER', 'mgr.work', '{"en":"Visit monitoring","hi":"विज़िट निगरानी","mr":"भेटींचे निरीक्षण"}'::jsonb, 'ClipboardCheck', '/mgr/visits', 90, ARRAY['visit.record.view']::TEXT[], NULL, 'visits', TRUE, CURRENT_TIMESTAMP),
  ('mgr-tasks', 'WEB_MANAGER', 'mgr.work', '{"en":"Task assignment","hi":"कार्य असाइनमेंट","mr":"काम सोपवणी"}'::jsonb, 'ListTodo', '/mgr/tasks', 100, ARRAY['task.record.create', 'task.record.view']::TEXT[], NULL, 'tasks', TRUE, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels",
  "icon" = EXCLUDED."icon", "route" = EXCLUDED."route", "order" = EXCLUDED."order",
  "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key",
  "is_active" = TRUE, "updated_at" = CURRENT_TIMESTAMP;

UPDATE "navigation_items" SET "is_active" = FALSE, "updated_at" = CURRENT_TIMESTAMP WHERE "surface" = 'WEB_MANAGER' AND "key" = 'mgr-beat';

-- every organization re-reads its menu (navigation is served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
