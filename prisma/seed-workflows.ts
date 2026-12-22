/**
 * Default workflows (BUILD_GUIDE F.3.3, PHASE6_CONTRACT §4): seed data every organization can change in the workflow
 * studio. Consumers arrive in Phases 7–9 (beat plans, tasks, claims, verification, work orders); `visit` stays the
 * Phase 1 definition (seed-catalogue VISIT_WORKFLOW) until the Phase 7 visit engine republishes it.
 */
import type { WorkflowDefinition } from '../src/contracts/bootstrap.js';

const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });
type S = WorkflowDefinition['states'][number];
type T = WorkflowDefinition['transitions'][number];
const COLORS = { OPEN: '#64748B', IN_PROGRESS: '#2563EB', DONE: '#16A34A', CANCELLED: '#DC2626' } as const;
const st = (code: string, category: S['category'], labels: S['labels'], extra: Partial<S> = {}): S => ({
  code,
  category,
  labels,
  color: COLORS[category],
  ...extra,
});
const tr = (from: string, action: string, to: string, labels: T['labels'], extra: Partial<T> = {}): T => ({
  from,
  to,
  action,
  labels,
  ...extra,
});

const BEAT_PLAN: WorkflowDefinition = {
  states: [
    st('DRAFT', 'OPEN', L('Draft', 'ड्राफ़्ट', 'मसुदा'), { initial: true }),
    st('SUBMITTED', 'OPEN', L('Submitted', 'जमा किया', 'सादर केले')),
    st('PENDING_APPROVAL', 'OPEN', L('Pending approval', 'अनुमोदन लंबित', 'मंजुरी प्रलंबित')),
    st('APPROVED', 'IN_PROGRESS', L('Approved', 'स्वीकृत', 'मंजूर')),
    st('PUBLISHED', 'IN_PROGRESS', L('Published', 'प्रकाशित', 'प्रकाशित')),
    st('IN_PROGRESS', 'IN_PROGRESS', L('In progress', 'जारी', 'सुरू आहे')),
    st('LOCKED', 'IN_PROGRESS', L('Locked', 'लॉक', 'लॉक')),
    st('COMPLETED', 'DONE', L('Completed', 'पूर्ण', 'पूर्ण'), { terminal: true }),
    st('REJECTED', 'CANCELLED', L('Rejected', 'अस्वीकृत', 'नाकारले')),
    st('REVISION_REQUIRED', 'OPEN', L('Revision required', 'संशोधन आवश्यक', 'सुधारणा आवश्यक')),
    st('CANCELLED', 'CANCELLED', L('Cancelled', 'रद्द', 'रद्द'), { terminal: true }),
  ],
  transitions: [
    tr('DRAFT', 'submit', 'SUBMITTED', L('Submit', 'जमा करें', 'सादर करा')),
    tr('SUBMITTED', 'request_approval', 'PENDING_APPROVAL', L('Send for approval', 'अनुमोदन हेतु भेजें', 'मंजुरीसाठी पाठवा')),
    tr('PENDING_APPROVAL', 'approve', 'APPROVED', L('Approve', 'स्वीकृत करें', 'मंजूर करा')),
    tr('PENDING_APPROVAL', 'reject', 'REJECTED', L('Reject', 'अस्वीकार करें', 'नाकारा'), { reasonRequired: true }),
    tr('REJECTED', 'request_revision', 'REVISION_REQUIRED', L('Ask for revision', 'संशोधन माँगें', 'सुधारणा मागवा')),
    tr('REVISION_REQUIRED', 'reopen', 'DRAFT', L('Reopen', 'फिर से खोलें', 'पुन्हा उघडा')),
    tr('APPROVED', 'publish', 'PUBLISHED', L('Publish', 'प्रकाशित करें', 'प्रकाशित करा')),
    tr('PUBLISHED', 'start', 'IN_PROGRESS', L('Start', 'शुरू करें', 'सुरू करा')),
    tr('PUBLISHED', 'lock', 'LOCKED', L('Lock', 'लॉक करें', 'लॉक करा'), { reasonRequired: true }),
    tr('LOCKED', 'unlock', 'PUBLISHED', L('Unlock', 'अनलॉक करें', 'अनलॉक करा'), { reasonRequired: true }),
    tr('IN_PROGRESS', 'complete', 'COMPLETED', L('Complete', 'पूर्ण करें', 'पूर्ण करा')),
    ...['DRAFT', 'SUBMITTED', 'APPROVED', 'PUBLISHED'].map((f) =>
      tr(f, 'cancel', 'CANCELLED', L('Cancel', 'रद्द करें', 'रद्द करा'), { reasonRequired: true }),
    ),
  ],
};

/**
 * Task workflow v2 (PHASE9_CONTRACT §7): accept / start / submit by the assignee (task.record.execute), close / return
 * by a supervisor in scope (task.record.close), cancel by the creator or scope (task.record.create). Data, not code.
 */
const EXEC = { permissions: ['task.record.execute'] };
const TASK: WorkflowDefinition = {
  states: [
    st('OPEN', 'OPEN', L('Open', 'खुला', 'उघडे'), { initial: true }),
    st('ACCEPTED', 'OPEN', L('Accepted', 'स्वीकार किया', 'स्वीकारले')),
    st('IN_PROGRESS', 'IN_PROGRESS', L('In progress', 'जारी', 'सुरू आहे')),
    st('SUBMITTED', 'IN_PROGRESS', L('Submitted', 'जमा किया', 'सादर केले')),
    st('CLOSED', 'DONE', L('Closed', 'बंद', 'बंद'), { terminal: true }),
    st('CANCELLED', 'CANCELLED', L('Cancelled', 'रद्द', 'रद्द'), { terminal: true }),
  ],
  transitions: [
    tr('OPEN', 'accept', 'ACCEPTED', L('Accept', 'स्वीकार करें', 'स्वीकारा'), EXEC),
    tr('ACCEPTED', 'start', 'IN_PROGRESS', L('Start', 'शुरू करें', 'सुरू करा'), EXEC),
    tr('IN_PROGRESS', 'submit', 'SUBMITTED', L('Submit', 'जमा करें', 'सादर करा'), { ...EXEC, evidence: {} }),
    tr('SUBMITTED', 'close', 'CLOSED', L('Close', 'बंद करें', 'बंद करा'), { permissions: ['task.record.close'] }),
    tr('SUBMITTED', 'return', 'IN_PROGRESS', L('Return', 'लौटाएँ', 'परत करा'), {
      permissions: ['task.record.close'],
      reasonRequired: true,
    }),
    ...['OPEN', 'ACCEPTED', 'IN_PROGRESS'].map((from) =>
      tr(from, 'cancel', 'CANCELLED', L('Cancel', 'रद्द करें', 'रद्द करा'), {
        permissions: ['task.record.create'],
        reasonRequired: true,
      }),
    ),
    // Phase 9 audit P9-B3 (v2): manual escalation — the state stays, the task goes one manager further up the
    // assignee's reporting chain each time (history + notification task.escalated); the code runs it by action name.
    ...['OPEN', 'ACCEPTED', 'IN_PROGRESS', 'SUBMITTED'].map((from) =>
      tr(from, 'escalate', from, L('Escalate', 'आगे भेजें', 'वरिष्ठांकडे पाठवा'), {
        // the assignee (execute, own task only) or a manager in scope (escalate)
        permissions: ['task.record.escalate', 'task.record.execute'],
        reasonRequired: true,
      }),
    ),
  ],
};

/**
 * Expense claim workflow v2 (PHASE9_CONTRACT §8): the owner submits / withdraws (exp.claim.submit); approve / reject /
 * return through the approval engine (core entity expense_claim) or manually (exp.claim.approve); mark_paid
 * (exp.claim.export). Data, not code.
 */
const OWNER = { permissions: ['exp.claim.submit'] };
const APPROVER = { permissions: ['exp.claim.approve'] };
const EXPENSE_CLAIM: WorkflowDefinition = {
  states: [
    st('DRAFT', 'OPEN', L('Draft', 'ड्राफ़्ट', 'मसुदा'), { initial: true }),
    st('SUBMITTED', 'IN_PROGRESS', L('Submitted', 'जमा किया', 'सादर केले')),
    st('APPROVED', 'IN_PROGRESS', L('Approved', 'स्वीकृत', 'मंजूर')),
    st('PAID', 'DONE', L('Paid', 'भुगतान हुआ', 'दिले'), { terminal: true }),
    st('REJECTED', 'CANCELLED', L('Rejected', 'अस्वीकृत', 'नाकारले'), { terminal: true }),
    st('CANCELLED', 'CANCELLED', L('Cancelled', 'रद्द', 'रद्द'), { terminal: true }),
  ],
  transitions: [
    tr('DRAFT', 'submit', 'SUBMITTED', L('Submit', 'जमा करें', 'सादर करा'), OWNER),
    tr('DRAFT', 'withdraw', 'CANCELLED', L('Discard', 'हटाएँ', 'रद्द करा'), OWNER),
    tr('SUBMITTED', 'withdraw', 'DRAFT', L('Withdraw', 'वापस लें', 'मागे घ्या'), OWNER),
    tr('SUBMITTED', 'approve', 'APPROVED', L('Approve', 'स्वीकृत करें', 'मंजूर करा'), APPROVER),
    tr('SUBMITTED', 'reject', 'REJECTED', L('Reject', 'अस्वीकार करें', 'नाकारा'), { ...APPROVER, reasonRequired: true }),
    tr('SUBMITTED', 'return', 'DRAFT', L('Return', 'लौटाएँ', 'परत करा'), { ...APPROVER, reasonRequired: true }),
    tr('APPROVED', 'mark_paid', 'PAID', L('Mark paid', 'भुगतान दर्ज करें', 'दिले म्हणून नोंदवा'), {
      permissions: ['exp.claim.export'],
    }),
  ],
};

const CUSTOMER_VERIFICATION: WorkflowDefinition = {
  states: [
    st('PENDING_VERIFICATION', 'OPEN', L('Pending verification', 'सत्यापन लंबित', 'पडताळणी प्रलंबित'), {
      initial: true,
    }),
    st('VERIFIED', 'DONE', L('Verified', 'सत्यापित', 'पडताळले'), { terminal: true }),
    st('REJECTED', 'CANCELLED', L('Rejected', 'अस्वीकृत', 'नाकारले'), { terminal: true }),
  ],
  transitions: [
    tr('PENDING_VERIFICATION', 'verify', 'VERIFIED', L('Verify', 'सत्यापित करें', 'पडताळा')),
    tr('PENDING_VERIFICATION', 'reject', 'REJECTED', L('Reject', 'अस्वीकार करें', 'नाकारा'), {
      reasonRequired: true,
    }),
  ],
};

const WORK_ORDER: WorkflowDefinition = {
  states: [
    st('TRAVEL', 'OPEN', L('Travelling', 'यात्रा में', 'प्रवासात'), { initial: true }),
    st('STARTED', 'IN_PROGRESS', L('Started', 'शुरू', 'सुरू')),
    st('ON_HOLD', 'IN_PROGRESS', L('On hold', 'रुका हुआ', 'थांबवलेले')),
    st('COMPLETED', 'DONE', L('Completed', 'पूर्ण', 'पूर्ण'), { terminal: true }),
  ],
  transitions: [
    tr('TRAVEL', 'start', 'STARTED', L('Start', 'शुरू करें', 'सुरू करा'), { evidence: { gps: true } }),
    tr('STARTED', 'hold', 'ON_HOLD', L('Hold', 'रोकें', 'थांबवा'), { reasonRequired: true }),
    tr('ON_HOLD', 'resume', 'STARTED', L('Resume', 'फिर शुरू करें', 'पुन्हा सुरू करा')),
    tr('STARTED', 'complete', 'COMPLETED', L('Complete', 'पूर्ण करें', 'पूर्ण करा'), {
      evidence: { photo: true, signature: true },
    }),
  ],
};

/**
 * Phase 8 plan workflow (PHASE8_CONTRACT §2): monthly / weekly / daily plans. DRAFT → submit → SUBMITTED → approve →
 * APPROVED → start / publish → IN_PROGRESS → complete → COMPLETED; SUBMITTED → reject → REJECTED → reopen → DRAFT
 * (correction) → resubmit; withdraw takes a submitted plan back. A daily plan is published from DRAFT (or APPROVED).
 * The ACTION keys are the API contract (POST /admin/plans/:id/transitions); states, labels, permissions and reasons are
 * organization data. Approval routing: the approval engine (rule on entity `plan`, action `submit`).
 */
const PLAN: WorkflowDefinition = {
  states: [
    st('DRAFT', 'OPEN', L('Draft', 'ड्राफ़्ट', 'मसुदा'), { initial: true }),
    st('SUBMITTED', 'OPEN', L('Submitted', 'जमा किया', 'सादर केले'), { color: '#D97706' }),
    st('APPROVED', 'IN_PROGRESS', L('Approved', 'स्वीकृत', 'मंजूर')),
    st('IN_PROGRESS', 'IN_PROGRESS', L('In progress', 'जारी', 'सुरू आहे'), { color: '#0F766E' }),
    st('COMPLETED', 'DONE', L('Completed', 'पूर्ण', 'पूर्ण'), { terminal: true }),
    st('REJECTED', 'CANCELLED', L('Rejected', 'अस्वीकृत', 'नाकारले')),
    st('CANCELLED', 'CANCELLED', L('Cancelled', 'रद्द', 'रद्द'), { terminal: true }),
  ],
  transitions: [
    tr('DRAFT', 'submit', 'SUBMITTED', L('Submit', 'जमा करें', 'सादर करा'), { permissions: ['plan.record.submit'] }),
    tr('SUBMITTED', 'withdraw', 'DRAFT', L('Withdraw', 'वापस लें', 'मागे घ्या'), { permissions: ['plan.record.submit'] }),
    tr('SUBMITTED', 'approve', 'APPROVED', L('Approve', 'स्वीकृत करें', 'मंजूर करा'), {
      permissions: ['plan.record.approve'],
    }),
    tr('SUBMITTED', 'reject', 'REJECTED', L('Reject', 'अस्वीकार करें', 'नाकारा'), {
      permissions: ['plan.record.approve'],
      reasonRequired: true,
    }),
    tr('REJECTED', 'reopen', 'DRAFT', L('Correct and resubmit', 'सुधारें और फिर जमा करें', 'दुरुस्त करून पुन्हा सादर करा'), {
      permissions: ['plan.record.edit', 'plan.record.submit'],
    }),
    // only daily plans are published straight from DRAFT (weekly / monthly plans go through submit → approve)
    tr('DRAFT', 'publish', 'IN_PROGRESS', L('Publish', 'प्रकाशित करें', 'प्रकाशित करा'), {
      permissions: ['plan.record.publish'],
      guard: { '==': [{ var: 'kind' }, 'DAY'] },
    }),
    tr('APPROVED', 'publish', 'IN_PROGRESS', L('Publish', 'प्रकाशित करें', 'प्रकाशित करा'), {
      permissions: ['plan.record.publish'],
    }),
    tr('APPROVED', 'start', 'IN_PROGRESS', L('Start', 'शुरू करें', 'सुरू करा'), { permissions: ['plan.record.publish'] }),
    tr('IN_PROGRESS', 'complete', 'COMPLETED', L('Complete', 'पूर्ण करें', 'पूर्ण करा'), {
      permissions: ['period.record.close'],
    }),
    ...['DRAFT', 'SUBMITTED', 'APPROVED'].map((f) =>
      tr(f, 'cancel', 'CANCELLED', L('Cancel', 'रद्द करें', 'रद्द करा'), {
        permissions: ['plan.record.edit'],
        reasonRequired: true,
      }),
    ),
  ],
};

/** Phase 8 issue workflow (PHASE8_CONTRACT §5.5): OPEN → IN_PROGRESS → RESOLVED → CLOSED; resolved issues reopen. */
const ISSUE: WorkflowDefinition = {
  states: [
    st('OPEN', 'OPEN', L('Open', 'खुला', 'उघडे'), { initial: true }),
    st('IN_PROGRESS', 'IN_PROGRESS', L('In progress', 'जारी', 'सुरू आहे')),
    st('RESOLVED', 'DONE', L('Resolved', 'हल हुआ', 'सुटले')),
    st('CLOSED', 'DONE', L('Closed', 'बंद', 'बंद'), { terminal: true }),
  ],
  transitions: [
    tr('OPEN', 'start', 'IN_PROGRESS', L('Start work', 'काम शुरू करें', 'काम सुरू करा'), {
      permissions: ['issue.record.respond'],
    }),
    tr('OPEN', 'resolve', 'RESOLVED', L('Resolve', 'हल करें', 'सोडवा'), {
      permissions: ['issue.record.respond'],
      reasonRequired: true,
    }),
    tr('IN_PROGRESS', 'resolve', 'RESOLVED', L('Resolve', 'हल करें', 'सोडवा'), {
      permissions: ['issue.record.respond'],
      reasonRequired: true,
    }),
    tr('RESOLVED', 'reopen', 'OPEN', L('Reopen', 'फिर खोलें', 'पुन्हा उघडा'), { reasonRequired: true }),
    tr('RESOLVED', 'close', 'CLOSED', L('Close', 'बंद करें', 'बंद करा')),
  ],
};

/**
 * Phase 8 review (M9): target lifecycle as a workflow. DRAFT —publish→ PUBLISHED (no approval rule) or —submit→
 * PENDING_APPROVAL (a rule on entity `target`, action `publish`, matched) —approve / reject (engine outcome)→ PUBLISHED /
 * DRAFT; PUBLISHED —unpublish→ DRAFT. Action keys are the contract; states, labels, permissions are organization data.
 * "In force" = a state of category IN_PROGRESS.
 */
const TARGET: WorkflowDefinition = {
  states: [
    st('DRAFT', 'OPEN', L('Draft', 'ड्राफ़्ट', 'मसुदा'), { initial: true }),
    st('PENDING_APPROVAL', 'OPEN', L('Waiting for approval', 'अनुमोदन की प्रतीक्षा', 'मंजुरीच्या प्रतीक्षेत'), {
      color: '#D97706',
    }),
    st('PUBLISHED', 'IN_PROGRESS', L('Published', 'प्रकाशित', 'प्रकाशित'), { color: '#16A34A' }),
  ],
  transitions: [
    tr('DRAFT', 'publish', 'PUBLISHED', L('Publish', 'प्रकाशित करें', 'प्रकाशित करा'), {
      permissions: ['target.record.publish'],
    }),
    tr('DRAFT', 'submit', 'PENDING_APPROVAL', L('Send for approval', 'अनुमोदन के लिए भेजें', 'मंजुरीसाठी पाठवा'), {
      permissions: ['target.record.publish'],
    }),
    tr('PENDING_APPROVAL', 'approve', 'PUBLISHED', L('Approve', 'स्वीकृत करें', 'मंजूर करा')),
    tr('PENDING_APPROVAL', 'reject', 'DRAFT', L('Reject', 'अस्वीकार करें', 'नाकारा')),
    tr('PUBLISHED', 'unpublish', 'DRAFT', L('Unpublish', 'अप्रकाशित करें', 'अप्रकाशित करा'), {
      permissions: ['target.record.publish'],
    }),
  ],
};

/** key → labels + definition (visit excluded: see the file comment). */
/**
 * Phase 9 (§3.4): an attendance correction request. The approval engine routes `request` (PENDING → APPROVED); the
 * labels of the states and actions are data (the request has no editable life of its own beyond these).
 */
const ATTENDANCE_CORRECTION: WorkflowDefinition = {
  states: [
    st('PENDING', 'OPEN', L('Pending', 'लंबित', 'प्रलंबित'), { initial: true }),
    st('APPROVED', 'DONE', L('Approved', 'स्वीकृत', 'मंजूर'), { terminal: true }),
    st('REJECTED', 'CANCELLED', L('Rejected', 'अस्वीकृत', 'नाकारले'), { terminal: true }),
    st('CANCELLED', 'CANCELLED', L('Cancelled', 'रद्द', 'रद्द'), { terminal: true }),
  ],
  transitions: [
    tr('PENDING', 'request', 'APPROVED', L('Correct attendance', 'उपस्थिति सुधारें', 'उपस्थिती दुरुस्त करा')),
    tr('PENDING', 'reject', 'REJECTED', L('Reject', 'अस्वीकार करें', 'नाकारा'), { reasonRequired: true }),
    tr('PENDING', 'cancel', 'CANCELLED', L('Cancel', 'रद्द करें', 'रद्द करा')),
  ],
};

const LEAVE_REQUEST: WorkflowDefinition = {
  states: [
    st('PENDING', 'OPEN', L('Pending', 'लंबित', 'प्रलंबित'), { initial: true }),
    st('APPROVED', 'DONE', L('Approved', 'स्वीकृत', 'मंजूर')),
    st('REJECTED', 'CANCELLED', L('Rejected', 'अस्वीकृत', 'नाकारले'), { terminal: true }),
    st('CANCELLED', 'CANCELLED', L('Cancelled', 'रद्द', 'रद्द'), { terminal: true }),
  ],
  transitions: [
    tr('PENDING', 'request', 'APPROVED', L('Approve leave', 'छुट्टी स्वीकृत करें', 'रजा मंजूर करा')),
    tr('PENDING', 'reject', 'REJECTED', L('Reject', 'अस्वीकार करें', 'नाकारा'), { reasonRequired: true }),
    tr('PENDING', 'cancel', 'CANCELLED', L('Withdraw', 'वापस लें', 'मागे घ्या')),
    tr('APPROVED', 'cancel_approved', 'CANCELLED', L('Cancel approved leave', 'स्वीकृत छुट्टी रद्द करें', 'मंजूर रजा रद्द करा')),
  ],
};

export const DEFAULT_WORKFLOWS: { key: string; labels: ReturnType<typeof L>; definition: WorkflowDefinition }[] = [
  { key: 'beat_plan', labels: L('Beat plan', 'बीट प्लान', 'बीट प्लॅन'), definition: BEAT_PLAN },
  { key: 'task', labels: L('Task', 'कार्य', 'कार्य'), definition: TASK },
  { key: 'expense_claim', labels: L('Expense claim', 'व्यय दावा', 'खर्च दावा'), definition: EXPENSE_CLAIM },
  {
    key: 'customer_verification',
    labels: L('Customer verification', 'ग्राहक सत्यापन', 'ग्राहक पडताळणी'),
    definition: CUSTOMER_VERIFICATION,
  },
  { key: 'work_order', labels: L('Work order', 'वर्क ऑर्डर', 'वर्क ऑर्डर'), definition: WORK_ORDER },
  // Phase 8
  { key: 'plan', labels: L('Plan', 'प्लान', 'प्लॅन'), definition: PLAN },
  { key: 'issue', labels: L('Issue', 'समस्या', 'अडचण'), definition: ISSUE },
  { key: 'target', labels: L('Target', 'लक्ष्य', 'लक्ष्य'), definition: TARGET },
  // Phase 9
  {
    key: 'attendance_correction',
    labels: L('Attendance correction', 'उपस्थिति सुधार', 'उपस्थिती दुरुस्ती'),
    definition: ATTENDANCE_CORRECTION,
  },
  { key: 'leave_request', labels: L('Leave request', 'छुट्टी अनुरोध', 'रजा विनंती'), definition: LEAVE_REQUEST },
];
export const VISIT_WORKFLOW_LABELS = L('Visit', 'विज़िट', 'भेट');
