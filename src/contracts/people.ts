import { z } from 'zod';
import { IsoDate, LanguageLabels, StoredIsoDate } from './common.js';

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
    // an old value outside the year range may be sent back unchanged (the service checks a changed one)
    joiningDate: StoredIsoDate.nullable(),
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
    /** P11-K38: `clientId` of the confirmation that asked for it */
    clientId: z.uuid().nullable(),
  })
  .meta({ id: 'ProfileCorrection' });

/** Active phones a person may have: the smaller one of the person's effective policy and the plan. */
export const DeviceLimit = z.object({
  maxDevices: z.number().int(),
  policyLimit: z.number().int(),
  /** null = the plan sets no limit */
  entitlementLimit: z.number().int().nullable(),
  /** Which layer gave the policy value */
  policySource: z.enum(['DEFAULT', 'ORG', 'ROLE', 'USER']),
});
export type DeviceLimit = z.infer<typeof DeviceLimit>;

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
  /** Phones this person may have active; null = the caller lacks `device.record.view` for this person */
  deviceLimit: DeviceLimit.extend({ activeDevices: z.number().int() }).nullable(),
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
  /** Employment status (users.status) */
  status: z.enum(['ACTIVE', 'INACTIVE', 'LOCKED', 'SUSPENDED', 'EXITED']),
  /** Shift of today (shift of the calendar in force for this person); null = the calendar has none */
  shift: z
    .object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      labels: z.record(z.string(), z.string()),
      start: z.string(),
      end: z.string(),
    })
    .nullable(),
  /** Offices = geofences where attendance of the kind OFFICE is expected (own office, else those of the territory) */
  offices: z.array(z.object({ id: z.uuid(), code: z.string(), name: z.string() })),
}).meta({ id: 'MeEmployeeProfile' });
export type MeEmployeeProfile = z.infer<typeof MeEmployeeProfile>;

// ───────────────────────────── Transfer / exit wizards ─────────────────────────────

/** Dependent groups a transfer / exit can hand over (extended by later modules: beats). */
export const DEPENDENT_GROUPS = ['customers', 'beats', 'visits', 'records'] as const;
export const DependentGroup = z.enum(DEPENDENT_GROUPS).meta({ id: 'DependentGroup' });
export const ReassignMode = z.enum(['KEEP', 'REASSIGN', 'UNASSIGN']).meta({ id: 'ReassignMode' });

export const Reassignment = z
  .object({ group: DependentGroup, mode: ReassignMode, toUserId: z.uuid().nullish() })
  .strict()
  .meta({ id: 'Reassignment' });

export const EmployeeDependent = z
  .object({
    group: z.string(),
    /** Open items now (customers assigned, future planned visits from effectiveFrom, live owned records, …) */
    count: z.number().int(),
    /** Modes this group accepts (KEEP / REASSIGN / UNASSIGN) or AUTO (re-routed / ended by the system) */
    modes: z.array(z.string()),
    defaultTransferMode: z.string(),
    defaultExitMode: z.string(),
    /** Up to 5 example items `{id, label}` */
    sample: z.array(z.object({ id: z.string(), label: z.string() })),
  })
  .meta({ id: 'EmployeeDependent' });
export const EmployeeDependents = z
  .object({ userId: z.uuid(), effectiveFrom: IsoDate, groups: z.array(EmployeeDependent) })
  .meta({ id: 'EmployeeDependents' });

export const EmployeeTransferRequest = z
  .object({
    /** Default today; earlier needs org.hierarchy.backdate (hierarchy rules) */
    effectiveFrom: IsoDate.optional(),
    /** New ORG_REPORTING position (needs hierarchy.assignment.manage) */
    reporting: z.object({ toNodeId: z.uuid(), roleId: z.uuid().nullish() }).strict().optional(),
    /** New TERRITORY nodes (needs hierarchy.assignment.manage) */
    territories: z
      .object({ primaryNodeId: z.uuid().nullable(), additionalNodeIds: z.array(z.uuid()).max(20).default([]) })
      .strict()
      .optional(),
    /** New primary team (null = leave every team) */
    teamId: z.uuid().nullish(),
    /** New calendar from effectiveFrom (null = organization default; needs org.calendar.manage) */
    calendarId: z.uuid().nullish(),
    reassignments: z.array(Reassignment).max(10).default([]),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EmployeeTransferRequest' });

export const EmployeeExitRequest = z
  .object({
    /** DEACTIVATE = INACTIVE (placements kept; reactivation possible); EXIT = EXITED (placements and teams end) */
    kind: z.enum(['DEACTIVATE', 'EXIT']),
    /** Last working day (today or earlier; default today) — placements and memberships end on it (EXIT) */
    lastWorkingDay: IsoDate.optional(),
    reassignments: z.array(Reassignment).max(10).default([]),
    /** Revoke the person's devices (default true for EXIT) */
    revokeDevices: z.boolean().optional(),
    /** Ask revoked devices to wipe local data (default false) */
    wipe: z.boolean().default(false),
    /** Master `exit_reason` code (optional) */
    exitReasonCode: z.string().max(64).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EmployeeExitRequest' });

const Snapshot = z.object({
  status: z.string(),
  reporting: NodeRef.nullable(),
  territories: z.array(NodeRef.extend({ isPrimary: z.boolean() })),
  team: Ref.nullable(),
  calendarId: z.uuid().nullable(),
});

/** P11-C51: the person's phones and what may still be on them. Numbers only. Never a reason to refuse the move. */
export const PhoneContact = z
  .object({
    /** the phone's last contact with the server; null = never */
    lastContactAt: z.string().nullable(),
    /** the last work that was accepted from the phone */
    lastWorkReceivedAt: z.string().nullable(),
    /** as named in the request, else the newest working day before today by the person's calendar */
    lastWorkingDay: IsoDate.nullable(),
    /** newest contact first; devices whose access has ended are listed, but do not count in the warning UNSENT_WORK */
    devices: z.array(
      z.object({
        id: z.uuid(),
        platform: z.string(),
        model: z.string().nullable(),
        status: z.string(),
        lastSeenAt: z.string().nullable(),
        /** as the phone reported it at `reportedAt`; null = not known (older app). Drafts that were never queued are not in it */
        unsent: z
          .object({
            operations: z.number().int(),
            files: z.number().int(),
            oldestAt: z.string().nullable(),
            reportedAt: z.string(),
          })
          .nullable(),
      }),
    ),
    /** what happens to unsent work once this is saved: by whether the person can still use the app then */
    unsentAfter: z.enum(['CANNOT_BE_SENT', 'STILL_ACCEPTED']),
  })
  .meta({ id: 'PhoneContact' });

export const EmployeeMoveResult = z
  .object({
    userId: z.uuid(),
    kind: z.enum(['TRANSFER', 'DEACTIVATE', 'EXIT']),
    /** true = dry run (nothing saved) */
    preview: z.boolean(),
    effectiveFrom: IsoDate,
    before: Snapshot,
    after: Snapshot,
    reassignments: z.array(
      z.object({ group: z.string(), mode: z.string(), toUserId: z.uuid().nullable(), count: z.number().int() }),
    ),
    /** Pending approval steps re-routed away from the person */
    approvalsRerouted: z.number().int(),
    revokedSessions: z.number().int(),
    revokedDevices: z.number().int(),
    warnings: z.array(z.object({ code: z.string(), params: z.record(z.string(), z.unknown()) })),
    /** P11-C51: as it was before the move; missing on older servers */
    contact: PhoneContact.optional(),
    /** employee_transfer_history row (null in preview) */
    historyId: z.uuid().nullable(),
  })
  .meta({ id: 'EmployeeMoveResult' });

export const EmployeeHistoryEntry = z
  .object({
    id: z.uuid(),
    type: z.enum(['STATUS', 'TRANSFER', 'EXIT']),
    at: z.string(),
    effectiveOn: IsoDate,
    actor: Ref.nullable(),
    reason: z.string().nullable(),
    fromStatus: z.string().nullable(),
    toStatus: z.string().nullable(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    reassignments: z.unknown().nullable(),
  })
  .meta({ id: 'EmployeeHistoryEntry' });
export const EmployeeHistory = z.array(EmployeeHistoryEntry).meta({ id: 'EmployeeHistory' });

export const EmployeeAsOf = z
  .object({
    userId: z.uuid(),
    asOf: IsoDate,
    reporting: NodeRef.nullable(),
    territories: z.array(NodeRef.extend({ isPrimary: z.boolean() })),
    team: Ref.nullable(),
    managerUserId: z.uuid().nullable(),
    /**
     * Roles held at any time that organization-local day (dated role history, P7-B1); a role given or taken away
     * during the day is listed with its period.
     */
    roles: z.array(
      z.object({
        roleId: z.uuid(),
        key: z.string(),
        name: z.string(),
        validFrom: z.string(),
        /** null = still held */
        validTo: z.string().nullable(),
      }),
    ),
  })
  .meta({ id: 'EmployeeAsOf' });

/** One dated role grant (A2.8 role_assignment_history, P7-B1). */
export const RoleAssignmentHistoryEntry = z
  .object({
    id: z.uuid(),
    roleId: z.uuid(),
    key: z.string(),
    name: z.string(),
    validFrom: z.string(),
    /** null = still held */
    validTo: z.string().nullable(),
    /** USER_ROLES | USER_CREATE | IMPORT | ROLE_REASSIGN | ONBOARDING | BACKFILL | SYSTEM */
    source: z.string(),
    /**
     * Who changed the role and why (`reason`, `actor`, `endedReason`, `endedBy`): only for callers holding
     * role.record.view or employee.record.edit — null for everyone else (security SEC2-L1)
     */
    reason: z.string().nullable(),
    actor: Ref.nullable(),
    /** USER_ROLES | ROLE_REASSIGN | EXIT | SYSTEM (null while held) */
    endedSource: z.string().nullable(),
    endedReason: z.string().nullable(),
    endedBy: Ref.nullable(),
  })
  .meta({ id: 'RoleAssignmentHistoryEntry' });
export const EmployeeRoleHistory = z.array(RoleAssignmentHistoryEntry).meta({ id: 'EmployeeRoleHistory' });
