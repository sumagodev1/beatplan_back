import { z } from 'zod';
import { IsoDate, LanguageLabels } from './common.js';

/**
 * PHASE7_CONTRACT §2 / §11.2 — employees (users + employee_profiles), teams, employee territories (TERRITORY-tree
 * node assignments), profile corrections. Every write carries `reason` (audited).
 */
const Reason = z.string().trim().min(1).max(500);
const Code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'letters, digits, _ . -; up to 64 characters');
const MasterCode = z.string().trim().min(1).max(64);
const Mobile = z.string().regex(/^[6-9]\d{9}$/, '10-digit Indian mobile number');
const Email = z.email().max(254);
const EmployeeCode = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9._-]+$/);

export const EmployeeProfileFields = z
  .object({
    /** master `department` */
    departmentCode: MasterCode.nullable(),
    /** master `designation` */
    designationCode: MasterCode.nullable(),
    /** master `grade` */
    gradeCode: MasterCode.nullable(),
    /** master `employment_type` */
    employmentTypeCode: MasterCode.nullable(),
    joiningDate: IsoDate.nullable(),
  })
  .meta({ id: 'EmployeeProfileFields' });

export const ProfileCorrection = z
  .object({
    fields: z.array(z.string()),
    note: z.string().nullable(),
    requestedAt: z.string(),
    status: z.enum(['OPEN', 'RESOLVED']),
    resolvedAt: z.string().nullable(),
    resolvedBy: z.uuid().nullable(),
    resolution: z.string().nullable(),
  })
  .meta({ id: 'ProfileCorrection' });

const Ref = z.object({ id: z.uuid(), name: z.string() });
const NodeRef = z.object({ nodeId: z.uuid(), code: z.string(), name: z.string() });

export const EmployeeRow = z
  .object({
    id: z.uuid(),
    employeeCode: z.string(),
    name: z.string(),
    mobile: z.string(),
    email: z.string().nullable(),
    status: z.string(),
    roleKeys: z.array(z.string()),
    departmentCode: z.string().nullable(),
    designationCode: z.string().nullable(),
    gradeCode: z.string().nullable(),
    employmentTypeCode: z.string().nullable(),
    joiningDate: IsoDate.nullable(),
    /** Primary team today */
    team: Ref.nullable(),
    /** Primary TERRITORY node today */
    territory: NodeRef.nullable(),
    /** reports_to (derived from the ORG_REPORTING tree) — only when visible to the caller */
    manager: Ref.nullable(),
    profileConfirmedAt: z.string().nullable(),
    correctionOpen: z.boolean(),
    createdAt: z.string(),
  })
  .meta({ id: 'EmployeeRow' });
export const EmployeeList = z.array(EmployeeRow).meta({ id: 'EmployeeList' });

export const EmployeeTerritory = z
  .object({
    assignmentId: z.uuid(),
    nodeId: z.uuid(),
    code: z.string(),
    name: z.string(),
    isPrimary: z.boolean(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'EmployeeTerritory' });

export const EmployeeTeam = z
  .object({
    membershipId: z.uuid(),
    teamId: z.uuid(),
    code: z.string(),
    name: z.string(),
    isPrimary: z.boolean(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
  })
  .meta({ id: 'EmployeeTeam' });

export const EmployeeDetail = EmployeeRow.extend({
  /** Users API detail parts (roles, channels, scopes) — same shapes as GET /admin/users/:id */
  roles: z.array(z.object({ id: z.uuid(), key: z.string(), name: z.string(), status: z.string() })),
  channels: z.array(z.enum(['WEB', 'MOBILE'])),
  customData: z.record(z.string(), z.unknown()),
  profile: EmployeeProfileFields.extend({ version: z.number().int() }),
  correctionRequest: ProfileCorrection.nullable(),
  /** Current and future territory assignments (history: GET …/territories?history=true) */
  territories: z.array(EmployeeTerritory),
  teams: z.array(EmployeeTeam),
  /** users.version — send it back on PATCH */
  version: z.number().int(),
}).meta({ id: 'EmployeeDetail' });

export const EmployeesQuery = z.object({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'LOCKED', 'SUSPENDED', 'EXITED']).optional(),
  departmentCode: z.string().max(64).optional(),
  designationCode: z.string().max(64).optional(),
  gradeCode: z.string().max(64).optional(),
  teamId: z.uuid().optional(),
  /** Primary territory today in this node's subtree */
  territoryNodeId: z.uuid().optional(),
  roleId: z.uuid().optional(),
  correctionOpen: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const EmployeeCreateRequest = z
  .object({
    /** Empty = generated from the organization's employee ID pattern (org settings employeeId.enabled) */
    employeeCode: EmployeeCode.optional(),
    name: z.string().trim().min(1).max(200),
    mobile: Mobile,
    email: Email.optional(),
    roleKeys: z.array(z.string().min(1).max(64)).min(1).max(10),
    profile: EmployeeProfileFields.partial().optional(),
    /** Primary ORG_REPORTING placement (needs hierarchy.assignment.manage) */
    placement: z
      .object({ nodeId: z.uuid(), roleId: z.uuid().nullable().optional(), effectiveFrom: IsoDate.optional() })
      .strict()
      .optional(),
    /** TERRITORY nodes: one primary + additional (needs hierarchy.assignment.manage) */
    territories: z
      .object({ primaryNodeId: z.uuid().nullable(), additionalNodeIds: z.array(z.uuid()).max(20).default([]) })
      .strict()
      .optional(),
    teamId: z.uuid().optional(),
    calendarId: z.uuid().optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'EmployeeCreateRequest' });

export const EmployeeUpdateRequest = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    email: Email.nullable().optional(),
    profile: EmployeeProfileFields.partial().optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
    /** users.version */
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EmployeeUpdateRequest' });

export const EmployeeTerritoriesPutRequest = z
  .object({
    primaryNodeId: z.uuid().nullable(),
    additionalNodeIds: z.array(z.uuid()).max(20),
    /** Today or later (back-dating follows org.hierarchy.backdate like every assignment) */
    effectiveFrom: IsoDate.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EmployeeTerritoriesPutRequest' });

export const EmployeeTerritoriesView = z
  .object({ userId: z.uuid(), current: z.array(EmployeeTerritory), history: z.array(EmployeeTerritory) })
  .meta({ id: 'EmployeeTerritoriesView' });

export const CorrectionResolveRequest = z
  .object({ resolution: z.string().trim().min(1).max(1000), reason: Reason })
  .strict()
  .meta({ id: 'CorrectionResolveRequest' });

export const NextEmployeeCode = z.object({ employeeCode: z.string().nullable() }).meta({ id: 'NextEmployeeCode' });

// ───────────────────────────── Teams ─────────────────────────────

export const Team = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    lead: Ref.nullable(),
    territory: NodeRef.nullable(),
    active: z.boolean(),
    /** Members today */
    memberCount: z.number().int(),
    version: z.number().int(),
  })
  .meta({ id: 'Team' });
export const TeamList = z.array(Team).meta({ id: 'TeamList' });

export const TeamsQuery = z.object({
  search: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
});

export const TeamCreateRequest = z
  .object({
    code: Code,
    name: z.string().trim().min(1).max(120),
    labels: LanguageLabels.optional(),
    leadUserId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'TeamCreateRequest' });

export const TeamUpdateRequest = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    labels: LanguageLabels.optional(),
    leadUserId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    active: z.boolean().optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'TeamUpdateRequest' });

export const TeamMember = z
  .object({
    membershipId: z.uuid(),
    userId: z.uuid(),
    name: z.string(),
    employeeCode: z.string(),
    isPrimary: z.boolean(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
  })
  .meta({ id: 'TeamMember' });
export const TeamMemberList = z.array(TeamMember).meta({ id: 'TeamMemberList' });

export const TeamMembersRequest = z
  .object({
    add: z
      .array(z.object({ userId: z.uuid(), isPrimary: z.boolean().default(true) }))
      .max(500)
      .default([]),
    remove: z.array(z.uuid()).max(500).default([]),
    /** Today or later; removals end the day before */
    effectiveFrom: IsoDate.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'TeamMembersRequest' });

// ───────────────────────────── Me (mobile) ─────────────────────────────

export const MeEmployeeProfile = EmployeeProfileFields.extend({
  team: Ref.nullable(),
  territory: NodeRef.nullable(),
  manager: Ref.nullable(),
  correctionRequest: ProfileCorrection.nullable(),
}).meta({ id: 'MeEmployeeProfile' });
export type MeEmployeeProfile = z.infer<typeof MeEmployeeProfile>;
