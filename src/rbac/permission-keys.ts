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
  auditView: 'audit.log.view',
} as const;
export type PermKey = (typeof PERM)[keyof typeof PERM];

/**
 * Any-of permission sets of each sync push operation and pull dataset (PHASE4_CONTRACT §11 — the same sets gate the
 * mobile screens). A Mobile-only field role holds the MOBILE keys; web / both roles hold the record keys.
 */
export const SYNC_PUSH_PERMISSIONS: Record<'customer' | 'visit' | 'attendance', Record<string, readonly string[]>> = {
  customer: {
    CREATE: [PERM.customerFieldCreate, PERM.customerCreate],
    UPDATE: [PERM.customerEdit, PERM.customerFieldCreate],
    DELETE: [PERM.customerEdit, PERM.customerFieldCreate],
    ACTION: [PERM.customerEdit, PERM.customerFieldCreate],
  },
  visit: {
    CREATE: [PERM.visitExecute, PERM.visitUnplanned],
    UPDATE: [PERM.visitExecute],
    DELETE: [PERM.visitExecute],
    ACTION: [PERM.visitExecute],
  },
  attendance: {
    CREATE: [PERM.attendanceMark],
    UPDATE: [PERM.attendanceMark],
    DELETE: [PERM.attendanceMark],
    ACTION: [PERM.attendanceMark],
  },
};
export const SYNC_PULL_PERMISSIONS: Record<'customers' | 'visits' | 'attendance', readonly string[]> = {
  customers: [PERM.customerView, PERM.customerFieldCreate, PERM.visitExecute],
  visits: [PERM.visitView, PERM.visitExecute],
  attendance: [PERM.attendanceView, PERM.attendanceMark],
};

/**
 * Portal access permission of each navigation surface (contract identifiers of the catalogue): a user sees a surface
 * only while holding its portal key; items then filter by their own any-of keys + module.
 */
export const NAV_SURFACE_ACCESS: Record<string, string> = {
  WEB_ORG: 'portal.org.access',
  WEB_MANAGER: 'portal.manager.access',
  WEB_EMPLOYEE: 'portal.employee.access',
  MOBILE_TAB: PERM.mobileAccess,
  MOBILE_DRAWER: PERM.mobileAccess,
};
