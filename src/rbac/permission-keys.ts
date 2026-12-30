import type { SyncEntity } from '../contracts/sync.js';
/**
 * Permission keys the CODE refers to (route decorators, sync entity checks, recipients). They are contract
 * identifiers of the permission catalogue (platform data, prisma/seed-rbac.ts), like error codes: which ROLE holds
 * them is tenant data, never code. A key listed here must exist in the catalogue (unit test).
 */
export const PERM = {
  mobileAccess: 'portal.mobile.access',
  orgProfileView: 'org.profile.view',
  orgProfileManage: 'org.profile.manage',
  orgPolicyManage: 'org.policy.manage',
  employeeView: 'employee.record.view',
  employeeCreate: 'employee.record.create',
  employeeEdit: 'employee.record.edit',
  employeeDeactivate: 'employee.record.deactivate',
  roleView: 'role.record.view',
  roleManage: 'role.record.manage',
  deviceView: 'device.record.view',
  deviceRevoke: 'device.record.revoke',
  deviceWipe: 'device.record.wipe',
  customerView: 'customer.record.view',
  customerCreate: 'customer.record.create',
  customerFieldCreate: 'customer.field.create',
  customerEdit: 'customer.record.edit',
  visitView: 'visit.record.view',
  visitExecute: 'visit.record.create',
  visitUnplanned: 'visit.unplanned.create',
  attendanceView: 'att.record.view',
  attendanceMark: 'att.record.mark',
  reportExport: 'report.export.run',
  // Phase 11 (§8.4)
  dashboardOrgView: 'dashboard.org.view',
  dashboardTeamView: 'dashboard.team.view',
  reportStandardView: 'report.standard.view',
  kpiDefinitionManage: 'kpi.definition.manage',
  dashboardTemplateManage: 'dashboard.template.manage',
  reportViewShare: 'report.view.share',
  reportBuilderUse: 'report.builder.use',
  reportDataView: 'report.data.view',
  auditView: 'audit.log.view',
  auditExport: 'audit.log.export',
  hierarchyView: 'hierarchy.node.view',
  hierarchyNodeManage: 'hierarchy.node.manage',
  hierarchyLevelManage: 'hierarchy.level.manage',
  hierarchyAssign: 'hierarchy.assignment.manage',
  hierarchyRestructure: 'hierarchy.restructure.execute',
  hierarchyBackdate: 'org.hierarchy.backdate',
  territoryView: 'territory.node.view',
  territoryManage: 'territory.node.manage',
  mastersView: 'masters.list.view',
  mastersManage: 'masters.list.manage',
  terminologyManage: 'terminology.term.manage',
  customFieldManage: 'org.custom_field.manage',
  studioEntity: 'studio.entity.manage',
  studioForm: 'studio.form.manage',
  studioWorkflow: 'studio.workflow.manage',
  approvalRuleManage: 'approval.rule.manage',
  approvalInbox: 'approval.inbox.view',
  approvalAct: 'approval.request.act',
  approvalBulkAct: 'approval.request.bulk_act',
  approvalDelegate: 'approval.delegation.manage',
  formSubmissionView: 'form.submission.view',
  formSubmissionCreate: 'form.submission.create',
  // Phase 7
  calendarView: 'org.calendar.view',
  calendarManage: 'org.calendar.manage',
  // Phase 7 audit close-out
  orgModuleManage: 'org.module.manage',
  customerNoteCreate: 'customer.note.create',
  employeeImport: 'employee.record.import',
  employeeTransfer: 'employee.record.transfer',
  teamView: 'team.record.view',
  teamManage: 'team.record.manage',
  boundaryManage: 'territory.boundary.manage',
  geofenceView: 'geofence.record.view',
  geofenceManage: 'geofence.record.manage',
  customerVerify: 'customer.record.verify',
  customerExport: 'customer.record.export',
  customerImport: 'customer.record.import',
  customerReassign: 'customer.record.reassign',
  customerDeactivate: 'customer.record.deactivate',
  customerDuplicateReview: 'customer.duplicate.review',
  beatView: 'beat.record.view',
  beatManage: 'beat.record.manage',
  beatAssign: 'beat.assignment.manage',
  /** Transfer group "visits & plans" (Phase 8 rename of bpl.plan.reassign) */
  planReassign: 'exception.record.action',
  // Phase 8 (PHASE8_CONTRACT §7)
  planView: 'plan.record.view',
  planCreate: 'plan.record.create',
  planEdit: 'plan.record.edit',
  planSubmit: 'plan.record.submit',
  /** Phase 10 (§11.9.1): create / edit / submit / withdraw my own daily plan on the phone */
  planOwnCreate: 'plan.own.create',
  planApprove: 'plan.record.approve',
  planPublish: 'plan.record.publish',
  planChangeRequest: 'plan.change.request',
  planChangeApprove: 'plan.change.approve',
  planTemplateManage: 'plan.template.manage',
  targetView: 'target.record.view',
  targetEdit: 'target.record.edit',
  targetAllocate: 'target.record.allocate',
  targetPublish: 'target.record.publish',
  exceptionView: 'exception.record.view',
  exceptionAction: 'exception.record.action',
  replanManage: 'replan.record.manage',
  issueView: 'issue.record.view',
  issueCreate: 'issue.record.create',
  issueRespond: 'issue.record.respond',
  periodClose: 'period.record.close',
  // Phase 9 (PHASE9_CONTRACT §10.5)
  notifyCenterView: 'notify.center.view',
  notifyTemplateManage: 'notify.template.manage',
  notifyChannelManage: 'notify.channel.manage',
  gpsLiveView: 'gps.live.view',
  gpsTimelineView: 'gps.timeline.view',
  gpsAlertView: 'gps.alert.view',
  attCorrectionRequest: 'att.correction.request',
  attCorrectionApprove: 'att.correction.approve',
  leaveRequestCreate: 'leave.request.create',
  leaveRequestApprove: 'leave.request.approve',
  leaveBalanceManage: 'leave.balance.manage',
  visitJoint: 'visit.joint.create',
  taskView: 'task.record.view',
  taskCreate: 'task.record.create',
  taskExecute: 'task.record.execute',
  taskClose: 'task.record.close',
  taskEscalate: 'task.record.escalate',
  expClaimView: 'exp.claim.view',
  expClaimSubmit: 'exp.claim.submit',
  expClaimApprove: 'exp.claim.approve',
  expClaimExport: 'exp.claim.export',
  expPolicyManage: 'exp.policy.manage',
} as const;
export type PermKey = (typeof PERM)[keyof typeof PERM];

/**
 * Gate keys (contract identifiers) of the any-of permission sets shared by sync push / pull and the mobile navigation
 * (PHASE4_CONTRACT §11). WHICH permissions open a gate is platform data (`permission_gates`, prisma/seed-rbac.ts) —
 * only the keys live in code, like PERM. A key listed here must exist in the seed (unit test).
 */
export const GATE = {
  customers: 'mobile.customers',
  visits: 'mobile.visits',
  attendance: 'mobile.attendance',
  customerCreate: 'mobile.customer.create',
  customerEdit: 'mobile.customer.edit',
  visitCreate: 'mobile.visit.create',
  visitEdit: 'mobile.visit.edit',
  attendanceMark: 'mobile.attendance.mark',
  beats: 'mobile.beats',
  plans: 'mobile.plans',
  targets: 'mobile.targets',
  issues: 'mobile.issues',
  planChange: 'mobile.plan.change',
  planOwn: 'mobile.plan.own',
  // Phase 9 (§10.5)
  attendanceCorrection: 'mobile.attendance.correction',
  leave: 'mobile.leave',
  tracking: 'mobile.tracking',
  tasks: 'mobile.tasks',
  taskExecute: 'mobile.task.execute',
  expenses: 'mobile.expenses',
  expenseSubmit: 'mobile.expense.submit',
  // Phase 10 (PHASE10_CONTRACT §7.3)
  records: 'mobile.records',
  forms: 'mobile.forms',
} as const;
export type GateKey = (typeof GATE)[keyof typeof GATE];

/** Node action on one hierarchy tree: read (trees, levels, nodes, traversal, history, quotas) or node write. */
export type TreeAction = 'view' | 'manage';

/**
 * Gate of a node action on one tree (PHASE5_CONTRACT §11): `hierarchy.tree.<TREE_KEY>.<view|manage>`. WHICH permissions
 * open a tree is platform data (`permission_gates`); a tree without a gate is opened by the hierarchy key alone
 * (TREE_ACTION_BASE). Every key a tree gate may name must also be listed on the `/admin/hierarchy` route decorators
 * (TREE_ACTION_ANY), which are the coarse first check.
 */
export const treeGate = (treeKey: string, action: TreeAction) => `hierarchy.tree.${treeKey}.${action}`;
export const TREE_ACTION_BASE: Record<TreeAction, PermKey> = {
  view: PERM.hierarchyView,
  manage: PERM.hierarchyNodeManage,
};
export const TREE_ACTION_ANY: Record<TreeAction, readonly PermKey[]> = {
  view: [PERM.hierarchyView, PERM.territoryView],
  manage: [PERM.hierarchyNodeManage, PERM.territoryManage],
};

/** Gate of each sync push operation (entity × op). */
export const SYNC_PUSH_GATES: Record<SyncEntity, Record<string, GateKey>> = {
  customer: {
    CREATE: GATE.customerCreate,
    UPDATE: GATE.customerEdit,
    DELETE: GATE.customerEdit,
    ACTION: GATE.customerEdit,
  },
  visit: { CREATE: GATE.visitCreate, UPDATE: GATE.visitEdit, DELETE: GATE.visitEdit, ACTION: GATE.visitEdit },
  attendance: {
    CREATE: GATE.attendanceMark,
    UPDATE: GATE.attendanceMark,
    DELETE: GATE.attendanceMark,
    ACTION: GATE.attendanceMark,
  },
  attendance_correction: {
    CREATE: GATE.attendanceCorrection,
    UPDATE: GATE.attendanceCorrection,
    DELETE: GATE.attendanceCorrection,
    ACTION: GATE.attendanceCorrection,
  },
  leave_request: { CREATE: GATE.leave, UPDATE: GATE.leave, DELETE: GATE.leave, ACTION: GATE.leave },
  task: { CREATE: GATE.taskExecute, UPDATE: GATE.taskExecute, DELETE: GATE.taskExecute, ACTION: GATE.taskExecute },
  expense_claim: {
    CREATE: GATE.expenseSubmit,
    UPDATE: GATE.expenseSubmit,
    DELETE: GATE.expenseSubmit,
    ACTION: GATE.expenseSubmit,
  },
  // Phase 10: the gate opens the entity (any entity.<key>.* key); the handler checks entity.<key>.<action> itself
  entity_record: { CREATE: GATE.records, UPDATE: GATE.records, DELETE: GATE.records, ACTION: GATE.records },
  form_submission: { CREATE: GATE.forms, UPDATE: GATE.forms, DELETE: GATE.forms, ACTION: GATE.forms },
};
/** Gate of each scoped sync pull dataset (masters / terminology need only portal.mobile.access). */
export const SYNC_PULL_GATES: Partial<Record<string, GateKey>> = {
  customers: GATE.customers,
  visits: GATE.visits,
  attendance: GATE.attendance,
  beats: GATE.beats,
  plans: GATE.plans,
  leave: GATE.leave,
  tasks: GATE.tasks,
  expenses: GATE.expenses,
  entity_records: GATE.records,
};

/**
 * The permission that marks an organization administrator for system messages (onboarding invitation resend, quota
 * alerts): role.record.manage, which only the Org Admin template holds (review L5 / audit L-9).
 */
export const ORG_ADMIN_MARKER = PERM.roleManage;
