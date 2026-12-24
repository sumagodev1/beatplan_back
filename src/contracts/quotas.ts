import { z } from 'zod';
import { ScopesByPermission } from './admin.js';
import { Email, Mobile } from './auth.js';
import { IsoDate, LanguageLabels, PageQuery, inYearRangeRule } from './common.js';
import { FeatureKindValue, PlanPreflight } from './billing.js';
import { LevelQuotaInput, Reason } from './tenants.js';

/**
 * Phase 3 — effective entitlements, overrides, level quotas, usage, dashboard and the quota-checked user creation of
 * the Org Admin. docs/generated/PHASE3_CONTRACT.md §4.
 */
export const ENTITLEMENT_SOURCES = ['PLAN', 'ADDON', 'OVERRIDE', 'NONE'] as const;

export const EntitlementItem = z
  .object({
    key: z.string(),
    kind: FeatureKindValue,
    /** Display names from the feature catalogue ({en, hi?, mr?}) — D2 */
    labels: LanguageLabels,
    /** MODULE / FEATURE: on or off. LIMIT: limit > 0 or unlimited */
    enabled: z.boolean(),
    /** LIMIT only; null = unlimited */
    limit: z.number().int().nullable(),
    /** LIMIT only: current usage (null when not measured yet) */
    used: z.number().int().nullable(),
    /** Layer that decided the effective value */
    source: z.enum(ENTITLEMENT_SOURCES),
  })
  .meta({ id: 'EntitlementItem' });

export const OverrideRow = z
  .object({
    featureKey: z.string(),
    enabled: z.boolean().nullable(),
    limitValue: z.number().int().nullable(),
    unlimited: z.boolean(),
    /** Super Admin reason — platform view only; never sent to the organization (GET /admin/entitlements, D2 / L5) */
    reason: z.string().nullable().optional(),
    updatedAt: z.string(),
  })
  .meta({ id: 'OverrideRow' });

export const LevelQuotaRow = z
  .object({
    treeKey: z.string(),
    levelOrder: z.number().int(),
    levelName: z.string().nullable(),
    maxUsersInLevel: z.number().int().nullable(),
    maxUsersPerNode: z.number().int().nullable(),
    maxChildNodes: z.number().int().nullable(),
    /** Active users at this level (interim level source until Phase 5) */
    usersAtLevel: z.number().int(),
  })
  .meta({ id: 'LevelQuotaRow' });

export const UsageNow = z
  .object({
    activeUsers: z.number().int(),
    totalUsers: z.number().int(),
    hierarchyDepthUsed: z.number().int(),
    maxDevicesOfOneUser: z.number().int(),
    storageGb: z.number(),
  })
  .meta({ id: 'UsageNow' });

/** E7: open quota threshold alert on GET /admin/entitlements (and the platform entitlements view) */
export const EntitlementAlert = z
  .object({
    metric: z.string(),
    thresholdPct: z.number().int(),
    usage: z.number().int(),
    limit: z.number().int(),
    createdAt: z.string(),
  })
  .meta({ id: 'EntitlementAlert' });

export const TenantEntitlements = z
  .object({
    tenantId: z.uuid(),
    planKey: z.string().nullable(),
    subscriptionStatus: z.string().nullable(),
    /** false = expired / no subscription: every module is blocked */
    subscriptionActive: z.boolean(),
    entitlementVersion: z.number().int(),
    modules: z.array(z.string()),
    items: z.array(EntitlementItem),
    overrides: z.array(OverrideRow),
    levelQuotas: z.array(LevelQuotaRow),
    usage: UsageNow,
    /** Open quota threshold alerts (E7), newest first */
    alerts: z.array(EntitlementAlert),
  })
  .meta({ id: 'TenantEntitlements' });

export const OverrideInput = z
  .object({
    featureKey: z.string().min(1).max(64),
    /** MODULE / FEATURE: force on (true) or off (false); null = follow the plan */
    enabled: z.boolean().nullable().optional(),
    /** LIMIT: fixed value (0..10M) */
    limitValue: z.number().int().min(0).max(10_000_000).nullable().optional(),
    /** LIMIT: unlimited */
    unlimited: z.boolean().optional(),
    /** Drop the override (back to plan + add-ons) */
    remove: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'OverrideInput' });

export const OverridesUpdateRequest = z
  .object({
    overrides: z.array(OverrideInput).min(1).max(100),
    force: z.boolean().default(false),
    remediationPlan: z.string().trim().min(10).max(2000).optional(),
    reason: Reason,
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.force && !o.remediationPlan)
      ctx.addIssue({ code: 'custom', path: ['remediationPlan'], message: 'required when force is true' });
  })
  .meta({ id: 'OverridesUpdateRequest' });

export const OverridesUpdateResponse = z
  .object({
    preflight: PlanPreflight.omit({ fromPlanKey: true, toPlanKey: true, direction: true }),
    changedKeys: z.array(z.string()),
    entitlements: TenantEntitlements,
  })
  .meta({ id: 'OverridesUpdateResponse' });

export const LevelQuotasUpdateRequest = z
  .object({
    /** Full set (replaces the current rows) */
    quotas: z.array(LevelQuotaInput).max(200),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'LevelQuotasUpdateRequest' });
export const LevelQuotaList = z.array(LevelQuotaRow).meta({ id: 'LevelQuotaList' });

export const EntitlementHistoryRow = z
  .object({
    id: z.uuid(),
    featureKey: z.string(),
    previous: z.unknown().nullable(),
    next: z.unknown().nullable(),
    source: z.string(),
    reason: z.string().nullable(),
    effectiveDate: IsoDate,
    actorType: z.string(),
    actorPlatformUserId: z.uuid().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'EntitlementHistoryRow' });
export const EntitlementHistoryList = z.array(EntitlementHistoryRow).meta({ id: 'EntitlementHistoryList' });
export const EntitlementHistoryQuery = PageQuery.extend({ featureKey: z.string().max(64).optional() });

// ── usage ──
export const UsageDailyRow = z
  .object({
    date: IsoDate,
    activeUsersPeriod: z.number().int(),
    activeUsersDay: z.number().int(),
    totalUsers: z.number().int(),
    enabledUsers: z.number().int(),
    activeSessions: z.number().int(),
    activeDevices: z.number().int(),
    hierarchyDepth: z.number().int(),
    storageMb: z.number().int(),
    apiCalls: z.number().int(),
    syncOperations: z.number().int(),
    deviceBuilds: z.record(z.string(), z.record(z.string(), z.number().int())),
    modules: z.array(z.string()),
    periodStart: IsoDate,
    computedAt: z.string(),
  })
  .meta({ id: 'UsageDailyRow' });
export const TenantUsage = z.object({ current: UsageNow, days: z.array(UsageDailyRow) }).meta({ id: 'TenantUsage' });
export const UsageQuery = z
  .object({ from: IsoDate.optional(), to: IsoDate.optional() })
  .refine((q) => !q.from || !q.to || q.from <= q.to, 'from must be ≤ to');

export const PlatformDashboard = z
  .object({
    tenantsByStatus: z.record(z.string(), z.number().int()),
    subscriptionsByPlan: z.array(z.object({ planKey: z.string(), status: z.string(), count: z.number().int() })),
    expiringIn30Days: z.array(
      z.object({
        tenantId: z.uuid(),
        code: z.string(),
        name: z.string(),
        planKey: z.string(),
        status: z.string(),
        endDate: IsoDate,
        autoRenew: z.boolean(),
        paymentStatus: z.string(),
      }),
    ),
    paymentsOverdue: z.number().int(),
    /** Latest usage_daily per organization, summed */
    usage: z.object({
      date: IsoDate.nullable(),
      billableActiveUsers: z.number().int(),
      activeUsersDay: z.number().int(),
      activeDevices: z.number().int(),
      deviceBuilds: z.record(z.string(), z.record(z.string(), z.number().int())),
    }),
    openMaintenanceWindows: z.number().int(),
    generatedAt: z.string(),
    // ── E4 (close-out): figures over the filtered organizations, from their latest usage row (≤ 3 days old) ──
    users: z.object({ total: z.number().int(), active: z.number().int() }),
    activeSessions: z.number().int(),
    /** Averages over the filtered organizations with a finite, positive limit (null = none) */
    utilization: z.object({
      usersPct: z.number().nullable(),
      hierarchyPct: z.number().nullable(),
      storagePct: z.number().nullable(),
    }),
    moduleAdoption: z.array(z.object({ moduleKey: z.string(), organizations: z.number().int() })),
    /** Last 10 platform audit rows (from / to); empty for PLATFORM_SUPPORT (aggregates only) */
    recentActivity: z.array(
      z.object({
        id: z.uuid(),
        action: z.string(),
        entity: z.string(),
        entityId: z.string().nullable(),
        tenantId: z.uuid().nullable(),
        actorPlatformUserId: z.uuid().nullable(),
        actorName: z.string().nullable(),
        reason: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
    /** Last 10 platform security events (from / to); empty for PLATFORM_SUPPORT */
    securityAlerts: z.array(
      z.object({
        id: z.uuid(),
        type: z.string(),
        platformUserId: z.uuid().nullable(),
        platformUserName: z.string().nullable(),
        ip: z.string().nullable(),
        createdAt: z.string(),
      }),
    ),
    /** Active devices (latest usage rows) on a build ≥ the platform minimum and not blocked */
    forceUpdateCompliance: z.object({
      devices: z.number().int(),
      onSupportedBuild: z.number().int(),
      pct: z.number().nullable(),
    }),
  })
  .meta({ id: 'PlatformDashboard' });

// ── Org Admin: users with quota checks (minimal until the Phase 4 user module) ──
export const AdminUserCreateRequest = z
  .object({
    employeeCode: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z0-9._-]+$/),
    name: z.string().trim().min(1).max(200),
    mobile: Mobile,
    email: Email.optional(),
    roleKeys: z.array(z.string().min(1).max(64)).min(1).max(10),
    /** Removed in Phase 5 (sending it → 400 with a pointer to `placement` / the hierarchy endpoints) */
    level: z.unknown().optional(),
    /**
     * Phase 5: place the new person on an ORG_REPORTING (or TERRITORY) node in the same transaction (node scope,
     * quotas and the level rules of POST /admin/hierarchy/assignments apply). Without it the person is unplaced.
     */
    placement: z
      .object({
        nodeId: z.uuid(),
        roleId: z.uuid().nullable().optional(),
        effectiveFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .refine((s) => {
            const d = new Date(`${s}T00:00:00.000Z`);
            return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
          }, 'not a calendar date')
          .refine(...inYearRangeRule)
          .optional(),
      })
      .strict()
      .optional(),
    /** Phase 6: values of the organization's `user` custom fields (validated against the published schema) */
    customData: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .meta({ id: 'AdminUserCreateRequest' });
export const AdminUserRow = z
  .object({
    id: z.uuid(),
    employeeCode: z.string(),
    name: z.string(),
    mobile: z.string(),
    email: z.string().nullable(),
    status: z.string(),
    roleKeys: z.array(z.string()),
    /** Position of the primary ORG_REPORTING node's level (1 = top), derived from the tree (Phase 5) */
    level: z.object({ treeKey: z.string(), levelOrder: z.number().int() }).nullable(),
    lastLoginAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'AdminUserRow' });
export const AdminUserList = z.array(AdminUserRow).meta({ id: 'AdminUserList' });

/** Phase 4 §4 — user detail with roles (any status, so an admin sees a role awaiting confirmation) and the union. */
export const AdminUserDetail = AdminUserRow.extend({
  roles: z.array(
    z.object({
      id: z.uuid(),
      key: z.string(),
      name: z.string(),
      status: z.enum(['DRAFT', 'PENDING_CHANNEL_CONFIRMATION', 'ACTIVE', 'RECONFIRMATION_REQUIRED', 'INACTIVE']),
      confirmedChannel: z.enum(['WEB', 'MOBILE', 'BOTH']).nullable(),
    }),
  ),
  /** Union of the confirmed channels of the granting roles (F.6) */
  channels: z.array(z.enum(['WEB', 'MOBILE'])),
  /** Broadest scope over the granting roles — display only (CR-006) */
  dataScope: z.enum(['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG']),
  /** The scope that applies, per permission (CR-006) */
  scopesByPermission: ScopesByPermission,
  permissions: z.array(z.string()),
  locationDisclosureAcceptedAt: z.string().nullable(),
  /** Derived from the ORG_REPORTING tree (Phase 5): primary assignee of the nearest ancestor node; read-only */
  reportsToUserId: z.uuid().nullable(),
  reportsTo: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  /** Phase 6: custom-field values (`user` target) */
  customData: z.record(z.string(), z.unknown()),
  version: z.number().int(),
}).meta({ id: 'AdminUserDetail' });

export const AdminUserUpdateRequest = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    email: Email.nullable().optional(),
    /** INACTIVE needs employee.record.deactivate (sessions revoked); ACTIVE re-checks the plan user limit */
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
    /** Read-only since Phase 5 (derived from the tree): sending it → 400 with a pointer to the hierarchy endpoints */
    reportsToUserId: z.uuid().nullable().optional(),
    /** Phase 6: custom-field values, merged over the stored ones (null clears a key) */
    customData: z.record(z.string(), z.unknown()).optional(),
    reason: z.string().trim().min(1).max(500),
    /** Optimistic lock (required since Phase 5): a different current version → 409 VERSION_CONFLICT */
    version: z.number().int().min(1),
  })
  .strict()
  .meta({ id: 'AdminUserUpdateRequest' });
export type AdminUserDetail = z.infer<typeof AdminUserDetail>;

export const AdminUserRolesRequest = z
  .object({
    roleIds: z.array(z.uuid()).min(1).max(10),
    reason: z.string().trim().min(1).max(500),
    version: z.number().int().min(1),
  })
  .strict()
  .meta({ id: 'AdminUserRolesRequest' });
export const AdminUserRolesResponse = AdminUserDetail.extend({ revokedSessions: z.number().int() }).meta({
  id: 'AdminUserRolesResponse',
});
export const AdminUserQuery = PageQuery.extend({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'LOCKED', 'SUSPENDED', 'EXITED']).optional(),
  /** Holders of this role only (role editor "assigned users", S04-243) */
  roleId: z.uuid().optional(),
});
/** GET /admin/users/names?ids=a,b (Phase 7, batched lookup): at most 100 ids */
export const UserNamesQuery = z.object({
  ids: z
    .string()
    .max(3800)
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.uuid()).max(100)),
});
export const UserNameList = z
  .array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      employeeCode: z.string().nullable(),
      status: z.string(),
    }),
  )
  .meta({ id: 'UserNameList' });
