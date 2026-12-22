-- Phase 9 module 2 (PHASE9_CONTRACT §2 / §11.2): notifications engine — platform template catalogue, channel templates,
-- tenant overrides, in-app notifications, deliveries, dedupe, preferences, channel switches, push tokens (all RLS),
-- users.language, notification_event channel metadata, worker lookup function.

-- ───────────────────────────── platform catalogue (src/notifications/catalogue.ts) ─────────────────────────────
CREATE TABLE "notification_template_catalogue" (
    "template_key" TEXT NOT NULL,
    "event_code" TEXT NOT NULL,
    "variables" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "push_variables" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "deep_link" JSONB,
    "recipients_hint" TEXT NOT NULL DEFAULT '',
    "mandatory" BOOLEAN NOT NULL DEFAULT false,
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_template_catalogue_pkey" PRIMARY KEY ("template_key"),
    CONSTRAINT "notification_template_catalogue_key_check" CHECK ("template_key" ~ '^[a-z][a-z0-9_.]{1,79}$'),
    CONSTRAINT "notification_template_catalogue_push_check" CHECK ("push_variables" <@ "variables")
);
GRANT SELECT ON "notification_template_catalogue" TO beatplan_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE "notification_template_catalogue" FROM beatplan_app;

-- platform default texts gain a channel (Phase 2–3 rows are e-mails)
ALTER TABLE "notification_templates" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'EMAIL';
ALTER TABLE "notification_templates" DROP CONSTRAINT "notification_templates_pkey";
ALTER TABLE "notification_templates" ADD CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("key", "channel", "locale");
ALTER TABLE "notification_templates" ADD CONSTRAINT "notification_templates_channel_check"
  CHECK ("channel" IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP'));

INSERT INTO "notification_template_catalogue" ("template_key", "event_code", "variables", "push_variables", "deep_link", "recipients_hint", "mandatory", "urgent") VALUES
  ('exception.missed', 'VISIT_MISSED', ARRAY['userName', 'customerName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"exceptions","params":{"id":"exceptionId"}}'::jsonb, 'manager of the employee', false, false),
  ('exception.pending', 'VISIT_PENDING', ARRAY['count', 'from', 'to']::TEXT[], ARRAY['count']::TEXT[], '{"route":"exceptions","params":{}}'::jsonb, 'manager', false, false),
  ('exception.absence', 'ABSENCE_REPLANNING', ARRAY['userName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"exceptions","params":{"id":"exceptionId"}}'::jsonb, 'manager', false, false),
  ('exception.present_no_visit', 'VISIT_MISSED', ARRAY['userName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"exceptions","params":{"id":"exceptionId"}}'::jsonb, 'manager', false, false),
  ('exception.planned_move', 'REASSIGNMENT', ARRAY['userName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"exceptions","params":{"id":"exceptionId"}}'::jsonb, 'manager', false, false),
  ('exception.escalated', 'ESCALATION', ARRAY['userName', 'reason']::TEXT[], ARRAY[]::TEXT[], '{"route":"exceptions","params":{"id":"exceptionId"}}'::jsonb, 'next manager', false, false),
  ('planning.reschedule', 'REASSIGNMENT', ARRAY['customerName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"plans","params":{"date":"date"}}'::jsonb, 'employee + new owner', false, false),
  ('planning.reassign', 'REASSIGNMENT', ARRAY['customerName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"plans","params":{"date":"date"}}'::jsonb, 'old + new owner', false, false),
  ('planning.carry_forward', 'CARRY_FORWARD', ARRAY['customerName', 'date', 'count']::TEXT[], ARRAY['date']::TEXT[], '{"route":"plans","params":{"date":"date"}}'::jsonb, 'employee', false, false),
  ('planning.absence_replanning', 'ABSENCE_REPLANNING', ARRAY['from', 'to']::TEXT[], ARRAY['from', 'to']::TEXT[], '{"route":"plans","params":{"date":"from"}}'::jsonb, 'absent employee', false, false),
  ('planning.no_check_in', 'ABSENCE_REPLANNING', ARRAY['userName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"exceptions","params":{}}'::jsonb, 'manager', false, false),
  ('issue.raised', 'ISSUE_UPDATE', ARRAY['title', 'userName']::TEXT[], ARRAY[]::TEXT[], '{"route":"issues","params":{"id":"issueId"}}'::jsonb, 'owner', false, false),
  ('issue.comment', 'ISSUE_UPDATE', ARRAY['title', 'actorName']::TEXT[], ARRAY[]::TEXT[], '{"route":"issues","params":{"id":"issueId"}}'::jsonb, 'participants', false, false),
  ('issue.escalated', 'ESCALATION', ARRAY['title']::TEXT[], ARRAY[]::TEXT[], '{"route":"issues","params":{"id":"issueId"}}'::jsonb, 'new owner + raiser', false, false),
  ('issue.sla_reminder', 'ISSUE_UPDATE', ARRAY['title']::TEXT[], ARRAY[]::TEXT[], '{"route":"issues","params":{"id":"issueId"}}'::jsonb, 'owner', false, false),
  ('issue.transition', 'ISSUE_UPDATE', ARRAY['title', 'action']::TEXT[], ARRAY[]::TEXT[], '{"route":"issues","params":{"id":"issueId"}}'::jsonb, 'participants (any issue workflow action)', false, false),
  ('approval.requested', 'APPROVAL_PENDING', ARRAY['entityLabel', 'requesterName']::TEXT[], ARRAY['entityLabel']::TEXT[], '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, 'approvers of the current step', true, false),
  ('approval.sla_reminder', 'APPROVAL_PENDING', ARRAY['entityLabel', 'requesterName']::TEXT[], ARRAY['entityLabel']::TEXT[], '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, 'pending approvers', false, false),
  ('approval.escalated', 'ESCALATION', ARRAY['entityLabel', 'requesterName']::TEXT[], ARRAY['entityLabel']::TEXT[], '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, 'added approvers', false, false),
  ('approval.decided', 'APPROVAL_DECIDED', ARRAY['entityLabel', 'status']::TEXT[], ARRAY['entityLabel', 'status']::TEXT[], '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, 'requester', false, false),
  ('approval.stuck', 'ESCALATION', ARRAY['entityLabel']::TEXT[], ARRAY['entityLabel']::TEXT[], '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, 'requester', false, false),
  ('attendance.late_check_in', 'LATE_CHECK_IN', ARRAY['userName', 'lateMinutes', 'date']::TEXT[], ARRAY['lateMinutes']::TEXT[], '{"route":"attendance","params":{"date":"date"}}'::jsonb, 'manager', false, false),
  ('attendance.auto_checkout', 'ATTENDANCE_ALERT', ARRAY['date', 'time']::TEXT[], ARRAY['date', 'time']::TEXT[], '{"route":"attendance","params":{"date":"date"}}'::jsonb, 'employee + manager', false, false),
  ('attendance.correction_requested', 'ATTENDANCE_CORRECTION', ARRAY['userName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"attendance","params":{"date":"date"}}'::jsonb, 'approver (no rule)', false, false),
  ('attendance.correction_decided', 'ATTENDANCE_CORRECTION', ARRAY['date', 'status']::TEXT[], ARRAY['date', 'status']::TEXT[], '{"route":"attendance","params":{"date":"date"}}'::jsonb, 'requester', false, false),
  ('leave.requested', 'LEAVE_REQUEST', ARRAY['userName', 'from', 'to', 'days']::TEXT[], ARRAY['from', 'to']::TEXT[], '{"route":"leave","params":{"id":"leaveRequestId"}}'::jsonb, 'approver (no rule)', false, false),
  ('leave.decided', 'LEAVE_REQUEST', ARRAY['from', 'to', 'status']::TEXT[], ARRAY['from', 'to', 'status']::TEXT[], '{"route":"leave","params":{"id":"leaveRequestId"}}'::jsonb, 'requester', false, false),
  ('leave.cancelled', 'LEAVE_REQUEST', ARRAY['userName', 'from', 'to']::TEXT[], ARRAY['from', 'to']::TEXT[], '{"route":"leave","params":{"id":"leaveRequestId"}}'::jsonb, 'manager', false, false),
  ('tracking.offline', 'EMPLOYEE_OFFLINE', ARRAY['userName', 'minutes']::TEXT[], ARRAY['minutes']::TEXT[], '{"route":"attendance","params":{"userId":"userId"}}'::jsonb, 'manager', false, false),
  ('tracking.gps_off', 'EMPLOYEE_OFFLINE', ARRAY['userName']::TEXT[], ARRAY[]::TEXT[], '{"route":"attendance","params":{"userId":"userId"}}'::jsonb, 'manager', false, false),
  ('tracking.mock_location', 'SECURITY_ALERT', ARRAY['userName']::TEXT[], ARRAY[]::TEXT[], '{"route":"attendance","params":{"userId":"userId"}}'::jsonb, 'manager', false, false),
  ('visit.missed', 'VISIT_MISSED', ARRAY['userName', 'customerName', 'date']::TEXT[], ARRAY['date']::TEXT[], '{"route":"visit","params":{"id":"visitId"}}'::jsonb, 'manager', false, false),
  ('visit.unplanned_pending', 'APPROVAL_PENDING', ARRAY['userName', 'customerName']::TEXT[], ARRAY[]::TEXT[], '{"route":"approvals","params":{"id":"requestId"}}'::jsonb, 'approver', false, false),
  ('task.assigned', 'TASK_ASSIGNED', ARRAY['title', 'dueAt', 'actorName']::TEXT[], ARRAY['dueAt']::TEXT[], '{"route":"tasks","params":{"id":"taskId"}}'::jsonb, 'assignee', false, false),
  ('task.submitted', 'TASK_UPDATE', ARRAY['title', 'userName']::TEXT[], ARRAY[]::TEXT[], '{"route":"tasks","params":{"id":"taskId"}}'::jsonb, 'creator', false, false),
  ('task.returned', 'TASK_UPDATE', ARRAY['title', 'comment']::TEXT[], ARRAY[]::TEXT[], '{"route":"tasks","params":{"id":"taskId"}}'::jsonb, 'assignee', false, false),
  ('task.closed', 'TASK_UPDATE', ARRAY['title']::TEXT[], ARRAY[]::TEXT[], '{"route":"tasks","params":{"id":"taskId"}}'::jsonb, 'assignee', false, false),
  ('task.cancelled', 'TASK_UPDATE', ARRAY['title']::TEXT[], ARRAY[]::TEXT[], '{"route":"tasks","params":{"id":"taskId"}}'::jsonb, 'assignee', false, false),
  ('task.overdue', 'TASK_OVERDUE', ARRAY['title', 'dueAt']::TEXT[], ARRAY['dueAt']::TEXT[], '{"route":"tasks","params":{"id":"taskId"}}'::jsonb, 'assignee + creator', false, false),
  ('expense.submitted', 'EXPENSE', ARRAY['userName', 'number', 'amount']::TEXT[], ARRAY['number']::TEXT[], '{"route":"expenses","params":{"id":"claimId"}}'::jsonb, 'approver (no rule)', false, false),
  ('expense.decided', 'EXPENSE', ARRAY['number', 'status']::TEXT[], ARRAY['number', 'status']::TEXT[], '{"route":"expenses","params":{"id":"claimId"}}'::jsonb, 'claimant', false, false),
  ('expense.returned', 'EXPENSE', ARRAY['number', 'comment']::TEXT[], ARRAY['number']::TEXT[], '{"route":"expenses","params":{"id":"claimId"}}'::jsonb, 'claimant', false, false),
  ('expense.paid', 'EXPENSE', ARRAY['number']::TEXT[], ARRAY['number']::TEXT[], '{"route":"expenses","params":{"id":"claimId"}}'::jsonb, 'claimant', false, false),
  ('workflow.notify', 'WORKFLOW_UPDATE', ARRAY['entityKey', 'action', 'state', 'title']::TEXT[], ARRAY[]::TEXT[], NULL, 'workflow notify side effect (OWNER / ACTOR / MANAGER); a configured template key in this catalogue is used instead', false, false),
  ('workflow.sla_breached', 'WORKFLOW_UPDATE', ARRAY['title', 'state']::TEXT[], ARRAY[]::TEXT[], NULL, 'record owner + manager', false, false),
  ('security.new_device_login', 'NEW_DEVICE_LOGIN', ARRAY['platform', 'model']::TEXT[], ARRAY['platform']::TEXT[], NULL, 'the user', false, true),
  ('security.alert', 'SECURITY_ALERT', ARRAY['reason']::TEXT[], ARRAY[]::TEXT[], NULL, 'the user (password reset, suspicious login, refresh-token reuse)', false, true),
  ('org.suspended', 'ORG_SUSPENDED', ARRAY['status']::TEXT[], ARRAY[]::TEXT[], NULL, 'organization admins', false, true),
  ('platform.app_update', 'APP_UPDATE', ARRAY['version', 'platform']::TEXT[], ARRAY['version']::TEXT[], NULL, 'everyone in the organization', false, false),
  ('platform.maintenance', 'MAINTENANCE', ARRAY['message']::TEXT[], ARRAY[]::TEXT[], NULL, 'everyone in the organization', false, true),
  ('notification.test', 'APP_UPDATE', ARRAY['userName', 'channel']::TEXT[], ARRAY['channel']::TEXT[], NULL, 'the admin who sent it (event replaced by the chosen one)', false, false)
ON CONFLICT ("template_key") DO NOTHING;
INSERT INTO "notification_templates" ("key", "channel", "locale", "subject", "body", "updated_at") VALUES
  ('exception.missed', 'IN_APP', 'en', 'Missed {{term.visit}}', '{{userName}} missed {{customerName}} on {{date}}', CURRENT_TIMESTAMP),
  ('exception.missed', 'PUSH', 'en', 'Missed {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.missed', 'IN_APP', 'hi', 'छूटी {{term.visit}}', '{{userName}} की {{customerName}} की {{term.visit}} {{date}} को छूट गई', CURRENT_TIMESTAMP),
  ('exception.missed', 'PUSH', 'hi', 'छूटी {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.missed', 'IN_APP', 'mr', 'चुकलेली {{term.visit}}', '{{userName}} यांची {{customerName}} येथील {{term.visit}} {{date}} रोजी चुकली', CURRENT_TIMESTAMP),
  ('exception.missed', 'PUSH', 'mr', 'चुकलेली {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.pending', 'IN_APP', 'en', 'Pending {{term.visits}}', '{{count}} planned {{term.visits}} from {{from}} to {{to}} are still open', CURRENT_TIMESTAMP),
  ('exception.pending', 'PUSH', 'en', 'Pending {{term.visits}}', '{{count}}', CURRENT_TIMESTAMP),
  ('exception.pending', 'IN_APP', 'hi', 'लंबित {{term.visit}}', '{{from}} से {{to}} तक की {{count}} योजनाबद्ध {{term.visit}} अभी बाकी हैं', CURRENT_TIMESTAMP),
  ('exception.pending', 'PUSH', 'hi', 'लंबित {{term.visit}}', '{{count}}', CURRENT_TIMESTAMP),
  ('exception.pending', 'IN_APP', 'mr', 'प्रलंबित {{term.visit}}', '{{from}} ते {{to}} मधील {{count}} नियोजित {{term.visit}} अजून बाकी आहेत', CURRENT_TIMESTAMP),
  ('exception.pending', 'PUSH', 'mr', 'प्रलंबित {{term.visit}}', '{{count}}', CURRENT_TIMESTAMP),
  ('exception.absence', 'IN_APP', 'en', 'Absence: work to replan', '{{userName}} is absent on {{date}}; planned work needs a decision', CURRENT_TIMESTAMP),
  ('exception.absence', 'PUSH', 'en', 'Absence: work to replan', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.absence', 'IN_APP', 'hi', 'अनुपस्थिति: काम फिर से योजना करें', '{{userName}} {{date}} को अनुपस्थित हैं; योजनाबद्ध काम पर निर्णय चाहिए', CURRENT_TIMESTAMP),
  ('exception.absence', 'PUSH', 'hi', 'अनुपस्थिति: काम फिर से योजना करें', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.absence', 'IN_APP', 'mr', 'गैरहजेरी: कामाचे पुन्हा नियोजन', '{{userName}} {{date}} रोजी गैरहजर आहेत; नियोजित कामावर निर्णय हवा', CURRENT_TIMESTAMP),
  ('exception.absence', 'PUSH', 'mr', 'गैरहजेरी: कामाचे पुन्हा नियोजन', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.present_no_visit', 'IN_APP', 'en', 'Present but no {{term.visit}}', '{{userName}} checked in on {{date}} but made no {{term.visit}}', CURRENT_TIMESTAMP),
  ('exception.present_no_visit', 'PUSH', 'en', 'Present but no {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.present_no_visit', 'IN_APP', 'hi', 'उपस्थित पर कोई {{term.visit}} नहीं', '{{userName}} ने {{date}} को चेक-इन किया पर कोई {{term.visit}} नहीं की', CURRENT_TIMESTAMP),
  ('exception.present_no_visit', 'PUSH', 'hi', 'उपस्थित पर कोई {{term.visit}} नहीं', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.present_no_visit', 'IN_APP', 'mr', 'हजर पण {{term.visit}} नाही', '{{userName}} यांनी {{date}} रोजी चेक-इन केले पण {{term.visit}} केली नाही', CURRENT_TIMESTAMP),
  ('exception.present_no_visit', 'PUSH', 'mr', 'हजर पण {{term.visit}} नाही', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.planned_move', 'IN_APP', 'en', 'Planned work moved', 'Planned work of {{userName}} on {{date}} was moved', CURRENT_TIMESTAMP),
  ('exception.planned_move', 'PUSH', 'en', 'Planned work moved', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.planned_move', 'IN_APP', 'hi', 'योजनाबद्ध काम बदला गया', '{{userName}} का {{date}} का काम बदला गया', CURRENT_TIMESTAMP),
  ('exception.planned_move', 'PUSH', 'hi', 'योजनाबद्ध काम बदला गया', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.planned_move', 'IN_APP', 'mr', 'नियोजित काम हलवले', '{{userName}} यांचे {{date}} चे काम हलवले', CURRENT_TIMESTAMP),
  ('exception.planned_move', 'PUSH', 'mr', 'नियोजित काम हलवले', '{{date}}', CURRENT_TIMESTAMP),
  ('exception.escalated', 'IN_APP', 'en', 'Exception escalated to you', 'An exception of {{userName}} was escalated to you. {{reason}}', CURRENT_TIMESTAMP),
  ('exception.escalated', 'PUSH', 'en', 'Exception escalated to you', '', CURRENT_TIMESTAMP),
  ('exception.escalated', 'IN_APP', 'hi', 'अपवाद आपको भेजा गया', '{{userName}} का अपवाद आपको भेजा गया। {{reason}}', CURRENT_TIMESTAMP),
  ('exception.escalated', 'PUSH', 'hi', 'अपवाद आपको भेजा गया', '', CURRENT_TIMESTAMP),
  ('exception.escalated', 'IN_APP', 'mr', 'अपवाद तुमच्याकडे पाठवला', '{{userName}} यांचा अपवाद तुमच्याकडे पाठवला. {{reason}}', CURRENT_TIMESTAMP),
  ('exception.escalated', 'PUSH', 'mr', 'अपवाद तुमच्याकडे पाठवला', '', CURRENT_TIMESTAMP),
  ('planning.reschedule', 'IN_APP', 'en', '{{term.visit}} rescheduled', '{{customerName}} is now planned on {{date}}', CURRENT_TIMESTAMP),
  ('planning.reschedule', 'PUSH', 'en', '{{term.visit}} rescheduled', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.reschedule', 'IN_APP', 'hi', '{{term.visit}} का दिन बदला', '{{customerName}} अब {{date}} को योजना में है', CURRENT_TIMESTAMP),
  ('planning.reschedule', 'PUSH', 'hi', '{{term.visit}} का दिन बदला', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.reschedule', 'IN_APP', 'mr', '{{term.visit}} चा दिवस बदलला', '{{customerName}} आता {{date}} रोजी नियोजित आहे', CURRENT_TIMESTAMP),
  ('planning.reschedule', 'PUSH', 'mr', '{{term.visit}} चा दिवस बदलला', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.reassign', 'IN_APP', 'en', '{{term.visit}} reassigned', '{{customerName}} on {{date}} was reassigned', CURRENT_TIMESTAMP),
  ('planning.reassign', 'PUSH', 'en', '{{term.visit}} reassigned', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.reassign', 'IN_APP', 'hi', '{{term.visit}} दूसरे को सौंपी', '{{date}} की {{customerName}} की {{term.visit}} दूसरे को सौंपी गई', CURRENT_TIMESTAMP),
  ('planning.reassign', 'PUSH', 'hi', '{{term.visit}} दूसरे को सौंपी', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.reassign', 'IN_APP', 'mr', '{{term.visit}} दुसऱ्याला सोपवली', '{{date}} ची {{customerName}} येथील {{term.visit}} दुसऱ्याला सोपवली', CURRENT_TIMESTAMP),
  ('planning.reassign', 'PUSH', 'mr', '{{term.visit}} दुसऱ्याला सोपवली', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.carry_forward', 'IN_APP', 'en', 'Work carried forward', 'Pending work was carried forward to {{date}} {{customerName}}', CURRENT_TIMESTAMP),
  ('planning.carry_forward', 'PUSH', 'en', 'Work carried forward', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.carry_forward', 'IN_APP', 'hi', 'काम आगे बढ़ाया गया', 'लंबित काम {{date}} तक आगे बढ़ाया गया {{customerName}}', CURRENT_TIMESTAMP),
  ('planning.carry_forward', 'PUSH', 'hi', 'काम आगे बढ़ाया गया', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.carry_forward', 'IN_APP', 'mr', 'काम पुढे नेले', 'प्रलंबित काम {{date}} पर्यंत पुढे नेले {{customerName}}', CURRENT_TIMESTAMP),
  ('planning.carry_forward', 'PUSH', 'mr', 'काम पुढे नेले', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.absence_replanning', 'IN_APP', 'en', 'Your planned work was replanned', 'Planned work from {{from}} to {{to}} was replanned during your absence', CURRENT_TIMESTAMP),
  ('planning.absence_replanning', 'PUSH', 'en', 'Your planned work was replanned', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('planning.absence_replanning', 'IN_APP', 'hi', 'आपका योजनाबद्ध काम बदला गया', 'आपकी अनुपस्थिति ({{from}}–{{to}}) में योजनाबद्ध काम बदला गया', CURRENT_TIMESTAMP),
  ('planning.absence_replanning', 'PUSH', 'hi', 'आपका योजनाबद्ध काम बदला गया', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('planning.absence_replanning', 'IN_APP', 'mr', 'तुमचे नियोजित काम बदलले', 'तुमच्या गैरहजेरीत ({{from}}–{{to}}) नियोजित काम बदलले', CURRENT_TIMESTAMP),
  ('planning.absence_replanning', 'PUSH', 'mr', 'तुमचे नियोजित काम बदलले', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('planning.no_check_in', 'IN_APP', 'en', 'No check-in yet', '{{userName}} has not checked in on {{date}}; planned work needs a decision', CURRENT_TIMESTAMP),
  ('planning.no_check_in', 'PUSH', 'en', 'No check-in yet', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.no_check_in', 'IN_APP', 'hi', 'अभी तक चेक-इन नहीं', '{{userName}} ने {{date}} को चेक-इन नहीं किया; योजनाबद्ध काम पर निर्णय चाहिए', CURRENT_TIMESTAMP),
  ('planning.no_check_in', 'PUSH', 'hi', 'अभी तक चेक-इन नहीं', '{{date}}', CURRENT_TIMESTAMP),
  ('planning.no_check_in', 'IN_APP', 'mr', 'अजून चेक-इन नाही', '{{userName}} यांनी {{date}} रोजी चेक-इन केले नाही; नियोजित कामावर निर्णय हवा', CURRENT_TIMESTAMP),
  ('planning.no_check_in', 'PUSH', 'mr', 'अजून चेक-इन नाही', '{{date}}', CURRENT_TIMESTAMP),
  ('issue.raised', 'IN_APP', 'en', 'New issue', '{{userName}} raised: {{title}}', CURRENT_TIMESTAMP),
  ('issue.raised', 'PUSH', 'en', 'New issue', '', CURRENT_TIMESTAMP),
  ('issue.raised', 'IN_APP', 'hi', 'नई समस्या', '{{userName}} ने उठाई: {{title}}', CURRENT_TIMESTAMP),
  ('issue.raised', 'PUSH', 'hi', 'नई समस्या', '', CURRENT_TIMESTAMP),
  ('issue.raised', 'IN_APP', 'mr', 'नवीन अडचण', '{{userName}} यांनी मांडली: {{title}}', CURRENT_TIMESTAMP),
  ('issue.raised', 'PUSH', 'mr', 'नवीन अडचण', '', CURRENT_TIMESTAMP),
  ('issue.comment', 'IN_APP', 'en', 'New comment', '{{actorName}} commented on {{title}}', CURRENT_TIMESTAMP),
  ('issue.comment', 'PUSH', 'en', 'New comment', '', CURRENT_TIMESTAMP),
  ('issue.comment', 'IN_APP', 'hi', 'नई टिप्पणी', '{{actorName}} ने {{title}} पर टिप्पणी की', CURRENT_TIMESTAMP),
  ('issue.comment', 'PUSH', 'hi', 'नई टिप्पणी', '', CURRENT_TIMESTAMP),
  ('issue.comment', 'IN_APP', 'mr', 'नवीन टिप्पणी', '{{actorName}} यांनी {{title}} वर टिप्पणी केली', CURRENT_TIMESTAMP),
  ('issue.comment', 'PUSH', 'mr', 'नवीन टिप्पणी', '', CURRENT_TIMESTAMP),
  ('issue.escalated', 'IN_APP', 'en', 'Issue escalated', '{{title}} was escalated', CURRENT_TIMESTAMP),
  ('issue.escalated', 'PUSH', 'en', 'Issue escalated', '', CURRENT_TIMESTAMP),
  ('issue.escalated', 'IN_APP', 'hi', 'समस्या आगे भेजी गई', '{{title}} आगे भेजी गई', CURRENT_TIMESTAMP),
  ('issue.escalated', 'PUSH', 'hi', 'समस्या आगे भेजी गई', '', CURRENT_TIMESTAMP),
  ('issue.escalated', 'IN_APP', 'mr', 'अडचण वरिष्ठांकडे पाठवली', '{{title}} वरिष्ठांकडे पाठवली', CURRENT_TIMESTAMP),
  ('issue.escalated', 'PUSH', 'mr', 'अडचण वरिष्ठांकडे पाठवली', '', CURRENT_TIMESTAMP),
  ('issue.sla_reminder', 'IN_APP', 'en', 'Issue waiting', '{{title}} is waiting for your response', CURRENT_TIMESTAMP),
  ('issue.sla_reminder', 'PUSH', 'en', 'Issue waiting', '', CURRENT_TIMESTAMP),
  ('issue.sla_reminder', 'IN_APP', 'hi', 'समस्या प्रतीक्षा में', '{{title}} आपके उत्तर की प्रतीक्षा में है', CURRENT_TIMESTAMP),
  ('issue.sla_reminder', 'PUSH', 'hi', 'समस्या प्रतीक्षा में', '', CURRENT_TIMESTAMP),
  ('issue.sla_reminder', 'IN_APP', 'mr', 'अडचण प्रतीक्षेत', '{{title}} तुमच्या उत्तराच्या प्रतीक्षेत आहे', CURRENT_TIMESTAMP),
  ('issue.sla_reminder', 'PUSH', 'mr', 'अडचण प्रतीक्षेत', '', CURRENT_TIMESTAMP),
  ('issue.transition', 'IN_APP', 'en', 'Issue updated', '{{title}}: {{action}}', CURRENT_TIMESTAMP),
  ('issue.transition', 'PUSH', 'en', 'Issue updated', '', CURRENT_TIMESTAMP),
  ('issue.transition', 'IN_APP', 'hi', 'समस्या अपडेट', '{{title}}: {{action}}', CURRENT_TIMESTAMP),
  ('issue.transition', 'PUSH', 'hi', 'समस्या अपडेट', '', CURRENT_TIMESTAMP),
  ('issue.transition', 'IN_APP', 'mr', 'अडचण अद्ययावत', '{{title}}: {{action}}', CURRENT_TIMESTAMP),
  ('issue.transition', 'PUSH', 'mr', 'अडचण अद्ययावत', '', CURRENT_TIMESTAMP),
  ('approval.requested', 'IN_APP', 'en', 'Approval needed', '{{requesterName}} sent a {{entityLabel}} for your approval', CURRENT_TIMESTAMP),
  ('approval.requested', 'PUSH', 'en', 'Approval needed', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.requested', 'IN_APP', 'hi', 'अनुमोदन चाहिए', '{{requesterName}} ने {{entityLabel}} आपके अनुमोदन के लिए भेजा', CURRENT_TIMESTAMP),
  ('approval.requested', 'PUSH', 'hi', 'अनुमोदन चाहिए', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.requested', 'IN_APP', 'mr', 'मंजुरी हवी', '{{requesterName}} यांनी {{entityLabel}} तुमच्या मंजुरीसाठी पाठवले', CURRENT_TIMESTAMP),
  ('approval.requested', 'PUSH', 'mr', 'मंजुरी हवी', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.sla_reminder', 'IN_APP', 'en', 'Approval waiting', '{{entityLabel}} from {{requesterName}} is still waiting for you', CURRENT_TIMESTAMP),
  ('approval.sla_reminder', 'PUSH', 'en', 'Approval waiting', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.sla_reminder', 'IN_APP', 'hi', 'अनुमोदन प्रतीक्षा में', '{{requesterName}} का {{entityLabel}} अभी भी आपकी प्रतीक्षा में है', CURRENT_TIMESTAMP),
  ('approval.sla_reminder', 'PUSH', 'hi', 'अनुमोदन प्रतीक्षा में', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.sla_reminder', 'IN_APP', 'mr', 'मंजुरी प्रतीक्षेत', '{{requesterName}} यांचे {{entityLabel}} अजून तुमच्या प्रतीक्षेत आहे', CURRENT_TIMESTAMP),
  ('approval.sla_reminder', 'PUSH', 'mr', 'मंजुरी प्रतीक्षेत', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.escalated', 'IN_APP', 'en', 'Approval escalated to you', '{{entityLabel}} from {{requesterName}} was escalated to you', CURRENT_TIMESTAMP),
  ('approval.escalated', 'PUSH', 'en', 'Approval escalated to you', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.escalated', 'IN_APP', 'hi', 'अनुमोदन आपको भेजा गया', '{{requesterName}} का {{entityLabel}} आपको भेजा गया', CURRENT_TIMESTAMP),
  ('approval.escalated', 'PUSH', 'hi', 'अनुमोदन आपको भेजा गया', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.escalated', 'IN_APP', 'mr', 'मंजुरी तुमच्याकडे पाठवली', '{{requesterName}} यांचे {{entityLabel}} तुमच्याकडे पाठवले', CURRENT_TIMESTAMP),
  ('approval.escalated', 'PUSH', 'mr', 'मंजुरी तुमच्याकडे पाठवली', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'IN_APP', 'en', 'Your request was decided', '{{entityLabel}}: {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'PUSH', 'en', 'Your request was decided', '{{entityLabel}} · {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'IN_APP', 'hi', 'आपके अनुरोध पर निर्णय हुआ', '{{entityLabel}}: {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'PUSH', 'hi', 'आपके अनुरोध पर निर्णय हुआ', '{{entityLabel}} · {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'IN_APP', 'mr', 'तुमच्या विनंतीवर निर्णय झाला', '{{entityLabel}}: {{status}}', CURRENT_TIMESTAMP),
  ('approval.decided', 'PUSH', 'mr', 'तुमच्या विनंतीवर निर्णय झाला', '{{entityLabel}} · {{status}}', CURRENT_TIMESTAMP),
  ('approval.stuck', 'IN_APP', 'en', 'Approval has no approver', '{{entityLabel}} could not find an approver; your administrator was told', CURRENT_TIMESTAMP),
  ('approval.stuck', 'PUSH', 'en', 'Approval has no approver', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.stuck', 'IN_APP', 'hi', 'अनुमोदन के लिए कोई अनुमोदक नहीं', '{{entityLabel}} के लिए अनुमोदक नहीं मिला; प्रशासक को बताया गया', CURRENT_TIMESTAMP),
  ('approval.stuck', 'PUSH', 'hi', 'अनुमोदन के लिए कोई अनुमोदक नहीं', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('approval.stuck', 'IN_APP', 'mr', 'मंजुरीसाठी कोणी मंजूरकर्ता नाही', '{{entityLabel}} साठी मंजूरकर्ता मिळाला नाही; प्रशासकाला कळवले', CURRENT_TIMESTAMP),
  ('approval.stuck', 'PUSH', 'mr', 'मंजुरीसाठी कोणी मंजूरकर्ता नाही', '{{entityLabel}}', CURRENT_TIMESTAMP),
  ('attendance.late_check_in', 'IN_APP', 'en', 'Late check-in', '{{userName}} checked in {{lateMinutes}} min late on {{date}}', CURRENT_TIMESTAMP),
  ('attendance.late_check_in', 'PUSH', 'en', 'Late check-in', '{{lateMinutes}}', CURRENT_TIMESTAMP),
  ('attendance.late_check_in', 'IN_APP', 'hi', 'देर से चेक-इन', '{{userName}} ने {{date}} को {{lateMinutes}} मिनट देर से चेक-इन किया', CURRENT_TIMESTAMP),
  ('attendance.late_check_in', 'PUSH', 'hi', 'देर से चेक-इन', '{{lateMinutes}}', CURRENT_TIMESTAMP),
  ('attendance.late_check_in', 'IN_APP', 'mr', 'उशिरा चेक-इन', '{{userName}} यांनी {{date}} रोजी {{lateMinutes}} मिनिटे उशिरा चेक-इन केले', CURRENT_TIMESTAMP),
  ('attendance.late_check_in', 'PUSH', 'mr', 'उशिरा चेक-इन', '{{lateMinutes}}', CURRENT_TIMESTAMP),
  ('attendance.auto_checkout', 'IN_APP', 'en', 'Automatic check-out', 'You were checked out automatically at {{time}} on {{date}}', CURRENT_TIMESTAMP),
  ('attendance.auto_checkout', 'PUSH', 'en', 'Automatic check-out', '{{date}} · {{time}}', CURRENT_TIMESTAMP),
  ('attendance.auto_checkout', 'IN_APP', 'hi', 'स्वचालित चेक-आउट', '{{date}} को {{time}} बजे आपका स्वचालित चेक-आउट हुआ', CURRENT_TIMESTAMP),
  ('attendance.auto_checkout', 'PUSH', 'hi', 'स्वचालित चेक-आउट', '{{date}} · {{time}}', CURRENT_TIMESTAMP),
  ('attendance.auto_checkout', 'IN_APP', 'mr', 'स्वयंचलित चेक-आउट', '{{date}} रोजी {{time}} वाजता तुमचे स्वयंचलित चेक-आउट झाले', CURRENT_TIMESTAMP),
  ('attendance.auto_checkout', 'PUSH', 'mr', 'स्वयंचलित चेक-आउट', '{{date}} · {{time}}', CURRENT_TIMESTAMP),
  ('attendance.correction_requested', 'IN_APP', 'en', 'Attendance correction request', '{{userName}} asked to correct attendance of {{date}}', CURRENT_TIMESTAMP),
  ('attendance.correction_requested', 'PUSH', 'en', 'Attendance correction request', '{{date}}', CURRENT_TIMESTAMP),
  ('attendance.correction_requested', 'IN_APP', 'hi', 'उपस्थिति सुधार अनुरोध', '{{userName}} ने {{date}} की उपस्थिति सुधारने को कहा', CURRENT_TIMESTAMP),
  ('attendance.correction_requested', 'PUSH', 'hi', 'उपस्थिति सुधार अनुरोध', '{{date}}', CURRENT_TIMESTAMP),
  ('attendance.correction_requested', 'IN_APP', 'mr', 'उपस्थिती दुरुस्ती विनंती', '{{userName}} यांनी {{date}} ची उपस्थिती दुरुस्त करण्याची विनंती केली', CURRENT_TIMESTAMP),
  ('attendance.correction_requested', 'PUSH', 'mr', 'उपस्थिती दुरुस्ती विनंती', '{{date}}', CURRENT_TIMESTAMP),
  ('attendance.correction_decided', 'IN_APP', 'en', 'Attendance correction decided', 'Your correction for {{date}}: {{status}}', CURRENT_TIMESTAMP),
  ('attendance.correction_decided', 'PUSH', 'en', 'Attendance correction decided', '{{date}} · {{status}}', CURRENT_TIMESTAMP),
  ('attendance.correction_decided', 'IN_APP', 'hi', 'उपस्थिति सुधार पर निर्णय', '{{date}} के सुधार पर निर्णय: {{status}}', CURRENT_TIMESTAMP),
  ('attendance.correction_decided', 'PUSH', 'hi', 'उपस्थिति सुधार पर निर्णय', '{{date}} · {{status}}', CURRENT_TIMESTAMP),
  ('attendance.correction_decided', 'IN_APP', 'mr', 'उपस्थिती दुरुस्तीवर निर्णय', '{{date}} च्या दुरुस्तीवर निर्णय: {{status}}', CURRENT_TIMESTAMP),
  ('attendance.correction_decided', 'PUSH', 'mr', 'उपस्थिती दुरुस्तीवर निर्णय', '{{date}} · {{status}}', CURRENT_TIMESTAMP),
  ('leave.requested', 'IN_APP', 'en', 'Leave request', '{{userName}} asked for leave {{from}} – {{to}} ({{days}} days)', CURRENT_TIMESTAMP),
  ('leave.requested', 'PUSH', 'en', 'Leave request', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('leave.requested', 'IN_APP', 'hi', 'छुट्टी अनुरोध', '{{userName}} ने {{from}} – {{to}} ({{days}} दिन) छुट्टी मांगी', CURRENT_TIMESTAMP),
  ('leave.requested', 'PUSH', 'hi', 'छुट्टी अनुरोध', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('leave.requested', 'IN_APP', 'mr', 'रजा विनंती', '{{userName}} यांनी {{from}} – {{to}} ({{days}} दिवस) रजा मागितली', CURRENT_TIMESTAMP),
  ('leave.requested', 'PUSH', 'mr', 'रजा विनंती', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'IN_APP', 'en', 'Leave decided', 'Your leave {{from}} – {{to}}: {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'PUSH', 'en', 'Leave decided', '{{from}} · {{to}} · {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'IN_APP', 'hi', 'छुट्टी पर निर्णय', 'आपकी छुट्टी {{from}} – {{to}}: {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'PUSH', 'hi', 'छुट्टी पर निर्णय', '{{from}} · {{to}} · {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'IN_APP', 'mr', 'रजेवर निर्णय', 'तुमची रजा {{from}} – {{to}}: {{status}}', CURRENT_TIMESTAMP),
  ('leave.decided', 'PUSH', 'mr', 'रजेवर निर्णय', '{{from}} · {{to}} · {{status}}', CURRENT_TIMESTAMP),
  ('leave.cancelled', 'IN_APP', 'en', 'Leave cancelled', 'Leave {{from}} – {{to}} of {{userName}} was cancelled', CURRENT_TIMESTAMP),
  ('leave.cancelled', 'PUSH', 'en', 'Leave cancelled', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('leave.cancelled', 'IN_APP', 'hi', 'छुट्टी रद्द', '{{userName}} की {{from}} – {{to}} की छुट्टी रद्द हुई', CURRENT_TIMESTAMP),
  ('leave.cancelled', 'PUSH', 'hi', 'छुट्टी रद्द', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('leave.cancelled', 'IN_APP', 'mr', 'रजा रद्द', '{{userName}} यांची {{from}} – {{to}} रजा रद्द झाली', CURRENT_TIMESTAMP),
  ('leave.cancelled', 'PUSH', 'mr', 'रजा रद्द', '{{from}} · {{to}}', CURRENT_TIMESTAMP),
  ('tracking.offline', 'IN_APP', 'en', 'Employee offline', 'No location from {{userName}} for {{minutes}} min during work', CURRENT_TIMESTAMP),
  ('tracking.offline', 'PUSH', 'en', 'Employee offline', '{{minutes}}', CURRENT_TIMESTAMP),
  ('tracking.offline', 'IN_APP', 'hi', 'कर्मचारी ऑफ़लाइन', 'काम के दौरान {{minutes}} मिनट से {{userName}} की लोकेशन नहीं मिली', CURRENT_TIMESTAMP),
  ('tracking.offline', 'PUSH', 'hi', 'कर्मचारी ऑफ़लाइन', '{{minutes}}', CURRENT_TIMESTAMP),
  ('tracking.offline', 'IN_APP', 'mr', 'कर्मचारी ऑफलाइन', 'कामाच्या वेळेत {{minutes}} मिनिटे {{userName}} यांचे स्थान मिळाले नाही', CURRENT_TIMESTAMP),
  ('tracking.offline', 'PUSH', 'mr', 'कर्मचारी ऑफलाइन', '{{minutes}}', CURRENT_TIMESTAMP),
  ('tracking.gps_off', 'IN_APP', 'en', 'Location turned off', '{{userName}} turned off location permission during work', CURRENT_TIMESTAMP),
  ('tracking.gps_off', 'PUSH', 'en', 'Location turned off', '', CURRENT_TIMESTAMP),
  ('tracking.gps_off', 'IN_APP', 'hi', 'लोकेशन बंद', '{{userName}} ने काम के दौरान लोकेशन अनुमति बंद की', CURRENT_TIMESTAMP),
  ('tracking.gps_off', 'PUSH', 'hi', 'लोकेशन बंद', '', CURRENT_TIMESTAMP),
  ('tracking.gps_off', 'IN_APP', 'mr', 'स्थान बंद', '{{userName}} यांनी कामाच्या वेळेत स्थान परवानगी बंद केली', CURRENT_TIMESTAMP),
  ('tracking.gps_off', 'PUSH', 'mr', 'स्थान बंद', '', CURRENT_TIMESTAMP),
  ('tracking.mock_location', 'IN_APP', 'en', 'Mock location detected', 'A mock location was detected for {{userName}}', CURRENT_TIMESTAMP),
  ('tracking.mock_location', 'PUSH', 'en', 'Mock location detected', '', CURRENT_TIMESTAMP),
  ('tracking.mock_location', 'IN_APP', 'hi', 'नकली लोकेशन मिली', '{{userName}} के लिए नकली लोकेशन मिली', CURRENT_TIMESTAMP),
  ('tracking.mock_location', 'PUSH', 'hi', 'नकली लोकेशन मिली', '', CURRENT_TIMESTAMP),
  ('tracking.mock_location', 'IN_APP', 'mr', 'बनावट स्थान आढळले', '{{userName}} यांच्यासाठी बनावट स्थान आढळले', CURRENT_TIMESTAMP),
  ('tracking.mock_location', 'PUSH', 'mr', 'बनावट स्थान आढळले', '', CURRENT_TIMESTAMP),
  ('visit.missed', 'IN_APP', 'en', 'Missed {{term.visit}}', '{{userName}} missed {{customerName}} on {{date}}', CURRENT_TIMESTAMP),
  ('visit.missed', 'PUSH', 'en', 'Missed {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('visit.missed', 'IN_APP', 'hi', 'छूटी {{term.visit}}', '{{userName}} की {{customerName}} की {{term.visit}} {{date}} को छूटी', CURRENT_TIMESTAMP),
  ('visit.missed', 'PUSH', 'hi', 'छूटी {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('visit.missed', 'IN_APP', 'mr', 'चुकलेली {{term.visit}}', '{{userName}} यांची {{customerName}} येथील {{term.visit}} {{date}} रोजी चुकली', CURRENT_TIMESTAMP),
  ('visit.missed', 'PUSH', 'mr', 'चुकलेली {{term.visit}}', '{{date}}', CURRENT_TIMESTAMP),
  ('visit.unplanned_pending', 'IN_APP', 'en', 'Unplanned {{term.visit}} to approve', '{{userName}} made an unplanned {{term.visit}} to {{customerName}}', CURRENT_TIMESTAMP),
  ('visit.unplanned_pending', 'PUSH', 'en', 'Unplanned {{term.visit}} to approve', '', CURRENT_TIMESTAMP),
  ('visit.unplanned_pending', 'IN_APP', 'hi', 'अनियोजित {{term.visit}} अनुमोदन हेतु', '{{userName}} ने {{customerName}} पर अनियोजित {{term.visit}} की', CURRENT_TIMESTAMP),
  ('visit.unplanned_pending', 'PUSH', 'hi', 'अनियोजित {{term.visit}} अनुमोदन हेतु', '', CURRENT_TIMESTAMP),
  ('visit.unplanned_pending', 'IN_APP', 'mr', 'अनियोजित {{term.visit}} मंजुरीसाठी', '{{userName}} यांनी {{customerName}} येथे अनियोजित {{term.visit}} केली', CURRENT_TIMESTAMP),
  ('visit.unplanned_pending', 'PUSH', 'mr', 'अनियोजित {{term.visit}} मंजुरीसाठी', '', CURRENT_TIMESTAMP),
  ('task.assigned', 'IN_APP', 'en', 'New task', '{{actorName}} assigned you: {{title}} (due {{dueAt}})', CURRENT_TIMESTAMP),
  ('task.assigned', 'PUSH', 'en', 'New task', '{{dueAt}}', CURRENT_TIMESTAMP),
  ('task.assigned', 'IN_APP', 'hi', 'नया कार्य', '{{actorName}} ने आपको सौंपा: {{title}} ({{dueAt}} तक)', CURRENT_TIMESTAMP),
  ('task.assigned', 'PUSH', 'hi', 'नया कार्य', '{{dueAt}}', CURRENT_TIMESTAMP),
  ('task.assigned', 'IN_APP', 'mr', 'नवीन काम', '{{actorName}} यांनी तुम्हाला सोपवले: {{title}} ({{dueAt}} पर्यंत)', CURRENT_TIMESTAMP),
  ('task.assigned', 'PUSH', 'mr', 'नवीन काम', '{{dueAt}}', CURRENT_TIMESTAMP),
  ('task.submitted', 'IN_APP', 'en', 'Task submitted', '{{userName}} submitted: {{title}}', CURRENT_TIMESTAMP),
  ('task.submitted', 'PUSH', 'en', 'Task submitted', '', CURRENT_TIMESTAMP),
  ('task.submitted', 'IN_APP', 'hi', 'कार्य जमा', '{{userName}} ने जमा किया: {{title}}', CURRENT_TIMESTAMP),
  ('task.submitted', 'PUSH', 'hi', 'कार्य जमा', '', CURRENT_TIMESTAMP),
  ('task.submitted', 'IN_APP', 'mr', 'काम सादर', '{{userName}} यांनी सादर केले: {{title}}', CURRENT_TIMESTAMP),
  ('task.submitted', 'PUSH', 'mr', 'काम सादर', '', CURRENT_TIMESTAMP),
  ('task.returned', 'IN_APP', 'en', 'Task returned', '{{title}} was returned: {{comment}}', CURRENT_TIMESTAMP),
  ('task.returned', 'PUSH', 'en', 'Task returned', '', CURRENT_TIMESTAMP),
  ('task.returned', 'IN_APP', 'hi', 'कार्य वापस भेजा', '{{title}} वापस भेजा गया: {{comment}}', CURRENT_TIMESTAMP),
  ('task.returned', 'PUSH', 'hi', 'कार्य वापस भेजा', '', CURRENT_TIMESTAMP),
  ('task.returned', 'IN_APP', 'mr', 'काम परत पाठवले', '{{title}} परत पाठवले: {{comment}}', CURRENT_TIMESTAMP),
  ('task.returned', 'PUSH', 'mr', 'काम परत पाठवले', '', CURRENT_TIMESTAMP),
  ('task.closed', 'IN_APP', 'en', 'Task closed', '{{title}} was closed', CURRENT_TIMESTAMP),
  ('task.closed', 'PUSH', 'en', 'Task closed', '', CURRENT_TIMESTAMP),
  ('task.closed', 'IN_APP', 'hi', 'कार्य बंद', '{{title}} बंद किया गया', CURRENT_TIMESTAMP),
  ('task.closed', 'PUSH', 'hi', 'कार्य बंद', '', CURRENT_TIMESTAMP),
  ('task.closed', 'IN_APP', 'mr', 'काम बंद', '{{title}} बंद केले', CURRENT_TIMESTAMP),
  ('task.closed', 'PUSH', 'mr', 'काम बंद', '', CURRENT_TIMESTAMP),
  ('task.cancelled', 'IN_APP', 'en', 'Task cancelled', '{{title}} was cancelled', CURRENT_TIMESTAMP),
  ('task.cancelled', 'PUSH', 'en', 'Task cancelled', '', CURRENT_TIMESTAMP),
  ('task.cancelled', 'IN_APP', 'hi', 'कार्य रद्द', '{{title}} रद्द किया गया', CURRENT_TIMESTAMP),
  ('task.cancelled', 'PUSH', 'hi', 'कार्य रद्द', '', CURRENT_TIMESTAMP),
  ('task.cancelled', 'IN_APP', 'mr', 'काम रद्द', '{{title}} रद्द केले', CURRENT_TIMESTAMP),
  ('task.cancelled', 'PUSH', 'mr', 'काम रद्द', '', CURRENT_TIMESTAMP),
  ('task.overdue', 'IN_APP', 'en', 'Task overdue', '{{title}} was due {{dueAt}}', CURRENT_TIMESTAMP),
  ('task.overdue', 'PUSH', 'en', 'Task overdue', '{{dueAt}}', CURRENT_TIMESTAMP),
  ('task.overdue', 'IN_APP', 'hi', 'कार्य विलंबित', '{{title}} की समय-सीमा {{dueAt}} थी', CURRENT_TIMESTAMP),
  ('task.overdue', 'PUSH', 'hi', 'कार्य विलंबित', '{{dueAt}}', CURRENT_TIMESTAMP),
  ('task.overdue', 'IN_APP', 'mr', 'काम थकीत', '{{title}} ची मुदत {{dueAt}} होती', CURRENT_TIMESTAMP),
  ('task.overdue', 'PUSH', 'mr', 'काम थकीत', '{{dueAt}}', CURRENT_TIMESTAMP),
  ('expense.submitted', 'IN_APP', 'en', 'Expense claim submitted', '{{userName}} submitted claim {{number}} ({{amount}})', CURRENT_TIMESTAMP),
  ('expense.submitted', 'PUSH', 'en', 'Expense claim submitted', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.submitted', 'IN_APP', 'hi', 'खर्च दावा जमा', '{{userName}} ने दावा {{number}} ({{amount}}) जमा किया', CURRENT_TIMESTAMP),
  ('expense.submitted', 'PUSH', 'hi', 'खर्च दावा जमा', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.submitted', 'IN_APP', 'mr', 'खर्च दावा सादर', '{{userName}} यांनी दावा {{number}} ({{amount}}) सादर केला', CURRENT_TIMESTAMP),
  ('expense.submitted', 'PUSH', 'mr', 'खर्च दावा सादर', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'IN_APP', 'en', 'Expense claim decided', 'Claim {{number}}: {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'PUSH', 'en', 'Expense claim decided', '{{number}} · {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'IN_APP', 'hi', 'खर्च दावे पर निर्णय', 'दावा {{number}}: {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'PUSH', 'hi', 'खर्च दावे पर निर्णय', '{{number}} · {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'IN_APP', 'mr', 'खर्च दाव्यावर निर्णय', 'दावा {{number}}: {{status}}', CURRENT_TIMESTAMP),
  ('expense.decided', 'PUSH', 'mr', 'खर्च दाव्यावर निर्णय', '{{number}} · {{status}}', CURRENT_TIMESTAMP),
  ('expense.returned', 'IN_APP', 'en', 'Expense claim returned', 'Claim {{number}} was returned: {{comment}}', CURRENT_TIMESTAMP),
  ('expense.returned', 'PUSH', 'en', 'Expense claim returned', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.returned', 'IN_APP', 'hi', 'खर्च दावा वापस भेजा', 'दावा {{number}} वापस भेजा गया: {{comment}}', CURRENT_TIMESTAMP),
  ('expense.returned', 'PUSH', 'hi', 'खर्च दावा वापस भेजा', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.returned', 'IN_APP', 'mr', 'खर्च दावा परत पाठवला', 'दावा {{number}} परत पाठवला: {{comment}}', CURRENT_TIMESTAMP),
  ('expense.returned', 'PUSH', 'mr', 'खर्च दावा परत पाठवला', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.paid', 'IN_APP', 'en', 'Expense claim paid', 'Claim {{number}} was marked paid', CURRENT_TIMESTAMP),
  ('expense.paid', 'PUSH', 'en', 'Expense claim paid', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.paid', 'IN_APP', 'hi', 'खर्च दावा भुगतान', 'दावा {{number}} का भुगतान हुआ', CURRENT_TIMESTAMP),
  ('expense.paid', 'PUSH', 'hi', 'खर्च दावा भुगतान', '{{number}}', CURRENT_TIMESTAMP),
  ('expense.paid', 'IN_APP', 'mr', 'खर्च दावा अदा', 'दावा {{number}} अदा केला', CURRENT_TIMESTAMP),
  ('expense.paid', 'PUSH', 'mr', 'खर्च दावा अदा', '{{number}}', CURRENT_TIMESTAMP),
  ('workflow.notify', 'IN_APP', 'en', 'Record updated', '{{title}}: {{action}} → {{state}}', CURRENT_TIMESTAMP),
  ('workflow.notify', 'PUSH', 'en', 'Record updated', '', CURRENT_TIMESTAMP),
  ('workflow.notify', 'IN_APP', 'hi', 'रिकॉर्ड अपडेट', '{{title}}: {{action}} → {{state}}', CURRENT_TIMESTAMP),
  ('workflow.notify', 'PUSH', 'hi', 'रिकॉर्ड अपडेट', '', CURRENT_TIMESTAMP),
  ('workflow.notify', 'IN_APP', 'mr', 'नोंद अद्ययावत', '{{title}}: {{action}} → {{state}}', CURRENT_TIMESTAMP),
  ('workflow.notify', 'PUSH', 'mr', 'नोंद अद्ययावत', '', CURRENT_TIMESTAMP),
  ('workflow.sla_breached', 'IN_APP', 'en', 'Time limit passed', '{{title}} has been in {{state}} longer than allowed', CURRENT_TIMESTAMP),
  ('workflow.sla_breached', 'PUSH', 'en', 'Time limit passed', '', CURRENT_TIMESTAMP),
  ('workflow.sla_breached', 'IN_APP', 'hi', 'समय-सीमा पार', '{{title}} अनुमत समय से अधिक {{state}} में है', CURRENT_TIMESTAMP),
  ('workflow.sla_breached', 'PUSH', 'hi', 'समय-सीमा पार', '', CURRENT_TIMESTAMP),
  ('workflow.sla_breached', 'IN_APP', 'mr', 'मुदत संपली', '{{title}} परवानगीपेक्षा जास्त वेळ {{state}} मध्ये आहे', CURRENT_TIMESTAMP),
  ('workflow.sla_breached', 'PUSH', 'mr', 'मुदत संपली', '', CURRENT_TIMESTAMP),
  ('security.new_device_login', 'IN_APP', 'en', 'New device sign-in', 'Your account was used on a new {{platform}} device {{model}}', CURRENT_TIMESTAMP),
  ('security.new_device_login', 'PUSH', 'en', 'New device sign-in', '{{platform}}', CURRENT_TIMESTAMP),
  ('security.new_device_login', 'IN_APP', 'hi', 'नए डिवाइस से लॉगिन', 'आपका खाता नए {{platform}} डिवाइस {{model}} पर उपयोग हुआ', CURRENT_TIMESTAMP),
  ('security.new_device_login', 'PUSH', 'hi', 'नए डिवाइस से लॉगिन', '{{platform}}', CURRENT_TIMESTAMP),
  ('security.new_device_login', 'IN_APP', 'mr', 'नवीन डिव्हाइसवरून लॉगिन', 'तुमचे खाते नवीन {{platform}} डिव्हाइस {{model}} वर वापरले गेले', CURRENT_TIMESTAMP),
  ('security.new_device_login', 'PUSH', 'mr', 'नवीन डिव्हाइसवरून लॉगिन', '{{platform}}', CURRENT_TIMESTAMP),
  ('security.alert', 'IN_APP', 'en', 'Security alert', 'Unusual activity on your account: {{reason}}', CURRENT_TIMESTAMP),
  ('security.alert', 'PUSH', 'en', 'Security alert', '', CURRENT_TIMESTAMP),
  ('security.alert', 'IN_APP', 'hi', 'सुरक्षा अलर्ट', 'आपके खाते पर असामान्य गतिविधि: {{reason}}', CURRENT_TIMESTAMP),
  ('security.alert', 'PUSH', 'hi', 'सुरक्षा अलर्ट', '', CURRENT_TIMESTAMP),
  ('security.alert', 'IN_APP', 'mr', 'सुरक्षा इशारा', 'तुमच्या खात्यावर असामान्य हालचाल: {{reason}}', CURRENT_TIMESTAMP),
  ('security.alert', 'PUSH', 'mr', 'सुरक्षा इशारा', '', CURRENT_TIMESTAMP),
  ('org.suspended', 'IN_APP', 'en', 'Organization status changed', 'Your organization is now {{status}}', CURRENT_TIMESTAMP),
  ('org.suspended', 'PUSH', 'en', 'Organization status changed', '', CURRENT_TIMESTAMP),
  ('org.suspended', 'IN_APP', 'hi', 'संगठन की स्थिति बदली', 'आपका संगठन अब {{status}} है', CURRENT_TIMESTAMP),
  ('org.suspended', 'PUSH', 'hi', 'संगठन की स्थिति बदली', '', CURRENT_TIMESTAMP),
  ('org.suspended', 'IN_APP', 'mr', 'संस्थेची स्थिती बदलली', 'तुमची संस्था आता {{status}} आहे', CURRENT_TIMESTAMP),
  ('org.suspended', 'PUSH', 'mr', 'संस्थेची स्थिती बदलली', '', CURRENT_TIMESTAMP),
  ('platform.app_update', 'IN_APP', 'en', 'App update available', 'Version {{version}} is available for {{platform}}', CURRENT_TIMESTAMP),
  ('platform.app_update', 'PUSH', 'en', 'App update available', '{{version}}', CURRENT_TIMESTAMP),
  ('platform.app_update', 'IN_APP', 'hi', 'ऐप अपडेट उपलब्ध', '{{platform}} के लिए संस्करण {{version}} उपलब्ध है', CURRENT_TIMESTAMP),
  ('platform.app_update', 'PUSH', 'hi', 'ऐप अपडेट उपलब्ध', '{{version}}', CURRENT_TIMESTAMP),
  ('platform.app_update', 'IN_APP', 'mr', 'ॲप अपडेट उपलब्ध', '{{platform}} साठी आवृत्ती {{version}} उपलब्ध आहे', CURRENT_TIMESTAMP),
  ('platform.app_update', 'PUSH', 'mr', 'ॲप अपडेट उपलब्ध', '{{version}}', CURRENT_TIMESTAMP),
  ('platform.maintenance', 'IN_APP', 'en', 'Maintenance', '{{message}}', CURRENT_TIMESTAMP),
  ('platform.maintenance', 'PUSH', 'en', 'Maintenance', '', CURRENT_TIMESTAMP),
  ('platform.maintenance', 'IN_APP', 'hi', 'रखरखाव', '{{message}}', CURRENT_TIMESTAMP),
  ('platform.maintenance', 'PUSH', 'hi', 'रखरखाव', '', CURRENT_TIMESTAMP),
  ('platform.maintenance', 'IN_APP', 'mr', 'देखभाल', '{{message}}', CURRENT_TIMESTAMP),
  ('platform.maintenance', 'PUSH', 'mr', 'देखभाल', '', CURRENT_TIMESTAMP),
  ('notification.test', 'IN_APP', 'en', 'Test notification', 'Hello {{userName}}, this is a test on {{channel}}', CURRENT_TIMESTAMP),
  ('notification.test', 'PUSH', 'en', 'Test notification', '{{channel}}', CURRENT_TIMESTAMP),
  ('notification.test', 'IN_APP', 'hi', 'परीक्षण सूचना', 'नमस्ते {{userName}}, यह {{channel}} पर परीक्षण है', CURRENT_TIMESTAMP),
  ('notification.test', 'PUSH', 'hi', 'परीक्षण सूचना', '{{channel}}', CURRENT_TIMESTAMP),
  ('notification.test', 'IN_APP', 'mr', 'चाचणी सूचना', 'नमस्कार {{userName}}, ही {{channel}} वर चाचणी आहे', CURRENT_TIMESTAMP),
  ('notification.test', 'PUSH', 'mr', 'चाचणी सूचना', '{{channel}}', CURRENT_TIMESTAMP)
ON CONFLICT ("key", "channel", "locale") DO NOTHING;

-- ───────────────────────────── users ─────────────────────────────
ALTER TABLE "users" ADD COLUMN "language" TEXT;
ALTER TABLE "users" ADD COLUMN "notification_prefs_version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "users" ADD CONSTRAINT "users_language_check" CHECK ("language" IS NULL OR "language" ~ '^[a-z]{2}(-[A-Z]{2})?$');

-- ───────────────────────────── tenant tables (RLS) ─────────────────────────────
CREATE TABLE "tenant_notification_templates" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "template_key" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "subject" TEXT NOT NULL DEFAULT '',
    "body" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_notification_templates_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "tenant_notification_templates_channel_check" CHECK ("channel" IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP')),
    CONSTRAINT "tenant_notification_templates_body_check" CHECK (length("body") BETWEEN 1 AND 4000 AND length("subject") <= 300),
    CONSTRAINT "tenant_notification_templates_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT,
    CONSTRAINT "tenant_notification_templates_key_fkey" FOREIGN KEY ("template_key") REFERENCES "notification_template_catalogue"("template_key")
);
CREATE UNIQUE INDEX "tenant_notification_templates_tenant_id_template_key_channel_locale_key"
  ON "tenant_notification_templates" ("tenant_id", "template_key", "channel", "locale");

CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "template_key" TEXT NOT NULL,
    "event_code" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "link" JSONB,
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "mandatory" BOOLEAN NOT NULL DEFAULT false,
    "data" JSONB NOT NULL DEFAULT '{}',
    "source_event_id" UUID,
    "read_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notifications_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT,
    CONSTRAINT "notifications_user_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id")
);
CREATE UNIQUE INDEX "notifications_tenant_id_id_key" ON "notifications" ("tenant_id", "id");
CREATE INDEX "notifications_tenant_id_user_id_created_at_idx" ON "notifications" ("tenant_id", "user_id", "created_at" DESC, "id" DESC);
CREATE INDEX "notifications_unread_idx" ON "notifications" ("tenant_id", "user_id") WHERE "read_at" IS NULL;
CREATE UNIQUE INDEX "notifications_source_user_key" ON "notifications" ("tenant_id", "source_event_id", "user_id", "template_key")
  WHERE "source_event_id" IS NOT NULL;

CREATE TABLE "notification_deliveries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "notification_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "template_key" TEXT NOT NULL,
    "event_code" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "provider" TEXT,
    "recipient_masked" TEXT,
    "target_ref" UUID,
    "status" TEXT NOT NULL,
    "suppressed_reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "next_attempt_at" TIMESTAMPTZ(3),
    "title" TEXT NOT NULL DEFAULT '',
    "body" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_deliveries_status_check"
      CHECK ("status" IN ('QUEUED', 'DEFERRED', 'SENT', 'DELIVERED', 'FAILED', 'SUPPRESSED', 'DEAD')),
    CONSTRAINT "notification_deliveries_reason_check"
      CHECK ("suppressed_reason" IS NULL OR "suppressed_reason" IN ('PREFERENCE', 'DEDUPE', 'EVENT_DISABLED', 'CHANNEL_DISABLED', 'NO_TOKEN', 'NO_ADDRESS')),
    CONSTRAINT "notification_deliveries_channel_check" CHECK ("channel" IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP')),
    CONSTRAINT "notification_deliveries_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT,
    CONSTRAINT "notification_deliveries_notification_fkey" FOREIGN KEY ("tenant_id", "notification_id") REFERENCES "notifications"("tenant_id", "id")
);
CREATE INDEX "notification_deliveries_tenant_id_created_at_idx" ON "notification_deliveries" ("tenant_id", "created_at" DESC);
CREATE INDEX "notification_deliveries_due_idx" ON "notification_deliveries" ("tenant_id", "next_attempt_at")
  WHERE "status" IN ('QUEUED', 'DEFERRED', 'FAILED');

CREATE TABLE "notification_dedupe" (
    "tenant_id" UUID NOT NULL,
    "dedupe_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "notification_dedupe_pkey" PRIMARY KEY ("tenant_id", "dedupe_hash"),
    CONSTRAINT "notification_dedupe_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT
);

CREATE TABLE "notification_preferences" (
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "event_code" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("tenant_id", "user_id", "event_code", "channel"),
    CONSTRAINT "notification_preferences_channel_check" CHECK ("channel" IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP')),
    CONSTRAINT "notification_preferences_user_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id")
);

CREATE TABLE "tenant_notification_channels" (
    "tenant_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_notification_channels_pkey" PRIMARY KEY ("tenant_id", "channel"),
    CONSTRAINT "tenant_notification_channels_channel_check" CHECK ("channel" IN ('IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP')),
    CONSTRAINT "tenant_notification_channels_tenant_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT
);

CREATE TABLE "push_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_id" UUID,
    "provider" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "token_enc" TEXT NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "invalidated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "push_tokens_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "push_tokens_provider_check" CHECK ("provider" IN ('FCM', 'APNS', 'EXPO', 'MOCK')),
    CONSTRAINT "push_tokens_user_fkey" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id"),
    CONSTRAINT "push_tokens_device_fkey" FOREIGN KEY ("tenant_id", "device_id") REFERENCES "devices"("tenant_id", "id")
);
CREATE UNIQUE INDEX "push_tokens_tenant_id_token_hash_key" ON "push_tokens" ("tenant_id", "token_hash");
CREATE INDEX "push_tokens_tenant_id_user_id_idx" ON "push_tokens" ("tenant_id", "user_id") WHERE "invalidated_at" IS NULL;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_notification_templates', 'notifications', 'notification_deliveries', 'notification_dedupe',
                           'notification_preferences', 'tenant_notification_channels', 'push_tokens'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO beatplan_app', t);
  END LOOP;
END $$;
-- in-app notifications and deliveries are history: never deleted by the API role
REVOKE DELETE ON "notifications", "notification_deliveries" FROM beatplan_app;

-- ───────────────────────────── worker lookup (cross-tenant, ids only) ─────────────────────────────
-- The dispatcher runs as the API role (FORCE RLS): this definer function only tells it which organizations have work —
-- outbox rows of the given event types due now, or deliveries due — so it can open one RLS transaction per tenant.
CREATE FUNCTION notification_work_tenants(p_event_types TEXT[], p_limit INTEGER, p_now TIMESTAMPTZ)
  RETURNS TABLE (tenant_id UUID) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT x.tenant_id FROM (
    (SELECT o."tenant_id" FROM "outbox_events" o
      WHERE o."status" IN ('PENDING', 'FAILED') AND o."available_at" <= p_now AND o."event_type" = ANY(p_event_types)
      LIMIT p_limit * 20)
    UNION ALL
    (SELECT d."tenant_id" FROM "notification_deliveries" d
      WHERE d."status" IN ('QUEUED', 'DEFERRED', 'FAILED') AND d."next_attempt_at" <= p_now
      LIMIT p_limit * 20)
  ) x LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION notification_work_tenants(TEXT[], INTEGER, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION notification_work_tenants(TEXT[], INTEGER, TIMESTAMPTZ) TO beatplan_app;

-- ───────────────────────────── master notification_event: Phase 9 values + channel metadata ─────────────────────────────
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p9_notification_event" ("code" TEXT PRIMARY KEY, "sort_order" INT, "labels" JSONB, "color" TEXT, "metadata" JSONB);
INSERT INTO "_p9_notification_event" VALUES
  ('PLAN_NEW', 1, '{"en":"New plan","hi":"नया प्लान","mr":"नवीन प्लॅन"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('PLAN_SUBMITTED', 2, '{"en":"Plan submitted","hi":"प्लान जमा","mr":"प्लॅन सादर"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('PLAN_APPROVED', 3, '{"en":"Plan approved","hi":"प्लान स्वीकृत","mr":"प्लॅन मंजूर"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('PLAN_REJECTED', 4, '{"en":"Plan rejected","hi":"प्लान अस्वीकृत","mr":"प्लॅन नामंजूर"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('ASSIGNMENT_NEW', 5, '{"en":"New assignment","hi":"नया असाइनमेंट","mr":"नवीन नेमणूक"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('REASSIGNMENT', 6, '{"en":"Reassignment","hi":"पुनः असाइनमेंट","mr":"पुनर्नेमणूक"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('VISIT_MISSED', 7, '{"en":"Missed visit","hi":"छूटी विज़िट","mr":"चुकलेली भेट"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('VISIT_PENDING', 8, '{"en":"Pending visit","hi":"लंबित विज़िट","mr":"प्रलंबित भेट"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('CARRY_FORWARD', 9, '{"en":"Carry forward","hi":"आगे बढ़ाया","mr":"पुढे नेले"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('ABSENCE_REPLANNING', 10, '{"en":"Absence replanning","hi":"अनुपस्थिति पुनर्योजना","mr":"गैरहजेरी पुनर्नियोजन"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('TARGET_SHORTFALL', 11, '{"en":"Target shortfall","hi":"लक्ष्य में कमी","mr":"लक्ष्यातील तूट"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('LEAVE_REQUEST', 12, '{"en":"Leave request / decision","hi":"छुट्टी अनुरोध / निर्णय","mr":"रजा विनंती / निर्णय"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('ATTENDANCE_CORRECTION', 13, '{"en":"Attendance correction","hi":"उपस्थिति सुधार","mr":"उपस्थिती दुरुस्ती"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('APPROVAL_PENDING', 14, '{"en":"Approval pending (SLA reminder)","hi":"अनुमोदन लंबित (SLA याद)","mr":"मंजुरी प्रलंबित (SLA आठवण)"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('ESCALATION', 15, '{"en":"Escalation","hi":"एस्केलेशन","mr":"वरिष्ठांकडे पाठवणे"}'::jsonb, NULL, '{"enabled":true,"urgent":true,"mandatory":true,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('TASK_ASSIGNED', 16, '{"en":"Task assigned","hi":"कार्य सौंपा गया","mr":"काम सोपवले"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('TASK_OVERDUE', 17, '{"en":"Task overdue","hi":"कार्य विलंबित","mr":"काम थकीत"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('LATE_CHECK_IN', 18, '{"en":"Late check-in","hi":"देर से चेक-इन","mr":"उशिरा चेक-इन"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('EMPLOYEE_OFFLINE', 19, '{"en":"Employee offline / GPS off","hi":"कर्मचारी ऑफ़लाइन / GPS बंद","mr":"कर्मचारी ऑफलाइन / GPS बंद"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('EXPENSE', 20, '{"en":"Expense submitted / decided","hi":"खर्च जमा / निर्णय","mr":"खर्च सादर / निर्णय"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('SUBSCRIPTION_EXPIRING', 21, '{"en":"Subscription expiring","hi":"सदस्यता समाप्त हो रही है","mr":"सदस्यता संपत आहे"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":true,"defaultChannels":["IN_APP","PUSH","EMAIL"],"daysBefore":[30,15,7,1]}'::jsonb),
  ('ORG_SUSPENDED', 22, '{"en":"Organization suspended","hi":"संगठन निलंबित","mr":"संस्था निलंबित"}'::jsonb, NULL, '{"enabled":true,"urgent":true,"mandatory":true,"defaultChannels":["IN_APP","PUSH","EMAIL"]}'::jsonb),
  ('NEW_DEVICE_LOGIN', 23, '{"en":"New device login","hi":"नए डिवाइस से लॉगिन","mr":"नवीन डिव्हाइसवरून लॉगिन"}'::jsonb, NULL, '{"enabled":true,"urgent":true,"mandatory":true,"defaultChannels":["IN_APP","PUSH","EMAIL"]}'::jsonb),
  ('SECURITY_ALERT', 24, '{"en":"Security alert","hi":"सुरक्षा अलर्ट","mr":"सुरक्षा इशारा"}'::jsonb, NULL, '{"enabled":true,"urgent":true,"mandatory":true,"defaultChannels":["IN_APP","PUSH","EMAIL"]}'::jsonb),
  ('ROLE_CHANGE', 25, '{"en":"Role change","hi":"भूमिका परिवर्तन","mr":"भूमिका बदल"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('APP_UPDATE', 26, '{"en":"App update / force update","hi":"ऐप अपडेट / अनिवार्य अपडेट","mr":"ॲप अपडेट / सक्तीचे अपडेट"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":true,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('MAINTENANCE', 27, '{"en":"Maintenance","hi":"रखरखाव","mr":"देखभाल"}'::jsonb, NULL, '{"enabled":true,"urgent":true,"mandatory":true,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('APPROVAL_DECIDED', 28, '{"en":"Approval decided","hi":"अनुमोदन निर्णय","mr":"मंजुरी निर्णय"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('ISSUE_UPDATE', 29, '{"en":"Issue updates","hi":"समस्या अपडेट","mr":"अडचण अद्यतने"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('TASK_UPDATE', 30, '{"en":"Task updates","hi":"कार्य अपडेट","mr":"काम अद्यतने"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('ATTENDANCE_ALERT', 31, '{"en":"Attendance alerts","hi":"उपस्थिति अलर्ट","mr":"उपस्थिती इशारे"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb),
  ('WORKFLOW_UPDATE', 32, '{"en":"Record updates","hi":"रिकॉर्ड अपडेट","mr":"नोंद अद्यतने"}'::jsonb, NULL, '{"enabled":true,"urgent":false,"mandatory":false,"defaultChannels":["IN_APP","PUSH"]}'::jsonb);
INSERT INTO "master_lists" ("id", "tenant_id", "key", "labels", "is_system", "allow_custom", "sort_order", "updated_at")
SELECT gen_random_uuid(), tn."id", 'notification_event', '{"en":"Notification event","hi":"सूचना घटना","mr":"सूचना घटना"}'::jsonb, true, false, 400, CURRENT_TIMESTAMP
  FROM "tenants" tn
 WHERE NOT EXISTS (SELECT 1 FROM "master_lists" l WHERE l."tenant_id" = tn."id" AND l."key" = 'notification_event');
INSERT INTO "master_values" ("id", "tenant_id", "list_id", "code", "labels", "sort_order", "color", "metadata", "is_system", "updated_at")
SELECT gen_random_uuid(), l."tenant_id", l."id", v."code", v."labels", v."sort_order", v."color", v."metadata", true, CURRENT_TIMESTAMP
  FROM "master_lists" l CROSS JOIN "_p9_notification_event" v
 WHERE l."key" = 'notification_event' AND l."deleted_at" IS NULL
   AND NOT EXISTS (SELECT 1 FROM "master_values" mv WHERE mv."tenant_id" = l."tenant_id" AND mv."list_id" = l."id" AND mv."code" = v."code");
UPDATE "master_values" mv SET "metadata" = v."metadata" || mv."metadata", "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, "_p9_notification_event" v
 WHERE l."id" = mv."list_id" AND l."key" = 'notification_event' AND mv."code" = v."code"
   AND (v."metadata" - ARRAY(SELECT jsonb_object_keys(mv."metadata"))) <> '{}'::jsonb;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}',
         COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(COALESCE(tt."bundle"->'masters', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'notification_event'), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
           'key', 'notification_event', 'labels', '{"en":"Notification event","hi":"सूचना घटना","mr":"सूचना घटना"}'::jsonb,
           'values', (SELECT jsonb_agg(jsonb_build_object('code', v."code", 'sortOrder', v."sort_order", 'labels', v."labels",
                                                          'metadata', v."metadata") ORDER BY v."sort_order") FROM "_p9_notification_event" v))))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_notification_event";
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
