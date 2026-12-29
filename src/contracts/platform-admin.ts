import { z } from 'zod';
import { Email } from './auth.js';
import { IsoDate, PageQuery } from './common.js';
import { Country, TenantStatusValue } from './tenants.js';

/**
 * Phase 3 close-out (docs/generated/PHASE3_CLOSEOUT_CONTRACT.md E1–E9): platform users and roles, usage / licence
 * report, platform system settings, dashboard extension, organization detail views, quota alerts and exports.
 */

/** Reason of every close-out change: 5–500 characters, stored in the platform audit (E9). */
export const ChangeReason = z.string().trim().min(5).max(500);

// ── E1 platform users and roles ──
export const PlatformRoleRow = z
  .object({ key: z.string(), name: z.string(), description: z.string() })
  .meta({ id: 'PlatformRoleRow' });
export const PlatformRoleList = z.array(PlatformRoleRow).meta({ id: 'PlatformRoleList' });

export const PLATFORM_USER_STATUSES = ['ACTIVE', 'DISABLED'] as const;
export const PlatformUserStatusValue = z.enum(PLATFORM_USER_STATUSES);
const RoleKeys = z.array(z.string().trim().min(1).max(64)).min(1).max(10);

export const PlatformUserQuery = PageQuery.extend({
  q: z.string().trim().max(100).optional(),
  role: z.string().trim().max(64).optional(),
  status: PlatformUserStatusValue.optional(),
});
export const PlatformUserRow = z
  .object({
    id: z.uuid(),
    email: z.string(),
    name: z.string(),
    roles: z.array(z.string()),
    status: PlatformUserStatusValue,
    lastLoginAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'PlatformUserRow' });
export const PlatformUserList = z.array(PlatformUserRow).meta({ id: 'PlatformUserList' });
export const PlatformUserCreateRequest = z
  .object({ email: Email, name: z.string().trim().min(1).max(200), roles: RoleKeys, reason: ChangeReason })
  .strict()
  .meta({ id: 'PlatformUserCreateRequest' });
export const PlatformUserCreateResponse = z
  .object({
    user: PlatformUserRow,
    /** Invitation e-mail (set-password link). FAILED never rolls the user back. */
    invitation: z.object({ status: z.enum(['SENT', 'FAILED']), channel: z.literal('EMAIL'), expiresAt: z.string() }),
  })
  .meta({ id: 'PlatformUserCreateResponse' });
export const PlatformUserUpdateRequest = z
  .object({ roles: RoleKeys.optional(), status: PlatformUserStatusValue.optional(), reason: ChangeReason })
  .strict()
  .refine((o) => o.roles !== undefined || o.status !== undefined, 'roles or status is required')
  .meta({ id: 'PlatformUserUpdateRequest' });

// ── E2 usage and licence report ──
export const UsageReportQuery = PageQuery.extend({
  asOf: IsoDate.optional(),
  planKey: z.string().trim().max(64).optional(),
  status: TenantStatusValue.optional(),
  q: z.string().trim().max(100).optional(),
});
export const UsageReportRow = z
  .object({
    tenantId: z.uuid(),
    orgCode: z.string(),
    name: z.string(),
    status: TenantStatusValue,
    planKey: z.string().nullable(),
    planName: z.string().nullable(),
    /** Users with status ACTIVE (licence seats in use) on the measured day */
    activeUsers: z.number().int(),
    totalUsers: z.number().int(),
    /** Effective max_users (null = unlimited) */
    maxUsers: z.number().int().nullable(),
    utilizationPct: z.number().nullable(),
    devices: z.number().int(),
    hierarchyDepthUsed: z.number().int(),
    maxHierarchyLevels: z.number().int(),
    modulesEnabled: z.number().int(),
    storageGb: z.number(),
    /** usage_daily day the figures come from (null = never measured) */
    measuredOn: IsoDate.nullable(),
  })
  .meta({ id: 'UsageReportRow' });
export const UsageReport = z
  .object({
    totals: z.object({
      organizations: z.number().int(),
      activeUsers: z.number().int(),
      totalUsers: z.number().int(),
      /** Sum of max_users; null when any organization is unlimited */
      licensedUsers: z.number().int().nullable(),
      devices: z.number().int(),
      storageGb: z.number(),
    }),
    rows: z.array(UsageReportRow),
    page: z.number().int(),
    pageSize: z.number().int(),
    total: z.number().int(),
    hasMore: z.boolean(),
    /** Day the report is for (default today in the platform time zone) */
    asOf: IsoDate,
  })
  .meta({ id: 'UsageReport' });

// ── RPT-19 / RPT-20 (PHASE11_CONTRACT §4.4) ──
const PlatformReportFilters = PageQuery.extend({
  planKey: z.string().trim().max(64).optional(),
  status: TenantStatusValue.optional(),
  q: z.string().trim().max(100).optional(),
});
const Rpt19Filters = PlatformReportFilters.extend({
  /** Default: the 30 days up to yesterday; at most 366 days */
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  industry: z.string().trim().max(64).optional(),
  country: Country.optional(),
});
const Rpt20Filters = PlatformReportFilters.extend({
  /** Only organizations that use more than 80 % of their users or their storage */
  over80: z.enum(['true', 'false']).optional(),
});
const FileOf = {
  format: z.enum(['CSV', 'XLSX', 'PDF']),
  /** Language of the headings */
  lang: z.enum(['en', 'hi', 'mr']).default('en'),
};
const ordered = (q: { from?: string; to?: string }) => !q.from || !q.to || q.from <= q.to;
const ORDER = { path: ['from'], message: 'from must be ≤ to' };
export const Rpt19Query = Rpt19Filters.refine(ordered, ORDER);
export const Rpt20Query = Rpt20Filters;
export const Rpt19ExportQuery = Rpt19Filters.extend(FileOf).refine(ordered, ORDER);
export const Rpt20ExportQuery = Rpt20Filters.extend(FileOf);

const PageFacts = {
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  hasMore: z.boolean(),
};
export const PlatformUsageDayRow = z
  .object({
    date: IsoDate,
    tenantId: z.uuid(),
    orgCode: z.string(),
    name: z.string(),
    /** Plan of the running subscription today; null = none */
    planKey: z.string().nullable(),
    planName: z.string().nullable(),
    /** Users with a sign-in or a synced action on that day */
    activeUsers: z.number().int(),
    devices: z.number().int(),
    /** Visits completed on that day; null = not measured (days before this was counted) */
    visits: z.number().int().nullable(),
    storageGb: z.number(),
    /** null = not measured: calls of the API are not counted per organization yet */
    apiCalls: z.number().int().nullable(),
  })
  .meta({ id: 'PlatformUsageDayRow' });
export const Rpt19Report = z
  .object({
    from: IsoDate,
    to: IsoDate,
    /** Totals of all filtered rows. Active users, devices and storage are no sums over days. */
    totals: z.object({ organizations: z.number().int(), visits: z.number().int().nullable() }),
    rows: z.array(PlatformUsageDayRow),
    ...PageFacts,
  })
  .meta({ id: 'Rpt19Report' });
export const LicenceUseRow = z
  .object({
    tenantId: z.uuid(),
    orgCode: z.string(),
    name: z.string(),
    status: TenantStatusValue,
    planKey: z.string().nullable(),
    planName: z.string().nullable(),
    /** TRIAL, ACTIVE, EXPIRED, CANCELLED of the running subscription, else of the last one; null = never had one */
    subscriptionStatus: z.string().nullable(),
    startDate: IsoDate.nullable(),
    endDate: IsoDate.nullable(),
    /** Days until the last day (0 = ends today, below 0 = ended) */
    daysLeft: z.number().int().nullable(),
    usersUsed: z.number().int(),
    /** Limits: null = no limit */
    usersLimit: z.number().int().nullable(),
    usersPct: z.number().nullable(),
    levelsUsed: z.number().int(),
    levelsLimit: z.number().int(),
    storageGbUsed: z.number(),
    storageGbLimit: z.number().nullable(),
    storagePct: z.number().nullable(),
    paymentStatus: z.string().nullable(),
    /** Day of the figures; null = never measured */
    measuredOn: IsoDate.nullable(),
  })
  .meta({ id: 'LicenceUseRow' });
export const Rpt20Report = z
  .object({ asOf: IsoDate, rows: z.array(LicenceUseRow), ...PageFacts })
  .meta({ id: 'Rpt20Report' });

// ── E3 platform system settings ──
const Days = z.number().int();
export const BillingPolicySetting = z
  .object({
    reminderDays: z
      .array(Days.min(1).max(365))
      .min(1)
      .max(10)
      .refine((a) => new Set(a).size === a.length, 'duplicate day'),
    graceDays: Days.min(0).max(90),
    trialDays: Days.min(1).max(365),
  })
  .strict()
  .meta({ id: 'BillingPolicySetting' });
export const PlatformSecuritySetting = z
  .object({
    passwordMinLength: z.number().int().min(8).max(128),
    lockoutThreshold: z.number().int().min(1).max(50),
    lockoutMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
    sessionIdleMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60),
  })
  .strict()
  .meta({ id: 'PlatformSecuritySetting' });
export type PlatformSecuritySetting = z.infer<typeof PlatformSecuritySetting>;
export const QuotaAlertsSetting = z
  .object({
    thresholdsPct: z
      .array(z.number().int().min(1).max(100))
      .min(1)
      .max(10)
      .refine((a) => new Set(a).size === a.length, 'duplicate threshold'),
  })
  .strict()
  .meta({ id: 'QuotaAlertsSetting' });
export type QuotaAlertsSetting = z.infer<typeof QuotaAlertsSetting>;
/** How long the ids that phones give to what they send are remembered (a repetition after that is saved again). */
export const ClientRequestsSetting = z
  .object({ retentionDays: z.number().int().min(90).max(3650) })
  .strict()
  .meta({ id: 'ClientRequestsSetting' });
export type ClientRequestsSetting = z.infer<typeof ClientRequestsSetting>;
export const SYSTEM_SETTING_KEYS = ['billing.policy', 'platform.security', 'quota.alerts', 'client.requests'] as const;
export type SystemSettingKey = (typeof SYSTEM_SETTING_KEYS)[number];
export const SYSTEM_SETTING_SCHEMAS = {
  'billing.policy': BillingPolicySetting,
  'platform.security': PlatformSecuritySetting,
  'quota.alerts': QuotaAlertsSetting,
  'client.requests': ClientRequestsSetting,
} as const;
export const SystemSettings = z
  .object({
    /** Optimistic version of the settings set (send it back on PATCH) */
    version: z.number().int(),
    settings: z.object({
      'billing.policy': BillingPolicySetting,
      'platform.security': PlatformSecuritySetting,
      'quota.alerts': QuotaAlertsSetting,
      'client.requests': ClientRequestsSetting,
    }),
    updatedAt: z.string().nullable(),
    updatedBy: z.object({ id: z.uuid(), name: z.string().nullable() }).nullable(),
  })
  .meta({ id: 'SystemSettings' });
export const SystemSettingUpdateRequest = z
  .object({
    key: z.enum(SYSTEM_SETTING_KEYS),
    value: z.unknown(),
    reason: ChangeReason,
    version: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'SystemSettingUpdateRequest' });
export const SystemSettingHistoryQuery = PageQuery.extend({ key: z.enum(SYSTEM_SETTING_KEYS).optional() });
export const SystemSettingHistoryRow = z
  .object({
    id: z.uuid(),
    key: z.string(),
    version: z.number().int().nullable(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    reason: z.string().nullable(),
    actorPlatformUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'SystemSettingHistoryRow' });
export const SystemSettingHistoryList = z.array(SystemSettingHistoryRow).meta({ id: 'SystemSettingHistoryList' });

// ── State of the server (GET /platform/system/status) ──
export const PlatformSystemStatus = z
  .object({
    database: z.object({
      /**
       * Age of the oldest open write transaction on the database server at the last check of this API instance (every
       * 15 s); phones get no rows newer than it. null = not measured.
       */
      oldestWriteTransactionSeconds: z.number().int().nullable(),
      warnSeconds: z.number().int(),
      alertSeconds: z.number().int(),
    }),
  })
  .meta({ id: 'PlatformSystemStatus' });

// ── E4 dashboard filters ──
export const DashboardQuery = z
  .object({
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    planKey: z.string().trim().max(64).optional(),
    status: TenantStatusValue.optional(),
    industry: z.string().trim().max(64).optional(),
    country: Country.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { path: ['from'], message: 'from must be ≤ to' });

// ── E5 organization detail views ──
export const TenantUserQuery = PageQuery.extend({ q: z.string().trim().max(100).optional() });
export const TenantUserViewRow = z
  .object({
    id: z.uuid(),
    employeeCode: z.string(),
    name: z.string(),
    roles: z.array(z.string()),
    status: z.string(),
    mobileMasked: z.string(),
    emailMasked: z.string().nullable(),
    lastLoginAt: z.string().nullable(),
  })
  .meta({ id: 'TenantUserViewRow' });
export const TenantUserViewList = z.array(TenantUserViewRow).meta({ id: 'TenantUserViewList' });
export const TenantDeviceViewRow = z
  .object({
    id: z.uuid(),
    userName: z.string().nullable(),
    platform: z.string(),
    appBuild: z.number().int().nullable(),
    status: z.string(),
    lastSeenAt: z.string().nullable(),
  })
  .meta({ id: 'TenantDeviceViewRow' });
export const TenantDeviceViewList = z.array(TenantDeviceViewRow).meta({ id: 'TenantDeviceViewList' });
export const TenantAuditQuery = PageQuery.extend({ action: z.string().trim().max(100).optional() });
export const TenantAuditViewRow = z
  .object({
    id: z.uuid(),
    action: z.string(),
    entity: z.string(),
    entityId: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    channel: z.string().nullable(),
    reason: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'TenantAuditViewRow' });
export const TenantAuditViewList = z.array(TenantAuditViewRow).meta({ id: 'TenantAuditViewList' });
export const HierarchySummaryRow = z
  .object({
    treeKey: z.string(),
    levelOrder: z.number().int(),
    levelName: z.string().nullable(),
    users: z.number().int(),
  })
  .meta({ id: 'HierarchySummaryRow' });
export const HierarchySummary = z.array(HierarchySummaryRow).meta({ id: 'HierarchySummary' });

// ── E7 quota alerts ──
export const QuotaAlertQuery = PageQuery.extend({ tenantId: z.uuid().optional() });
export const QuotaAlertRow = z
  .object({
    id: z.uuid(),
    tenantId: z.uuid(),
    orgCode: z.string(),
    name: z.string(),
    metric: z.string(),
    thresholdPct: z.number().int(),
    usage: z.number().int(),
    limit: z.number().int(),
    periodKey: z.string(),
    resolvedAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'QuotaAlertRow' });
export const QuotaAlertList = z.array(QuotaAlertRow).meta({ id: 'QuotaAlertList' });
