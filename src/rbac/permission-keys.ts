/**
 * Permission keys the CODE refers to (route decorators, sync entity checks, recipients). They are contract
 * identifiers of the permission catalogue (platform data, prisma/seed-rbac.ts), like error codes: which ROLE holds
 * them is tenant data, never code. A key listed here must exist in the catalogue (unit test).
 */
export const PERM = {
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
