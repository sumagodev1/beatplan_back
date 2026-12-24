import { z } from 'zod';
import { inYearRangeRule, LanguageLabels } from './common.js';

/**
 * PHASE5_CONTRACT — dynamic hierarchy (`/admin/hierarchy/*`, bootstrap / `/auth/me` summary). Trees, levels, level
 * settings, quotas and restructure rules are data; nothing here assumes a depth or level names.
 */
const Reason = z.string().trim().min(1).max(500);
const Version = z.number().int().min(1);
/** Calendar date YYYY-MM-DD that exists (2026-02-31 → 400, never a 500 from the database; code review L2). */
const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'not a calendar date')
  .refine(...inYearRangeRule);
export const HierarchyTreeKey = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/);
const Code = z.string().trim().min(1).max(64);
const Name = z.string().trim().min(1).max(200);
const LevelKey = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/);
const Metadata = z.record(z.string(), z.unknown());

/** Level settings (data, §1). Unknown keys are refused so a typo never silently does nothing. */
export const LevelSettings = z
  .object({
    planningResponsibility: z.boolean().optional(),
    approvalResponsibility: z.boolean().optional(),
    targetResponsibility: z.boolean().optional(),
    /** Free text value list owned by the web (e.g. SUBTREE / LEVEL / ORG) */
    visibility: z.string().max(64).optional(),
    territoryScope: z.boolean().optional(),
    customerScope: z.boolean().optional(),
    /** Max people reporting directly to one node of this level (primary assignments on its child nodes) */
    directReportLimit: z.number().int().min(1).max(100000).nullable().optional(),
    defaultRoleTemplateKeys: z.array(z.string().min(1).max(64)).max(50).optional(),
    effectiveFrom: IsoDate.nullable().optional(),
    /** Nodes of this level may hang below a parent more than one level up (§2 "unless the level setting allows") */
    allowSkipLevels: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'HierarchyLevelSettings' });
export type LevelSettings = z.infer<typeof LevelSettings>;

export const HierarchyTree = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    isSystem: z.boolean(),
    sort: z.number().int(),
    version: z.number().int(),
    /** Plan / Super Admin limit of levels per tree (tenants.max_hierarchy_levels); null = no limit */
    maxLevels: z.number().int().nullable(),
    levelCount: z.number().int(),
    nodeCount: z.number().int(),
  })
  .meta({ id: 'HierarchyTree' });

export const HierarchyLevel = z
  .object({
    id: z.uuid(),
    treeKey: z.string(),
    key: z.string(),
    levelOrder: z.number().int(),
    /** 1-based position among the live levels (= tenant_hierarchy_quotas.level_order) */
    position: z.number().int(),
    labels: LanguageLabels,
    active: z.boolean(),
    settings: LevelSettings,
    draftSettings: LevelSettings.nullable(),
    version: z.number().int(),
    nodeCount: z.number().int(),
    userCount: z.number().int(),
  })
  .meta({ id: 'HierarchyLevel' });

export const LevelCreateRequest = z
  .object({ key: LevelKey, labels: LanguageLabels, settings: LevelSettings.optional(), reason: Reason })
  .meta({ id: 'HierarchyLevelCreateRequest' });

/**
 * PATCH level: labels apply at once; `settings` is saved as a validated DRAFT (answer carries `preview`); `publish:
 * true` publishes the draft (or the settings sent with it). Structural changes only through restructure.
 */
export const LevelUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    settings: LevelSettings.optional(),
    publish: z.boolean().optional(),
    discardDraft: z.boolean().optional(),
    /**
     * Deactivate (false) / reactivate (true) a level. Only a level without live nodes can be deactivated (409 CONFLICT
     * reason LEVEL_IN_USE — take a level with nodes out with COLLAPSE_MIDDLE_LEVEL / REMOVE_LEVEL); no node can be
     * created on an inactive level. Levels are never reordered here (restructure operations do that).
     */
    active: z.boolean().optional(),
    reason: Reason,
    version: Version,
  })
  .meta({ id: 'HierarchyLevelUpdateRequest' });

export const QuotaViolation = z
  .object({
    quota: z.string(),
    limit: z.number().int(),
    current: z.number().int(),
    treeKey: z.string(),
    /** Stable level id (violations are keyed by quota + level id + node + day) */
    levelId: z.string().nullable(),
    levelKey: z.string().nullable(),
    nodeId: z.string().nullable(),
    /** Day the violation exists on (today, the write's start day or a future start day of the tree) */
    day: IsoDate,
  })
  .meta({ id: 'HierarchyQuotaViolation' });

export const LevelSettingsPreview = z
  .object({ violations: z.array(QuotaViolation), nodesAffected: z.number().int(), usersAffected: z.number().int() })
  .meta({ id: 'HierarchyLevelSettingsPreview' });

export const LevelUpdateResponse = HierarchyLevel.extend({ preview: LevelSettingsPreview.nullable() }).meta({
  id: 'HierarchyLevelUpdateResponse',
});

export const HierarchyNode = z
  .object({
    id: z.uuid(),
    treeKey: z.string(),
    levelId: z.uuid(),
    parentId: z.uuid().nullable(),
    code: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    status: z.enum(['ACTIVE', 'INACTIVE']),
    childCount: z.number().int(),
    assignmentCount: z.number().int(),
    version: z.number().int(),
    metadata: Metadata,
    hasBoundary: z.boolean(),
    /** Traversal answers: distance from the start node */
    depth: z.number().int().optional(),
  })
  .meta({ id: 'HierarchyNode' });

export const NodeCrumb = z
  .object({ id: z.uuid(), code: z.string(), name: z.string(), levelId: z.uuid(), levelLabels: LanguageLabels })
  .meta({ id: 'HierarchyNodeCrumb' });

/** GET /nodes/:id — breadcrumb = ancestors, root first, the node itself excluded. */
export const HierarchyNodeDetail = HierarchyNode.extend({
  breadcrumb: z.array(NodeCrumb),
  levelLabels: LanguageLabels,
}).meta({ id: 'HierarchyNodeDetail' });

export const NodeListQuery = z.object({
  parentId: z.uuid().optional(),
  /** `root` = top-level nodes only */
  root: z.enum(['true', 'false']).optional(),
  levelId: z.uuid().optional(),
  search: z.string().max(100).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
});

export const TraversalQuery = z.object({
  depth: z.coerce.number().int().min(1).max(100).optional(),
  asOf: IsoDate.optional(),
  /** Page size (keyset paging; `pagination.nextCursor` of the answer → `cursor`) */
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
  cursor: z.string().max(500).optional(),
});
export const AsOfQuery = z.object({ asOf: IsoDate.optional() });
export const FullTreeQuery = z.object({
  asOf: IsoDate.optional(),
  levelId: z.uuid().optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
});

export const HierarchyFullTree = z
  .object({
    treeKey: z.string(),
    version: z.number().int(),
    asOf: IsoDate.nullable(),
    levels: z.array(HierarchyLevel),
    nodes: z.array(HierarchyNode),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: 'HierarchyFullTree' });

export const NodeCreateRequest = z
  .object({
    treeKey: HierarchyTreeKey,
    parentId: z.uuid().nullable(),
    /** Optional: defaults to the next live level below the parent (top level for a root) */
    levelId: z.uuid().optional(),
    code: Code,
    name: Name,
    labels: LanguageLabels.optional(),
    metadata: Metadata.optional(),
    /** Required (every structural write is audited with a reason; security audit L1) */
    reason: Reason,
  })
  .meta({ id: 'HierarchyNodeCreateRequest' });

export const NodeUpdateRequest = z
  .object({
    code: Code.optional(),
    name: Name.optional(),
    labels: LanguageLabels.optional(),
    metadata: Metadata.optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
    reason: Reason,
    version: Version,
  })
  .meta({ id: 'HierarchyNodeUpdateRequest' });

export const NodeMoveRequest = z
  .object({ newParentId: z.uuid().nullable(), reason: Reason, version: Version })
  .meta({ id: 'HierarchyNodeMoveRequest' });
export const NodeDeleteRequest = z
  .object({ reason: Reason, version: Version })
  .meta({ id: 'HierarchyNodeDeleteRequest' });

export const HierarchyAssignment = z
  .object({
    id: z.uuid(),
    treeKey: z.string(),
    nodeId: z.uuid(),
    nodeName: z.string(),
    nodeCode: z.string(),
    levelId: z.uuid(),
    userId: z.uuid(),
    userName: z.string(),
    employeeCode: z.string().nullable(),
    roleId: z.uuid().nullable(),
    roleName: z.string().nullable(),
    isPrimary: z.boolean(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'HierarchyAssignment' });

export const AssignmentCreateRequest = z
  .object({
    nodeId: z.uuid(),
    userId: z.uuid(),
    roleId: z.uuid().nullable().optional(),
    isPrimary: z.boolean().default(true),
    /** Default today (organization timezone); earlier needs org.hierarchy.backdate */
    effectiveFrom: IsoDate.optional(),
    reason: Reason,
  })
  .meta({ id: 'HierarchyAssignmentCreateRequest' });

export const AssignmentEndRequest = z
  .object({
    /** Last valid day; default yesterday (= not valid from today) */
    effectiveTo: IsoDate.optional(),
    reason: Reason,
    version: Version,
  })
  .meta({ id: 'HierarchyAssignmentEndRequest' });

export const TransferRequest = z
  .object({
    treeKey: HierarchyTreeKey,
    toNodeId: z.uuid(),
    effectiveFrom: IsoDate.optional(),
    roleId: z.uuid().nullable().optional(),
    reason: Reason,
  })
  .meta({ id: 'HierarchyTransferRequest' });

export const TransferResult = z
  .object({ closed: HierarchyAssignment.nullable(), opened: HierarchyAssignment })
  .meta({ id: 'HierarchyTransferResult' });

export const UserAssignmentsQuery = z.object({ treeKey: HierarchyTreeKey.optional() });

export const UnplacedUser = z
  .object({
    userId: z.uuid(),
    name: z.string(),
    employeeCode: z.string().nullable(),
    status: z.string(),
    roleNames: z.array(z.string()),
  })
  .meta({ id: 'HierarchyUnplacedUser' });
export const UnplacedQuery = z.object({
  search: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const LevelUsage = z
  .object({
    levelId: z.uuid(),
    levelKey: z.string(),
    labels: LanguageLabels,
    position: z.number().int(),
    nodes: z.number().int(),
    users: z.number().int(),
    maxUsersInLevel: z.number().int().nullable(),
    maxUsersPerNode: z.number().int().nullable(),
    maxChildNodes: z.number().int().nullable(),
    directReportLimit: z.number().int().nullable(),
    busiestNode: z.object({ id: z.uuid(), name: z.string(), users: z.number().int() }).nullable(),
    widestNode: z.object({ id: z.uuid(), name: z.string(), children: z.number().int() }).nullable(),
    /** Node of the level with the most direct reports (ACTIVE primary people on its child nodes), caller-scoped */
    mostDirectReports: z.object({ id: z.uuid(), name: z.string(), count: z.number().int() }).nullable(),
  })
  .meta({ id: 'HierarchyLevelUsage' });
export const QuotaUsage = z
  .object({
    trees: z.array(
      z.object({
        treeKey: z.string(),
        maxLevels: z.number().int().nullable(),
        levelsUsed: z.number().int(),
        levels: z.array(LevelUsage),
      }),
    ),
  })
  .meta({ id: 'HierarchyQuotaUsage' });

// ── restructure (§6) ──
export const RESTRUCTURE_OPERATIONS = [
  'ADD_BOTTOM_LEVEL',
  'INSERT_MIDDLE_LEVEL',
  'COLLAPSE_MIDDLE_LEVEL',
  'REMOVE_LEVEL',
] as const;
const LevelInput = z.object({ key: LevelKey, labels: LanguageLabels, settings: LevelSettings.optional() });
const Reassign = z.object({ userId: z.uuid(), toNodeId: z.uuid() });
const RestructureCommon = {
  reason: Reason,
  /** Start of the new assignments (old ones end the day before); default today */
  effectiveFrom: IsoDate.optional(),
  previewToken: z.uuid().optional(),
};
export const RestructureRequest = z
  .discriminatedUnion('operation', [
    z.object({ operation: z.literal('ADD_BOTTOM_LEVEL'), level: LevelInput, ...RestructureCommon }),
    z.object({
      operation: z.literal('INSERT_MIDDLE_LEVEL'),
      /** The new level goes directly below this level */
      aboveLevelId: z.uuid(),
      level: LevelInput,
      grouping: z
        .array(z.object({ newNode: z.object({ code: Code, name: Name }), childNodeIds: z.array(z.uuid()).min(1) }))
        .min(1)
        .max(50000),
      ...RestructureCommon,
    }),
    z.object({
      operation: z.literal('COLLAPSE_MIDDLE_LEVEL'),
      levelId: z.uuid(),
      reassign: z.array(Reassign).max(50000).optional(),
      ...RestructureCommon,
    }),
    z.object({
      operation: z.literal('REMOVE_LEVEL'),
      levelId: z.uuid(),
      reassign: z
        .object({
          users: z.array(Reassign).max(50000).default([]),
          customers: z
            .string()
            .regex(/^(PARENT|NODE:[0-9a-fA-F-]{36})$/)
            .default('PARENT'),
          openItems: z.literal('PARENT').default('PARENT'),
        })
        .default({ users: [], customers: 'PARENT', openItems: 'PARENT' }),
      ...RestructureCommon,
    }),
  ])
  .meta({ id: 'HierarchyRestructureRequest' });
export type RestructureRequest = z.infer<typeof RestructureRequest>;

export const PreviewWarning = z
  .object({ code: z.string(), message: z.string(), params: z.record(z.string(), z.unknown()).nullable() })
  .meta({ id: 'HierarchyPreviewWarning' });
export const RestructureImpact = z
  .object({
    nodesCreated: z.number().int(),
    nodesRemoved: z.number().int(),
    nodesMoved: z.number().int(),
    assignmentsClosed: z.number().int(),
    assignmentsOpened: z.number().int(),
    usersAffected: z.number().int(),
    usersLosingScope: z.number().int(),
    pendingApprovalsEscalated: z.number().int(),
    quotaViolations: z.array(QuotaViolation),
    warnings: z.array(PreviewWarning),
  })
  .meta({ id: 'HierarchyRestructureImpact' });
export type RestructureImpact = z.infer<typeof RestructureImpact>;
const LevelRef = z.object({ id: z.uuid().nullable(), key: z.string(), labels: LanguageLabels });
export const DiffChange = z
  .object({
    type: z.enum([
      'LEVEL_ADDED',
      'LEVEL_REMOVED',
      'NODE_CREATED',
      'NODE_REMOVED',
      'NODE_MOVED',
      'ASSIGNMENT_CLOSED',
      'ASSIGNMENT_OPENED',
    ]),
    id: z.string().nullable(),
    name: z.string(),
    from: z.string().nullable(),
    to: z.string().nullable(),
    /** ASSIGNMENT_CLOSED / ASSIGNMENT_OPENED: the person (Phase 6, GAPS "restructure diff without user ids") */
    userId: z.uuid().nullable().optional(),
  })
  .meta({ id: 'HierarchyDiffChange' });
export type DiffChange = z.infer<typeof DiffChange>;
export const RestructurePreviewResponse = z
  .object({
    previewToken: z.uuid(),
    expiresAt: z.string(),
    treeVersion: z.number().int(),
    impact: RestructureImpact,
    diff: z.object({
      levelsBefore: z.array(LevelRef),
      levelsAfter: z.array(LevelRef),
      /** First 500 changes (the impact counts are complete) */
      changes: z.array(DiffChange),
      truncated: z.boolean(),
    }),
  })
  .meta({ id: 'HierarchyRestructurePreview' });

export const RestructureOperationView = z
  .object({
    id: z.uuid(),
    treeKey: z.string(),
    operation: z.enum(RESTRUCTURE_OPERATIONS),
    status: z.enum(['APPLIED', 'FAILED']),
    reason: z.string(),
    params: z.record(z.string(), z.unknown()),
    impact: RestructureImpact,
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    treeVersion: z.number().int(),
    durationMs: z.number().int().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'HierarchyRestructureOperation' });

export const HierarchyHistoryRow = z
  .object({
    id: z.uuid(),
    treeKey: z.string(),
    treeVersion: z.number().int(),
    action: z.string(),
    entityId: z.string().nullable(),
    /** Structured parameters of the action (ids, codes, names, dates): render with i18n by `action` */
    params: z.record(z.string(), z.unknown()),
    /** English audit text (fallback only) */
    summary: z.string(),
    reason: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    restructureOperationId: z.uuid().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'HierarchyHistoryRow' });

export const IntegrityCheckRequest = z
  .object({ repair: z.boolean().default(false), reason: Reason.optional() })
  .refine((v) => !v.repair || !!v.reason, { path: ['reason'], message: 'required to repair' })
  .meta({ id: 'HierarchyIntegrityCheckRequest' });
export const IntegrityReport = z
  .object({
    treeKey: z.string(),
    ok: z.boolean(),
    nodes: z.number().int(),
    closureRows: z.number().int(),
    missingRows: z.number().int(),
    extraRows: z.number().int(),
    wrongDepth: z.number().int(),
    orphans: z.number().int(),
    repaired: z.boolean(),
  })
  .meta({ id: 'HierarchyIntegrityReport' });

// ── bootstrap / auth me (§7) ──
export const HierarchyPosition = z
  .object({
    nodeId: z.uuid(),
    nodeName: z.string(),
    nodeCode: z.string(),
    levelLabel: LanguageLabels,
    /** Top of the tree → the node itself (inclusive) */
    breadcrumb: z.array(z.object({ id: z.uuid(), name: z.string(), levelLabel: LanguageLabels })),
  })
  .meta({ id: 'HierarchyPosition' });
export const UserHierarchySummary = z
  .object({ reporting: HierarchyPosition.nullable(), territory: HierarchyPosition.nullable() })
  .meta({ id: 'UserHierarchySummary' });
export type UserHierarchySummary = z.infer<typeof UserHierarchySummary>;

// ── list wrappers (OpenAPI data schemas of array answers) ──
export const HierarchyTreeList = z.array(HierarchyTree).meta({ id: 'HierarchyTreeList' });
export const HierarchyLevelList = z.array(HierarchyLevel).meta({ id: 'HierarchyLevelList' });
export const HierarchyNodeList = z.array(HierarchyNode).meta({ id: 'HierarchyNodeList' });
export const HierarchyAssignmentList = z.array(HierarchyAssignment).meta({ id: 'HierarchyAssignmentList' });
export const HierarchyUnplacedList = z.array(UnplacedUser).meta({ id: 'HierarchyUnplacedList' });
export const HierarchyHistoryList = z.array(HierarchyHistoryRow).meta({ id: 'HierarchyHistoryList' });
export const HierarchyNodeDeleted = z
  .object({ deleted: z.literal(true), id: z.uuid() })
  .meta({ id: 'HierarchyNodeDeleted' });
