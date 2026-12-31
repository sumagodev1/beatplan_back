/**
 * PHASE9_CONTRACT §2 — platform notification template catalogue (Sumago-maintained DATA, seeded into
 * `notification_template_catalogue` + platform default texts in `notification_templates` by migration
 * 20270115100000_phase9_notifications; `scripts/gen-phase9-sql.ts --part notifications` prints the SQL).
 *
 * - `event` = code of the tenant master `notification_event` (preference category, labels, channels).
 * - `variables` = what the in-app / e-mail / SMS text may use; `pushVariables` = the only ones a PUSH text may use (no
 *   customer names, amounts or coordinates by default — lock-screen privacy).
 * - `link.route` = phone / web route key; the target screen re-checks auth, permission and scope on open.
 * Producers only ever send ids; the dispatcher adds display names (`userName`, `customerName`, `requesterName`, …).
 */
export type L3 = { en: string; hi: string; mr: string };
export type CatalogueEntry = {
  key: string;
  event: string;
  variables: string[];
  pushVariables: string[];
  link?: { route: string; params: Record<string, string> };
  hint: string;
  /** mandatory for the recipient regardless of the event's preference (e.g. the assigned approver) */
  mandatory?: boolean;
  urgent?: boolean;
  title: L3;
  body: L3;
};

/** Link route keys the clients know (mobile + web). */
export const NOTIFICATION_ROUTES = [
  'issues',
  'approvals',
  'plans',
  'targets',
  'attendance',
  'visit',
  'customer',
  'sync',
  'exceptions',
  'tasks',
  'expenses',
  'leave',
  'notifications',
  // Phase 10 (§7.5): a workflow record (entityKey + id; visit / task / custom entity) — the SLA timers already send it
  'record',
  // Phase 11: a role in the organization's roles screen (web only: the phone shows the notice without a link)
  'roles',
] as const;

const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });
const e = (
  key: string,
  event: string,
  variables: string[],
  pushVariables: string[],
  title: L3,
  body: L3,
  extra: Partial<Pick<CatalogueEntry, 'link' | 'mandatory' | 'urgent' | 'hint'>> = {},
): CatalogueEntry => ({ key, event, variables, pushVariables, title, body, hint: extra.hint ?? '', ...extra });

const exLink = { route: 'exceptions', params: { id: 'exceptionId' } };
const issueLink = { route: 'issues', params: { id: 'issueId' } };
const apLink = { route: 'approvals', params: { id: 'requestId' } };
const taskLink = { route: 'tasks', params: { id: 'taskId' } };
const planLink = { route: 'plans', params: { id: 'planId' } };
const expLink = { route: 'expenses', params: { id: 'claimId' } };
const leaveLink = { route: 'leave', params: { id: 'leaveRequestId' } };
const attLink = { route: 'attendance', params: { date: 'date' } };
const recordLink = { route: 'record', params: { entityKey: 'entityKey', id: 'recordId' } };

export const NOTIFICATION_CATALOGUE: CatalogueEntry[] = [
  // ── Phase 8 planning producers (planning.notification) ──
  e(
    'exception.missed',
    'VISIT_MISSED',
    ['userName', 'customerName', 'date'],
    ['date'],
    L('Missed {{term.visit}}', 'छूटी {{term.visit}}', 'चुकलेली {{term.visit}}'),
    L(
      '{{userName}} missed {{customerName}} on {{date}}',
      '{{userName}} की {{customerName}} की {{term.visit}} {{date}} को छूट गई',
      '{{userName}} यांची {{customerName}} येथील {{term.visit}} {{date}} रोजी चुकली',
    ),
    { link: exLink, hint: 'manager of the employee' },
  ),
  e(
    'exception.pending',
    'VISIT_PENDING',
    ['count', 'from', 'to'],
    ['count'],
    L('Pending {{term.visits}}', 'लंबित {{term.visit}}', 'प्रलंबित {{term.visit}}'),
    L(
      '{{count}} planned {{term.visits}} from {{from}} to {{to}} are still open',
      '{{from}} से {{to}} तक की {{count}} योजनाबद्ध {{term.visit}} अभी बाकी हैं',
      '{{from}} ते {{to}} मधील {{count}} नियोजित {{term.visit}} अजून बाकी आहेत',
    ),
    { link: { route: 'exceptions', params: {} }, hint: 'manager' },
  ),
  e(
    'exception.absence',
    'ABSENCE_REPLANNING',
    ['userName', 'date'],
    ['date'],
    L('Absence: work to replan', 'अनुपस्थिति: काम फिर से योजना करें', 'गैरहजेरी: कामाचे पुन्हा नियोजन'),
    L(
      '{{userName}} is absent on {{date}}; planned work needs a decision',
      '{{userName}} {{date}} को अनुपस्थित हैं; योजनाबद्ध काम पर निर्णय चाहिए',
      '{{userName}} {{date}} रोजी गैरहजर आहेत; नियोजित कामावर निर्णय हवा',
    ),
    { link: exLink, hint: 'manager' },
  ),
  e(
    'exception.present_no_visit',
    'VISIT_MISSED',
    ['userName', 'date'],
    ['date'],
    L('Present but no {{term.visit}}', 'उपस्थित पर कोई {{term.visit}} नहीं', 'हजर पण {{term.visit}} नाही'),
    L(
      '{{userName}} checked in on {{date}} but made no {{term.visit}}',
      '{{userName}} ने {{date}} को चेक-इन किया पर कोई {{term.visit}} नहीं की',
      '{{userName}} यांनी {{date}} रोजी चेक-इन केले पण {{term.visit}} केली नाही',
    ),
    { link: exLink, hint: 'manager' },
  ),
  e(
    'exception.planned_move',
    'REASSIGNMENT',
    ['userName', 'date'],
    ['date'],
    L('Planned work moved', 'योजनाबद्ध काम बदला गया', 'नियोजित काम हलवले'),
    L(
      'Planned work of {{userName}} on {{date}} was moved',
      '{{userName}} का {{date}} का काम बदला गया',
      '{{userName}} यांचे {{date}} चे काम हलवले',
    ),
    { link: exLink, hint: 'manager' },
  ),
  e(
    'exception.escalated',
    'ESCALATION',
    ['userName', 'reason'],
    [],
    L('Exception escalated to you', 'अपवाद आपको भेजा गया', 'अपवाद तुमच्याकडे पाठवला'),
    L(
      'An exception of {{userName}} was escalated to you. {{reason}}',
      '{{userName}} का अपवाद आपको भेजा गया। {{reason}}',
      '{{userName}} यांचा अपवाद तुमच्याकडे पाठवला. {{reason}}',
    ),
    { link: exLink, hint: 'next manager' },
  ),
  e(
    'planning.reschedule',
    'REASSIGNMENT',
    ['customerName', 'date'],
    ['date'],
    L('{{term.visit}} rescheduled', '{{term.visit}} का दिन बदला', '{{term.visit}} चा दिवस बदलला'),
    L(
      '{{customerName}} is now planned on {{date}}',
      '{{customerName}} अब {{date}} को योजना में है',
      '{{customerName}} आता {{date}} रोजी नियोजित आहे',
    ),
    { link: { route: 'plans', params: { date: 'date' } }, hint: 'employee + new owner' },
  ),
  e(
    'planning.reassign',
    'REASSIGNMENT',
    ['customerName', 'date'],
    ['date'],
    L('{{term.visit}} reassigned', '{{term.visit}} दूसरे को सौंपी', '{{term.visit}} दुसऱ्याला सोपवली'),
    L(
      '{{customerName}} on {{date}} was reassigned',
      '{{date}} की {{customerName}} की {{term.visit}} दूसरे को सौंपी गई',
      '{{date}} ची {{customerName}} येथील {{term.visit}} दुसऱ्याला सोपवली',
    ),
    { link: { route: 'plans', params: { date: 'date' } }, hint: 'old + new owner' },
  ),
  e(
    'planning.carry_forward',
    'CARRY_FORWARD',
    ['customerName', 'date', 'count'],
    ['date'],
    L('Work carried forward', 'काम आगे बढ़ाया गया', 'काम पुढे नेले'),
    L(
      'Pending work ({{count}}) was carried forward to {{date}}',
      'लंबित काम ({{count}}) {{date}} तक आगे बढ़ाया गया',
      'प्रलंबित काम ({{count}}) {{date}} पर्यंत पुढे नेले',
    ),
    { link: { route: 'plans', params: { date: 'date' } }, hint: 'employee' },
  ),
  e(
    'planning.absence_replanning',
    'ABSENCE_REPLANNING',
    ['from', 'to'],
    ['from', 'to'],
    L('Your planned work was replanned', 'आपका योजनाबद्ध काम बदला गया', 'तुमचे नियोजित काम बदलले'),
    L(
      'Planned work from {{from}} to {{to}} was replanned during your absence',
      'आपकी अनुपस्थिति ({{from}}–{{to}}) में योजनाबद्ध काम बदला गया',
      'तुमच्या गैरहजेरीत ({{from}}–{{to}}) नियोजित काम बदलले',
    ),
    { link: { route: 'plans', params: { date: 'from' } }, hint: 'absent employee' },
  ),
  e(
    'planning.no_check_in',
    'ABSENCE_REPLANNING',
    ['userName', 'date'],
    ['date'],
    L('No check-in yet', 'अभी तक चेक-इन नहीं', 'अजून चेक-इन नाही'),
    L(
      '{{userName}} has not checked in on {{date}}; planned work needs a decision',
      '{{userName}} ने {{date}} को चेक-इन नहीं किया; योजनाबद्ध काम पर निर्णय चाहिए',
      '{{userName}} यांनी {{date}} रोजी चेक-इन केले नाही; नियोजित कामावर निर्णय हवा',
    ),
    { link: { route: 'exceptions', params: {} }, hint: 'manager' },
  ),
  // ── issues (Phase 8; `issue.<action>` of the organization's issue workflow → issue.transition when not listed) ──
  e(
    'issue.raised',
    'ISSUE_UPDATE',
    ['title', 'userName'],
    [],
    L('New issue', 'नई समस्या', 'नवीन अडचण'),
    L('{{userName}} raised: {{title}}', '{{userName}} ने उठाई: {{title}}', '{{userName}} यांनी मांडली: {{title}}'),
    { link: issueLink, hint: 'owner' },
  ),
  e(
    'issue.comment',
    'ISSUE_UPDATE',
    ['title', 'actorName'],
    [],
    L('New comment', 'नई टिप्पणी', 'नवीन टिप्पणी'),
    L(
      '{{actorName}} commented on {{title}}',
      '{{actorName}} ने {{title}} पर टिप्पणी की',
      '{{actorName}} यांनी {{title}} वर टिप्पणी केली',
    ),
    { link: issueLink, hint: 'participants' },
  ),
  e(
    'issue.escalated',
    'ESCALATION',
    ['title'],
    [],
    L('Issue escalated', 'समस्या आगे भेजी गई', 'अडचण वरिष्ठांकडे पाठवली'),
    L('{{title}} was escalated', '{{title}} आगे भेजी गई', '{{title}} वरिष्ठांकडे पाठवली'),
    { link: issueLink, hint: 'new owner + raiser' },
  ),
  e(
    'issue.sla_reminder',
    'ISSUE_UPDATE',
    ['title'],
    [],
    L('Issue waiting', 'समस्या प्रतीक्षा में', 'अडचण प्रतीक्षेत'),
    L(
      '{{title}} is waiting for your response',
      '{{title}} आपके उत्तर की प्रतीक्षा में है',
      '{{title}} तुमच्या उत्तराच्या प्रतीक्षेत आहे',
    ),
    { link: issueLink, hint: 'owner' },
  ),
  e(
    'issue.transition',
    'ISSUE_UPDATE',
    ['title', 'action'],
    [],
    L('Issue updated', 'समस्या अपडेट', 'अडचण अद्ययावत'),
    L('{{title}}: {{action}}', '{{title}}: {{action}}', '{{title}}: {{action}}'),
    { link: issueLink, hint: 'participants (any issue workflow action)' },
  ),
  // ── approvals (engine outbox events) ──
  e(
    'approval.requested',
    'APPROVAL_PENDING',
    ['entityLabel', 'requesterName'],
    ['entityLabel'],
    L('Approval needed', 'अनुमोदन चाहिए', 'मंजुरी हवी'),
    L(
      '{{requesterName}} sent a {{entityLabel}} for your approval',
      '{{requesterName}} ने {{entityLabel}} आपके अनुमोदन के लिए भेजा',
      '{{requesterName}} यांनी {{entityLabel}} तुमच्या मंजुरीसाठी पाठवले',
    ),
    { link: apLink, mandatory: true, hint: 'approvers of the current step' },
  ),
  e(
    'approval.sla_reminder',
    'APPROVAL_PENDING',
    ['entityLabel', 'requesterName'],
    ['entityLabel'],
    L('Approval waiting', 'अनुमोदन प्रतीक्षा में', 'मंजुरी प्रतीक्षेत'),
    L(
      '{{entityLabel}} from {{requesterName}} is still waiting for you',
      '{{requesterName}} का {{entityLabel}} अभी भी आपकी प्रतीक्षा में है',
      '{{requesterName}} यांचे {{entityLabel}} अजून तुमच्या प्रतीक्षेत आहे',
    ),
    { link: apLink, hint: 'pending approvers' },
  ),
  e(
    'approval.escalated',
    'ESCALATION',
    ['entityLabel', 'requesterName'],
    ['entityLabel'],
    L('Approval escalated to you', 'अनुमोदन आपको भेजा गया', 'मंजुरी तुमच्याकडे पाठवली'),
    L(
      '{{entityLabel}} from {{requesterName}} was escalated to you',
      '{{requesterName}} का {{entityLabel}} आपको भेजा गया',
      '{{requesterName}} यांचे {{entityLabel}} तुमच्याकडे पाठवले',
    ),
    { link: apLink, hint: 'added approvers' },
  ),
  e(
    'approval.decided',
    'APPROVAL_DECIDED',
    ['entityLabel', 'detail', 'period', 'status', 'comment'],
    ['entityLabel', 'status'],
    L('Your request was decided', 'आपके अनुरोध पर निर्णय हुआ', 'तुमच्या विनंतीवर निर्णय झाला'),
    // simulator part 2 N3: what was asked (leave type), its days, the decision and the decider's reason; the producer
    // sends the requester's own item as the link (leave, claim, correction, plan, visit, …)
    L(
      '{{entityLabel}} {{detail}} {{period}} — {{status}}. {{comment}}',
      '{{entityLabel}} {{detail}} {{period}} — {{status}}। {{comment}}',
      '{{entityLabel}} {{detail}} {{period}} — {{status}}. {{comment}}',
    ),
    { link: apLink, hint: 'requester (link: their own item, approvalOwnLink)' },
  ),
  e(
    'approval.stuck',
    'ESCALATION',
    ['entityLabel'],
    ['entityLabel'],
    L('Approval has no approver', 'अनुमोदन के लिए कोई अनुमोदक नहीं', 'मंजुरीसाठी कोणी मंजूरकर्ता नाही'),
    L(
      '{{entityLabel}} could not find an approver; your administrator was told',
      '{{entityLabel}} के लिए अनुमोदक नहीं मिला; प्रशासक को बताया गया',
      '{{entityLabel}} साठी मंजूरकर्ता मिळाला नाही; प्रशासकाला कळवले',
    ),
    { link: apLink, hint: 'requester' },
  ),
  // ── attendance / leave (Phase 9) ──
  e(
    'attendance.late_check_in',
    'LATE_CHECK_IN',
    ['userName', 'lateMinutes', 'date'],
    ['lateMinutes'],
    L('Late check-in', 'देर से चेक-इन', 'उशिरा चेक-इन'),
    L(
      '{{userName}} checked in {{lateMinutes}} min late on {{date}}',
      '{{userName}} ने {{date}} को {{lateMinutes}} मिनट देर से चेक-इन किया',
      '{{userName}} यांनी {{date}} रोजी {{lateMinutes}} मिनिटे उशिरा चेक-इन केले',
    ),
    { link: attLink, hint: 'manager' },
  ),
  e(
    'attendance.auto_checkout',
    'ATTENDANCE_ALERT',
    ['date', 'time'],
    ['date', 'time'],
    L('Automatic check-out', 'स्वचालित चेक-आउट', 'स्वयंचलित चेक-आउट'),
    L(
      'You were checked out automatically at {{time}} on {{date}}',
      '{{date}} को {{time}} बजे आपका स्वचालित चेक-आउट हुआ',
      '{{date}} रोजी {{time}} वाजता तुमचे स्वयंचलित चेक-आउट झाले',
    ),
    { link: attLink, hint: 'employee + manager' },
  ),
  e(
    'attendance.correction_requested',
    'ATTENDANCE_CORRECTION',
    ['userName', 'date'],
    ['date'],
    L('Attendance correction request', 'उपस्थिति सुधार अनुरोध', 'उपस्थिती दुरुस्ती विनंती'),
    L(
      '{{userName}} asked to correct attendance of {{date}}',
      '{{userName}} ने {{date}} की उपस्थिति सुधारने को कहा',
      '{{userName}} यांनी {{date}} ची उपस्थिती दुरुस्त करण्याची विनंती केली',
    ),
    { link: attLink, hint: 'approver (no rule)' },
  ),
  e(
    'attendance.correction_decided',
    'ATTENDANCE_CORRECTION',
    ['date', 'status'],
    ['date', 'status'],
    L('Attendance correction decided', 'उपस्थिति सुधार पर निर्णय', 'उपस्थिती दुरुस्तीवर निर्णय'),
    L(
      'Your correction for {{date}}: {{status}}',
      '{{date}} के सुधार पर निर्णय: {{status}}',
      '{{date}} च्या दुरुस्तीवर निर्णय: {{status}}',
    ),
    { link: attLink, hint: 'requester' },
  ),
  e(
    'leave.requested',
    'LEAVE_REQUEST',
    ['userName', 'leaveType', 'period', 'from', 'to', 'days'],
    ['period'],
    L('Leave request', 'छुट्टी अनुरोध', 'रजा विनंती'),
    L(
      '{{userName}} asked for leave ({{leaveType}}): {{period}}, days: {{days}}',
      '{{userName}} ने छुट्टी ({{leaveType}}) मांगी: {{period}}, दिन: {{days}}',
      '{{userName}} यांनी रजा ({{leaveType}}) मागितली: {{period}}, दिवस: {{days}}',
    ),
    { link: leaveLink, hint: 'approver (no rule)' },
  ),
  e(
    'leave.decided',
    'LEAVE_REQUEST',
    ['leaveType', 'period', 'from', 'to', 'status', 'comment'],
    ['period', 'status'],
    L('Leave decided', 'छुट्टी पर निर्णय', 'रजेवर निर्णय'),
    // simulator round 3: the one decision notice of a leave request (approval.decided is not sent beside it)
    L(
      'Your leave ({{leaveType}}) {{period}}: {{status}}. {{comment}}',
      'आपकी छुट्टी ({{leaveType}}) {{period}}: {{status}}। {{comment}}',
      'तुमची रजा ({{leaveType}}) {{period}}: {{status}}. {{comment}}',
    ),
    { link: leaveLink, hint: 'requester' },
  ),
  e(
    'leave.cancelled',
    'LEAVE_REQUEST',
    ['userName', 'leaveType', 'period', 'from', 'to'],
    ['period'],
    L('Leave cancelled', 'छुट्टी रद्द', 'रजा रद्द'),
    L(
      'Leave ({{leaveType}}) {{period}} of {{userName}} was cancelled',
      '{{userName}} की छुट्टी ({{leaveType}}) {{period}} रद्द हुई',
      '{{userName}} यांची रजा ({{leaveType}}) {{period}} रद्द झाली',
    ),
    { link: leaveLink, hint: 'manager' },
  ),
  // ── tracking ──
  e(
    'tracking.offline',
    'EMPLOYEE_OFFLINE',
    ['userName', 'minutes'],
    ['minutes'],
    L('Employee offline', 'कर्मचारी ऑफ़लाइन', 'कर्मचारी ऑफलाइन'),
    L(
      'No location from {{userName}} for {{minutes}} min during work',
      'काम के दौरान {{minutes}} मिनट से {{userName}} की लोकेशन नहीं मिली',
      'कामाच्या वेळेत {{minutes}} मिनिटे {{userName}} यांचे स्थान मिळाले नाही',
    ),
    { link: { route: 'attendance', params: { userId: 'userId' } }, hint: 'manager' },
  ),
  e(
    'tracking.gps_off',
    'EMPLOYEE_OFFLINE',
    ['userName'],
    [],
    L('Location turned off', 'लोकेशन बंद', 'स्थान बंद'),
    L(
      '{{userName}} turned off location permission during work',
      '{{userName}} ने काम के दौरान लोकेशन अनुमति बंद की',
      '{{userName}} यांनी कामाच्या वेळेत स्थान परवानगी बंद केली',
    ),
    { link: { route: 'attendance', params: { userId: 'userId' } }, hint: 'manager' },
  ),
  e(
    'tracking.mock_location',
    'SECURITY_ALERT',
    ['userName'],
    [],
    L('Mock location detected', 'नकली लोकेशन मिली', 'बनावट स्थान आढळले'),
    L(
      'A mock location was detected for {{userName}}',
      '{{userName}} के लिए नकली लोकेशन मिली',
      '{{userName}} यांच्यासाठी बनावट स्थान आढळले',
    ),
    { link: { route: 'attendance', params: { userId: 'userId' } }, hint: 'manager' },
  ),
  // ── visits ──
  e(
    'visit.missed',
    'VISIT_MISSED',
    ['userName', 'customerName', 'date'],
    ['date'],
    L('Missed {{term.visit}}', 'छूटी {{term.visit}}', 'चुकलेली {{term.visit}}'),
    L(
      '{{userName}} missed {{customerName}} on {{date}}',
      '{{userName}} की {{customerName}} की {{term.visit}} {{date}} को छूटी',
      '{{userName}} यांची {{customerName}} येथील {{term.visit}} {{date}} रोजी चुकली',
    ),
    { link: { route: 'visit', params: { id: 'visitId' } }, hint: 'manager (VISIT_MISSED is sent as exception.missed)' },
  ),
  e(
    'visit.unplanned_pending',
    'APPROVAL_PENDING',
    ['userName', 'customerName'],
    [],
    L('Unplanned {{term.visit}} to approve', 'अनियोजित {{term.visit}} अनुमोदन हेतु', 'अनियोजित {{term.visit}} मंजुरीसाठी'),
    L(
      '{{userName}} made an unplanned {{term.visit}} to {{customerName}}',
      '{{userName}} ने {{customerName}} पर अनियोजित {{term.visit}} की',
      '{{userName}} यांनी {{customerName}} येथे अनियोजित {{term.visit}} केली',
    ),
    { link: apLink, hint: 'approver' },
  ),
  // P11-C49: offline work of the first person arrives after the visit was handed over
  e(
    'visit.handover_returned',
    'REASSIGNMENT',
    ['userName', 'customerName', 'date'],
    ['date'],
    L('{{term.visit}} already done', '{{term.visit}} पहले ही हो चुकी थी', '{{term.visit}} आधीच झाली होती'),
    L(
      '{{userName}} had worked on the {{term.visit}} to {{customerName}} on {{date}} before it was handed over. It counts for {{userName}} and is no longer planned for anyone else.',
      '{{userName}} ने {{date}} की {{customerName}} की {{term.visit}} पर सौंपे जाने से पहले ही काम कर लिया था। यह {{userName}} के नाम गिनी जाएगी और अब किसी और की योजना में नहीं है।',
      '{{userName}} यांनी {{date}} ची {{customerName}} येथील {{term.visit}} सोपवण्यापूर्वीच सुरू केली होती. ती {{userName}} यांच्या नावावर मोजली जाईल आणि आता इतर कोणाच्याही नियोजनात नाही.',
    ),
    {
      link: { route: 'visit', params: { id: 'visitId' } },
      hint: 'first person, new person, who handed the visit over',
    },
  ),
  e(
    'visit.handover_conflict',
    'REASSIGNMENT',
    ['userName', 'customerName', 'date'],
    ['date'],
    L('{{term.visit}}: two people worked on it', '{{term.visit}}: दो लोगों का काम', '{{term.visit}}: दोन व्यक्तींचे काम'),
    L(
      '{{userName}} also sent work for the {{term.visit}} to {{customerName}} on {{date}}, which had been handed over. The {{term.visit}} was not changed; the work sent is kept for the manager.',
      '{{userName}} ने {{date}} की {{customerName}} की {{term.visit}} के लिए भी काम भेजा, जो सौंपी जा चुकी थी। {{term.visit}} नहीं बदली गई; भेजा गया काम मैनेजर के लिए सुरक्षित है।',
      '{{userName}} यांनीही {{date}} च्या {{customerName}} येथील {{term.visit}} साठी काम पाठवले, जी आधीच सोपवली होती. {{term.visit}} बदललेली नाही; पाठवलेले काम व्यवस्थापकासाठी जतन केले आहे.',
    ),
    { link: { route: 'visit', params: { id: 'visitId' } }, hint: 'the two people, once per hand-over' },
  ),
  // ── tasks ──
  e(
    'task.assigned',
    'TASK_ASSIGNED',
    ['title', 'dueAt', 'actorName'],
    ['dueAt'],
    L('New task', 'नया कार्य', 'नवीन काम'),
    L(
      '{{actorName}} assigned you: {{title}} (due {{dueAt}})',
      '{{actorName}} ने आपको सौंपा: {{title}} ({{dueAt}} तक)',
      '{{actorName}} यांनी तुम्हाला सोपवले: {{title}} ({{dueAt}} पर्यंत)',
    ),
    { link: taskLink, hint: 'assignee' },
  ),
  e(
    'task.submitted',
    'TASK_UPDATE',
    ['title', 'userName'],
    [],
    L('Task submitted', 'कार्य जमा', 'काम सादर'),
    L(
      '{{userName}} submitted: {{title}}',
      '{{userName}} ने जमा किया: {{title}}',
      '{{userName}} यांनी सादर केले: {{title}}',
    ),
    { link: taskLink, hint: 'creator' },
  ),
  e(
    'task.returned',
    'TASK_UPDATE',
    ['title', 'comment'],
    [],
    L('Task returned', 'कार्य वापस भेजा', 'काम परत पाठवले'),
    L('{{title}} was returned: {{comment}}', '{{title}} वापस भेजा गया: {{comment}}', '{{title}} परत पाठवले: {{comment}}'),
    { link: taskLink, hint: 'assignee' },
  ),
  e(
    'task.closed',
    'TASK_UPDATE',
    ['title'],
    [],
    L('Task closed', 'कार्य बंद', 'काम बंद'),
    L('{{title}} was closed', '{{title}} बंद किया गया', '{{title}} बंद केले'),
    { link: taskLink, hint: 'assignee' },
  ),
  e(
    'task.cancelled',
    'TASK_UPDATE',
    ['title'],
    [],
    L('Task cancelled', 'कार्य रद्द', 'काम रद्द'),
    L('{{title}} was cancelled', '{{title}} रद्द किया गया', '{{title}} रद्द केले'),
    { link: taskLink, hint: 'assignee' },
  ),
  e(
    'task.overdue',
    'TASK_OVERDUE',
    ['title', 'dueAt'],
    ['dueAt'],
    L('Task overdue', 'कार्य विलंबित', 'काम थकीत'),
    L('{{title}} was due {{dueAt}}', '{{title}} की समय-सीमा {{dueAt}} थी', '{{title}} ची मुदत {{dueAt}} होती'),
    { link: taskLink, hint: 'assignee + creator' },
  ),
  e(
    'task.escalated',
    'ESCALATION',
    ['title', 'userName', 'comment'],
    [],
    L('Task escalated', 'कार्य आगे भेजा गया', 'काम वरिष्ठांकडे पाठवले'),
    L(
      '{{userName}} escalated {{title}}: {{comment}}',
      '{{userName}} ने {{title}} आगे भेजा: {{comment}}',
      '{{userName}} यांनी {{title}} वरिष्ठांकडे पाठवले: {{comment}}',
    ),
    { link: taskLink, hint: 'next manager up the reporting chain + task creator (manual escalate, P9-B3)' },
  ),
  // ── expenses ──
  e(
    'expense.submitted',
    'EXPENSE',
    ['userName', 'number', 'amount'],
    ['number'],
    L('Expense claim submitted', 'खर्च दावा जमा', 'खर्च दावा सादर'),
    L(
      '{{userName}} submitted claim {{number}} ({{amount}})',
      '{{userName}} ने दावा {{number}} ({{amount}}) जमा किया',
      '{{userName}} यांनी दावा {{number}} ({{amount}}) सादर केला',
    ),
    { link: expLink, hint: 'approver (no rule)' },
  ),
  e(
    'expense.decided',
    'EXPENSE',
    ['number', 'period', 'status', 'comment'],
    ['number', 'status'],
    L('Expense claim decided', 'खर्च दावे पर निर्णय', 'खर्च दाव्यावर निर्णय'),
    // simulator round 3: the one decision notice of a claim (approval.decided is not sent beside it)
    L(
      'Claim {{number}} ({{period}}): {{status}}. {{comment}}',
      'दावा {{number}} ({{period}}): {{status}}। {{comment}}',
      'दावा {{number}} ({{period}}): {{status}}. {{comment}}',
    ),
    { link: expLink, hint: 'claimant' },
  ),
  e(
    'expense.returned',
    'EXPENSE',
    ['number', 'comment'],
    ['number'],
    L('Expense claim returned', 'खर्च दावा वापस भेजा', 'खर्च दावा परत पाठवला'),
    L(
      'Claim {{number}} was returned: {{comment}}',
      'दावा {{number}} वापस भेजा गया: {{comment}}',
      'दावा {{number}} परत पाठवला: {{comment}}',
    ),
    { link: expLink, hint: 'claimant' },
  ),
  e(
    'expense.paid',
    'EXPENSE',
    ['number'],
    ['number'],
    L('Expense claim paid', 'खर्च दावा भुगतान', 'खर्च दावा अदा'),
    L('Claim {{number}} was marked paid', 'दावा {{number}} का भुगतान हुआ', 'दावा {{number}} अदा केला'),
    { link: expLink, hint: 'claimant' },
  ),
  // ── workflow side effects (any entity) ──
  e(
    'workflow.notify',
    'WORKFLOW_UPDATE',
    ['entityKey', 'action', 'state', 'title'],
    [],
    L('Record updated', 'रिकॉर्ड अपडेट', 'नोंद अद्ययावत'),
    L('{{title}}: {{action}} → {{state}}', '{{title}}: {{action}} → {{state}}', '{{title}}: {{action}} → {{state}}'),
    {
      link: recordLink,
      hint: 'workflow notify side effect (OWNER / ACTOR / MANAGER); a configured template key in this catalogue is used instead',
    },
  ),
  e(
    'workflow.sla_reminder',
    'WORKFLOW_UPDATE',
    ['title', 'state', 'dueAt'],
    ['dueAt'],
    L('Time limit soon', 'समय-सीमा निकट', 'मुदत जवळ'),
    L(
      '{{title}} must leave {{state}} by {{dueAt}}',
      '{{title}} को {{dueAt}} तक {{state}} से आगे बढ़ाना है',
      '{{title}} {{dueAt}} पर्यंत {{state}} मधून पुढे न्यायचे आहे',
    ),
    { link: recordLink, hint: 'record owner (half of the SLA time)' },
  ),
  e(
    'workflow.sla_breached',
    'WORKFLOW_UPDATE',
    ['title', 'state'],
    [],
    L('Time limit passed', 'समय-सीमा पार', 'मुदत संपली'),
    L(
      '{{title}} has been in {{state}} longer than allowed',
      '{{title}} अनुमत समय से अधिक {{state}} में है',
      '{{title}} परवानगीपेक्षा जास्त वेळ {{state}} मध्ये आहे',
    ),
    { link: recordLink, hint: 'record owner + manager' },
  ),
  // ── security / organization / platform ──
  e(
    'security.new_device_login',
    'NEW_DEVICE_LOGIN',
    ['device', 'platform', 'model'],
    ['device'],
    L('New device sign-in', 'नए डिवाइस से लॉगिन', 'नवीन डिव्हाइसवरून लॉगिन'),
    L(
      'Your account was signed in on a new device: {{device}}',
      'आपके खाते में नए डिवाइस से लॉगिन हुआ: {{device}}',
      'तुमच्या खात्यात नवीन डिव्हाइसवरून लॉगिन झाले: {{device}}',
    ),
    { urgent: true, hint: 'the user' },
  ),
  e(
    'security.alert',
    'SECURITY_ALERT',
    ['reason'],
    [],
    L('Security alert', 'सुरक्षा अलर्ट', 'सुरक्षा इशारा'),
    L(
      'Unusual activity on your account: {{reason}}',
      'आपके खाते पर असामान्य गतिविधि: {{reason}}',
      'तुमच्या खात्यावर असामान्य हालचाल: {{reason}}',
    ),
    { urgent: true, hint: 'the user (password reset, suspicious login, refresh-token reuse)' },
  ),
  e(
    'org.suspended',
    'ORG_SUSPENDED',
    ['status'],
    [],
    L('Organization status changed', 'संगठन की स्थिति बदली', 'संस्थेची स्थिती बदलली'),
    L('Your organization is now {{status}}', 'आपका संगठन अब {{status}} है', 'तुमची संस्था आता {{status}} आहे'),
    { urgent: true, hint: 'organization admins' },
  ),
  e(
    'platform.app_update',
    'APP_UPDATE',
    ['version', 'platform'],
    ['version'],
    L('App update available', 'ऐप अपडेट उपलब्ध', 'ॲप अपडेट उपलब्ध'),
    L(
      'Version {{version}} is available for {{platform}}',
      '{{platform}} के लिए संस्करण {{version}} उपलब्ध है',
      '{{platform}} साठी आवृत्ती {{version}} उपलब्ध आहे',
    ),
    { hint: 'everyone in the organization' },
  ),
  e(
    'platform.maintenance',
    'MAINTENANCE',
    ['message'],
    [],
    L('Maintenance', 'रखरखाव', 'देखभाल'),
    L('{{message}}', '{{message}}', '{{message}}'),
    { urgent: true, hint: 'everyone in the organization' },
  ),
  // ── Phase 9 audit P9-B2: I.8 events without a template before ──
  e(
    'plan.published',
    'PLAN_NEW',
    ['date'],
    ['date'],
    L('New plan', 'नया प्लान', 'नवीन प्लॅन'),
    L('Your plan from {{date}} is ready', '{{date}} से आपका प्लान तैयार है', '{{date}} पासूनचा तुमचा प्लॅन तयार आहे'),
    { link: planLink, hint: 'plan owner (daily publish, weekly / monthly publish)' },
  ),
  e(
    'plan.submitted',
    'PLAN_SUBMITTED',
    ['date', 'ownerName'],
    ['date'],
    L('Plan submitted', 'प्लान जमा', 'प्लॅन सादर'),
    L(
      '{{ownerName}} submitted the plan from {{date}}',
      '{{ownerName}} ने {{date}} से प्लान जमा किया',
      '{{ownerName}} यांनी {{date}} पासूनचा प्लॅन सादर केला',
    ),
    { link: planLink, hint: "owner's manager when no approval rule applies (with a rule: approval.requested)" },
  ),
  e(
    'plan.approved',
    'PLAN_APPROVED',
    ['date'],
    ['date'],
    L('Plan approved', 'प्लान स्वीकृत', 'प्लॅन मंजूर'),
    L('Your plan from {{date}} was approved', '{{date}} से आपका प्लान स्वीकृत हुआ', '{{date}} पासूनचा तुमचा प्लॅन मंजूर झाला'),
    { link: planLink, hint: 'plan owner when someone else submitted it' },
  ),
  e(
    'plan.rejected',
    'PLAN_REJECTED',
    ['date', 'comment'],
    ['date'],
    L('Plan rejected', 'प्लान अस्वीकृत', 'प्लॅन नामंजूर'),
    // simulator part 2 N6: with the reason given
    L(
      'Your plan from {{date}} was rejected. {{comment}}',
      '{{date}} से आपका प्लान अस्वीकृत हुआ। {{comment}}',
      '{{date}} पासूनचा तुमचा प्लॅन नामंजूर झाला. {{comment}}',
    ),
    {
      link: { route: 'plans', params: { id: 'planId', date: 'date' } },
      hint: 'plan owner when someone else submitted it',
    },
  ),
  e(
    'plan.cancelled',
    'WORKFLOW_UPDATE',
    ['date'],
    ['date'],
    L('Plan cancelled', 'प्लान रद्द', 'प्लॅन रद्द'),
    L('Your plan from {{date}} was cancelled', '{{date}} से आपका प्लान रद्द हुआ', '{{date}} पासूनचा तुमचा प्लॅन रद्द झाला'),
    {
      link: planLink,
      hint: 'owner of an own daily plan the system cancelled (week covers, non-working day, nothing left to visit)',
    },
  ),
  e(
    'assignment.new',
    'ASSIGNMENT_NEW',
    ['kind', 'name', 'count', 'from'],
    [],
    L('New assignment', 'नया असाइनमेंट', 'नवीन नेमणूक'),
    L(
      'New {{kind}} assigned to you: {{name}}',
      'आपको नया {{kind}} सौंपा गया: {{name}}',
      'तुम्हाला नवीन {{kind}} सोपवले: {{name}}',
    ),
    {
      link: { route: 'plans', params: {} },
      hint: 'the person (beat assignment, customers reassigned to them, transfer)',
    },
  ),
  e(
    'target.shortfall',
    'TARGET_SHORTFALL',
    // `name` (B10 review): the person or node of somebody else's target, for their manager; empty in one's own notice
    ['metric', 'achieved', 'target', 'name'],
    ['metric'],
    // P11-B190: the organization's own word for a target (terminology `target`), in a form that fits any word
    L('{{term.target}} shortfall', '{{term.target}}: प्रगति कम', '{{term.target}}: प्रगती कमी'),
    L(
      '{{name}} {{metric}}: {{achieved}} of {{target}} so far',
      '{{name}} {{metric}}: अब तक {{target}} में से {{achieved}}',
      // P11-B190 language review: "पैकी" does not follow a duration ("5 मिनिटे पैकी")
      '{{name}} {{metric}}: आतापर्यंत {{achieved}}, {{term.target}} {{target}}',
    ),
    {
      link: { route: 'targets', params: {} },
      hint: 'the owner of the target and their manager, who is told whose (Phase 11 shortfall job, policy targets.shortfall*)',
    },
  ),
  // ── Phase 11 (PHASE11_CONTRACT §6.7, §8.1) ──
  // Report name and job id only: no link to the file is ever sent (the file is fetched from the exports screen).
  e(
    'export.ready',
    'EXPORT_READY',
    ['report', 'jobId'],
    [],
    L('Export ready', 'एक्सपोर्ट तैयार', 'एक्सपोर्ट तयार'),
    L('Your export {{report}} is ready', 'आपका एक्सपोर्ट {{report}} तैयार है', 'तुमचा एक्सपोर्ट {{report}} तयार आहे'),
    { hint: 'the person who asked for the export' },
  ),
  e(
    'export.failed',
    'EXPORT_READY',
    ['report', 'jobId'],
    [],
    L('Export not created', 'एक्सपोर्ट नहीं बना', 'एक्सपोर्ट तयार झाला नाही'),
    L(
      'Your export {{report}} could not be created',
      'आपका एक्सपोर्ट {{report}} नहीं बन सका',
      'तुमचा एक्सपोर्ट {{report}} तयार होऊ शकला नाही',
    ),
    { hint: 'the person who asked for the export' },
  ),
  e(
    'policy.productive_rule_option',
    'PRODUCT_NOTICE',
    [],
    [],
    L('New rule for productive visits', 'उत्पादक विज़िट के लिए नया नियम', 'उत्पादक भेटींसाठी नवीन नियम'),
    L(
      'A {{term.visit}} can now also count as productive when a form was submitted or a task was finished. Your organization keeps its current rule until you change it in the Policy Center.',
      'अब कोई {{term.visit}} फ़ॉर्म जमा होने या कार्य पूरा होने पर भी उत्पादक गिनी जा सकती है। जब तक आप पॉलिसी सेंटर में इसे नहीं बदलते, आपके संगठन का मौजूदा नियम बना रहेगा।',
      'आता फॉर्म सादर झाल्यावर किंवा काम पूर्ण झाल्यावरही {{term.visit}} उत्पादक मोजली जाऊ शकते. तुम्ही पॉलिसी सेंटरमध्ये बदल करेपर्यंत तुमच्या संस्थेचा सध्याचा नियम कायम राहील.',
    ),
    {
      hint: 'holders of org.policy.manage in organizations that existed before Phase 11 (once, by the access migration)',
    },
  ),
  e(
    'kpi.definition_needed',
    'PRODUCT_NOTICE',
    [],
    [],
    L('Please define some figures again', 'कुछ आँकड़े फिर से तय करें', 'काही आकडे पुन्हा ठरवा'),
    L(
      'Some of your own figures could not be taken over by the new release and are switched off. Open the KPI settings to define them again. Closed weeks keep their values.',
      'आपके कुछ अपने आँकड़े नए संस्करण में नहीं लाए जा सके और बंद हैं। उन्हें फिर से तय करने के लिए KPI सेटिंग खोलें। बंद हो चुके सप्ताहों के मान वैसे ही रहेंगे।',
      'तुमचे काही स्वतःचे आकडे नवीन आवृत्तीत घेता आले नाहीत आणि ते बंद आहेत. ते पुन्हा ठरवण्यासाठी KPI सेटिंग उघडा. बंद झालेल्या आठवड्यांची मूल्ये तशीच राहतील.',
    ),
    { hint: 'holders of kpi.definition.manage when a KPI could not be taken over (once, by the Phase 11 upgrade)' },
  ),
  // Data: `roles` (names), `permissions` ({ en, hi, mr }: the catalogue labels), `roleId` when it is one role (the link
  // opens it; else the list of roles).
  e(
    'role.permissions_not_added',
    'PRODUCT_NOTICE',
    ['roles', 'permissions'],
    [],
    L('New permissions were not added to a role', 'नई अनुमतियाँ भूमिका में नहीं जोड़ी गईं', 'नवीन परवानग्या भूमिकेत जोडल्या नाहीत'),
    L(
      'The new release has new permissions. Roles that your organization changed were left as they are: {{roles}}. Not added: {{permissions}}. Open the role if you want to add them.',
      'नए संस्करण में नई अनुमतियाँ हैं। आपके संगठन की बदली हुई भूमिकाएँ वैसी ही रखी गई हैं: {{roles}}। नहीं जोड़ी गईं: {{permissions}}। इन्हें जोड़ना हो तो भूमिका खोलें।',
      'नवीन आवृत्तीत नवीन परवानग्या आहेत. तुमच्या संस्थेने बदललेल्या भूमिका आहेत तशाच ठेवल्या आहेत: {{roles}}. जोडल्या नाहीत: {{permissions}}. त्या जोडायच्या असल्यास भूमिका उघडा.',
    ),
    {
      link: { route: 'roles', params: { id: 'roleId' } },
      hint: 'holders of role.record.manage when a release left a role the organization edited alone (once per release)',
    },
  ),
  e(
    'subscription.expiring',
    'SUBSCRIPTION_EXPIRING',
    ['daysLeft', 'periodEnd'],
    ['daysLeft'],
    L('Subscription ending', 'सदस्यता समाप्त हो रही है', 'सदस्यता संपत आहे'),
    L(
      'Your subscription ends in {{daysLeft}} days ({{periodEnd}}). Contact Sumago to renew.',
      'आपकी सदस्यता {{daysLeft}} दिनों में ({{periodEnd}}) समाप्त होगी। नवीनीकरण के लिए Sumago से संपर्क करें।',
      'तुमची सदस्यता {{daysLeft}} दिवसांत ({{periodEnd}}) संपेल. नूतनीकरणासाठी Sumago शी संपर्क करा.',
    ),
    { mandatory: true, hint: 'organization admins (renewal reminders 30 / 15 / 7 / 1 days)' },
  ),
  e(
    'user.role_changed',
    'ROLE_CHANGE',
    ['roles'],
    [],
    L('Your access changed', 'आपकी पहुँच बदली', 'तुमचा प्रवेश बदलला'),
    L(
      'Your roles are now: {{roles}}. Sign in again if something is missing.',
      'आपकी भूमिकाएँ अब: {{roles}}। कुछ न दिखे तो फिर से साइन इन करें।',
      'तुमच्या भूमिका आता: {{roles}}. काही दिसत नसल्यास पुन्हा साइन इन करा.',
    ),
    { hint: 'the person whose roles changed' },
  ),
  e(
    'notification.test',
    'APP_UPDATE',
    ['userName', 'channel'],
    ['channel'],
    L('Test notification', 'परीक्षण सूचना', 'चाचणी सूचना'),
    L(
      'Hello {{userName}}, this is a test on {{channel}}',
      'नमस्ते {{userName}}, यह {{channel}} पर परीक्षण है',
      'नमस्कार {{userName}}, ही {{channel}} वर चाचणी आहे',
    ),
    { hint: 'the admin who sent it (event replaced by the chosen one)' },
  ),
];

/** Who did it when no person did (a workflow side effect, a job). */
export const SYSTEM_ACTOR = L('A workflow rule', 'एक वर्कफ़्लो नियम', 'एक वर्कफ्लो नियम');

/** security.alert `reason` per security event (simulator re-test: in the recipient's language). */
export const SECURITY_ALERT_REASONS: Record<string, Record<string, string>> = {
  'security.suspicious_login': L('Suspicious sign-in', 'संदिग्ध लॉगिन', 'संशयास्पद लॉगिन'),
  'security.password_reset': L('Password reset', 'पासवर्ड रीसेट', 'पासवर्ड रीसेट'),
  'security.refresh_token_reuse': L(
    'A signed-out session was used again',
    'लॉग आउट सत्र फिर से उपयोग हुआ',
    'लॉग आउट सत्र पुन्हा वापरले गेले',
  ),
};

export const CATALOGUE_BY_KEY = new Map(NOTIFICATION_CATALOGUE.map((c) => [c.key, c]));
export const NOTIFICATION_LOCALES = ['en', 'hi', 'mr'] as const;
export const NOTIFICATION_CHANNELS = ['IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/**
 * Template key used for a requested key: the key itself, `issue.<any action>` → `issue.transition`, any workflow notify
 * template not in the catalogue → `workflow.notify`. Null = unknown (dropped + logged; a test keeps producers listed).
 */
export function resolveTemplateKey(key: string): string | null {
  if (CATALOGUE_BY_KEY.has(key)) return key;
  if (key.startsWith('issue.')) return 'issue.transition';
  return null;
}

/** Scalar → text (objects render empty: templates only print scalars). */
export const scalar = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v) : '';

/** Variables used by a text (`{{name}}`; `{{term.x}}` excluded). */
export function textVariables(text: string): string[] {
  return [...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]!).filter((v) => !v.startsWith('term.'));
}

/** `{{var}}` + `{{term.<key>}}` rendering; unknown names render empty. */
export function renderText(text: string, vars: Record<string, unknown>, terms: Record<string, string> = {}): string {
  return text
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => {
      if (k.startsWith('term.')) return terms[k.slice(5)] ?? k.slice(5).replace(/_/g, ' ');
      return scalar(vars[k]);
    })
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Minutes since midnight of HH:MM. */
const mins = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/**
 * Quiet hours (A2.5): returns the end of the quiet window (epoch ms) when `now` (in `tz`) is inside [start, end)
 * — overnight windows (start > end) supported; null when outside or when start = end (off).
 */
export function quietUntil(now: Date, tz: string, start: string | null, end: string | null): Date | null {
  if (!start || !end || start === end) return null;
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now)
    .reduce<Record<string, string>>((a, p) => ({ ...a, [p.type]: p.value }), {});
  const cur = Number(parts.hour) * 60 + Number(parts.minute);
  const s = mins(start);
  const e = mins(end);
  const inside = s < e ? cur >= s && cur < e : cur >= s || cur < e;
  if (!inside) return null;
  const wait = (e - cur + 1440) % 1440 || 1440;
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000 + wait * 60_000);
}

/** Retry schedule of a failed delivery (attempt n → delay); after the last → DEAD. */
export const DELIVERY_BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];

/** Masks an address for logs / the delivery list (`98******10`, `ra***@example.com`, `tok…`). */
export function maskRecipient(s: string | null | undefined): string | null {
  if (!s) return null;
  if (s.includes('@')) {
    const [u, d] = s.split('@');
    return `${(u ?? '').slice(0, 2)}***@${d}`;
  }
  if (/^\+?\d{6,}$/.test(s)) return `${s.slice(0, 2)}${'*'.repeat(Math.max(0, s.length - 4))}${s.slice(-2)}`;
  return `${s.slice(0, 6)}…`;
}
