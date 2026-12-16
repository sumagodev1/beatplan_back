import { z } from 'zod';
import { Email, Mobile, OrgCode } from './auth.js';
import { WorkflowDefinition } from './bootstrap.js';
import { IsoDate, LanguageLabels, PageQuery } from './common.js';

/**
 * Phase 3 — organizations (tenants), onboarding wizard, lifecycle, templates. docs/generated/PHASE3_CONTRACT.md §2.
 * Platform routes only (`/platform/*`, platform token, web only).
 */

/** Mandatory audit reason on Super Admin changes (stored in platform_audit_logs.reason). */
export const Reason = z.string().trim().min(1).max(500);
export const OptionalReason = Reason.optional();

export const TENANT_STATUSES = ['TRIAL', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'ARCHIVED'] as const;
export const TenantStatusValue = z.enum(TENANT_STATUSES);
export type TenantStatusValue = z.infer<typeof TenantStatusValue>;

export const BILLING_CYCLES = ['MONTHLY', 'QUARTERLY', 'ANNUAL'] as const;
export const BillingCycleValue = z.enum(BILLING_CYCLES);
export type BillingCycleValue = z.infer<typeof BillingCycleValue>;

export const HexColor = z
  .string()
  .trim()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'Expected a colour like #0F5C57')
  .transform((s) => s.toUpperCase());

const TimeZone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown IANA time zone');
export const Country = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, 'ISO 3166-1 alpha-2 country code')
  .transform((s) => s.toUpperCase());
const Name = z.string().trim().min(1).max(200);
const LongText = z.string().trim().max(1000);

/** https URL (http allowed only for localhost in development data). */
export const AssetUrl = z
  .url()
  .max(1000)
  .refine((u) => /^https:\/\//i.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(u), 'Must be https');

export const BrandingInput = z
  .object({
    primaryColor: HexColor,
    secondaryColor: HexColor.nullable().optional(),
    logoUrl: AssetUrl.nullable().optional(),
    appName: z.string().trim().min(1).max(40).nullable().optional(),
  })
  .strict()
  .meta({ id: 'BrandingInput' });
export type BrandingInput = z.infer<typeof BrandingInput>;

export const Branding = z
  .object({
    primaryColor: z.string(),
    secondaryColor: z.string().nullable(),
    logoUrl: z.string().nullable(),
    appName: z.string().nullable(),
  })
  .meta({ id: 'Branding' });
export type Branding = z.infer<typeof Branding>;

// ── Templates (data) ──
export const ROLE_CHANNELS = ['WEB', 'MOBILE', 'BOTH'] as const;
export const TemplateBundle = z
  .object({
    /** Tenant policies (policy_settings JSON); must include allowOfflineAttendance + visitRadiusMeters. */
    policies: z
      .looseObject({ allowOfflineAttendance: z.boolean(), visitRadiusMeters: z.number().int().positive() })
      .meta({ id: 'TemplatePolicies' }),
    branding: BrandingInput.partial().optional(),
    terminology: z.array(z.object({ key: z.string().min(1).max(64), labels: LanguageLabels })).default([]),
    masters: z
      .array(
        z.object({
          key: z.string().min(1).max(64),
          labels: LanguageLabels,
          /** Phase 6 */
          allowCustom: z.boolean().optional(),
          values: z.array(
            z.object({
              code: z.string().min(1).max(64),
              sortOrder: z.number().int().default(0),
              labels: LanguageLabels,
              color: z
                .string()
                .regex(/^#[0-9A-Fa-f]{6}$/)
                .nullish(),
              metadata: z.record(z.string(), z.unknown()).optional(),
            }),
          ),
        }),
      )
      .default([]),
    /** Phase 7: organization settings + calendars (shifts, weekly offs) copied into a new organization */
    orgSetup: z
      .object({
        settings: z.record(z.string(), z.unknown()).default({}),
        calendars: z
          .array(
            z.object({
              code: z.string().min(1).max(64),
              name: z.string().min(1).max(120),
              labels: LanguageLabels.default({}),
              isDefault: z.boolean().default(false),
              shifts: z
                .array(
                  z.object({
                    code: z.string().min(1).max(64),
                    name: z.string().min(1).max(120),
                    labels: LanguageLabels.default({}),
                    startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                    endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                    graceMinutes: z.number().int().min(0).default(0),
                    breakMinutes: z.number().int().min(0).default(0),
                    isDefault: z.boolean().default(false),
                  }),
                )
                .default([]),
              weeklyOffs: z
                .array(
                  z.object({
                    weekday: z.number().int().min(1).max(7),
                    weeks: z.array(z.number().int().min(1).max(5)).default([]),
                    halfDay: z.boolean().default(false),
                  }),
                )
                .default([]),
            }),
          )
          .default([]),
      })
      .optional(),
    workflows: z
      .array(
        z.object({
          key: z.string().min(1).max(64),
          labels: LanguageLabels.optional(),
          definition: WorkflowDefinition,
        }),
      )
      .default([]),
    roles: z
      .array(
        z.object({
          key: z
            .string()
            .min(1)
            .max(64)
            .regex(/^[A-Z][A-Z0-9_]*$/),
          name: z.string().min(1).max(100),
          /** Ignored since Phase 4: the channel is calculated from permissionKeys (F.6). Kept optional for old bundles. */
          channel: z.enum(ROLE_CHANNELS).optional(),
          dataScope: z.enum(['OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG']).optional(),
          permissionKeys: z.array(z.string().min(1).max(128)),
        }),
      )
      .min(1),
    /** Role given to the first Org Admin (must be one of roles[].key). */
    adminRoleKey: z.string().min(1),
    /** Default hierarchy levels (names) used for quotas until the Phase 5 tree builder. */
    hierarchyLevels: z
      .array(
        z.object({
          treeKey: z.string().min(1).max(64),
          levelOrder: z.number().int().min(1).max(50),
          name: z.string().min(1).max(100),
        }),
      )
      .default([]),
    /**
     * Phase 5: the organization's hierarchy trees (labels, sort, rules such as `removedNodeEscalation` /
     * `openItems`). ORG_REPORTING and TERRITORY always exist (the data scopes read them); missing ones are created
     * with empty labels (clients fall back to i18n).
     */
    hierarchyTrees: z
      .array(
        z.object({
          key: z
            .string()
            .min(1)
            .max(64)
            .regex(/^[A-Z][A-Z0-9_]*$/),
          sortOrder: z.number().int().default(0),
          labels: z.record(z.string(), z.string()).default({}),
          settings: z.record(z.string(), z.unknown()).default({}),
        }),
      )
      .default([]),
    /** Label of a level without a name, `{n}` = its 1-based position (e.g. { en: 'Level {n}' }) */
    hierarchyLevelFallbackLabels: z.record(z.string(), z.string()).default({}),
  })
  .superRefine((b, ctx) => {
    if (!b.roles.some((r) => r.key === b.adminRoleKey))
      ctx.addIssue({ code: 'custom', path: ['adminRoleKey'], message: 'must be one of roles[].key' });
  })
  .meta({ id: 'TemplateBundle' });
export type TemplateBundle = z.infer<typeof TemplateBundle>;

export const TemplateRow = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    industry: z.string().nullable(),
    isActive: z.boolean(),
    version: z.number().int(),
    summary: z.object({
      terminology: z.number().int(),
      masters: z.number().int(),
      workflows: z.number().int(),
      roles: z.number().int(),
    }),
    bundle: TemplateBundle.optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'TemplateRow' });
export const TemplateList = z.array(TemplateRow).meta({ id: 'TemplateList' });
export const TemplateCreateRequest = z
  .object({
    key: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[A-Z][A-Z0-9_]*$/),
    name: Name,
    description: LongText.optional(),
    industry: z.string().trim().max(64).optional(),
    bundle: TemplateBundle,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'TemplateCreateRequest' });
export const TemplateUpdateRequest = z
  .object({
    name: Name.optional(),
    description: LongText.nullable().optional(),
    industry: z.string().trim().max(64).nullable().optional(),
    isActive: z.boolean().optional(),
    bundle: TemplateBundle.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'TemplateUpdateRequest' });

// ── Onboarding wizard (one transactional request) ──
export const TREE_KEYS = ['ORG_REPORTING', 'TERRITORY'] as const;
export const TreeKey = z.enum(TREE_KEYS);
/** NULL = unlimited. */
const QuotaValue = z.number().int().min(0).max(10_000_000).nullable();
export const LevelQuotaInput = z
  .object({
    treeKey: TreeKey,
    levelOrder: z.number().int().min(1).max(50),
    levelName: z.string().trim().min(1).max(100).nullable().optional(),
    maxUsersInLevel: QuotaValue.optional(),
    maxUsersPerNode: QuotaValue.optional(),
    maxChildNodes: QuotaValue.optional(),
  })
  .strict()
  .meta({ id: 'LevelQuotaInput' });
export type LevelQuotaInput = z.infer<typeof LevelQuotaInput>;

export const OnboardTenantRequest = z
  .object({
    company: z
      .object({
        code: OrgCode,
        name: Name,
        legalName: Name.optional(),
        industry: z.string().trim().max(64).optional(),
        contactName: Name,
        contactEmail: Email,
        contactPhone: Mobile.optional(),
        address: LongText.optional(),
        country: Country.default('IN'),
        timezone: TimeZone.default('Asia/Kolkata'),
      })
      .strict(),
    subscription: z
      .object({
        planKey: z.string().trim().min(1).max(64),
        billingCycle: BillingCycleValue,
        startDate: IsoDate.optional(),
        trial: z.boolean().default(false),
        /** Defaults to the plan's trialDays */
        trialDays: z.number().int().min(1).max(180).optional(),
        /** Per-tenant overrides of plan limits (C-22) */
        quotas: z
          .object({
            maxUsers: QuotaValue.optional(),
            maxHierarchyLevels: z.number().int().min(1).max(50).optional(),
            storageGb: QuotaValue.optional(),
          })
          .strict()
          .optional(),
        levelQuotas: z.array(LevelQuotaInput).max(200).optional(),
      })
      .strict(),
    /** Final set of enabled module keys; omitted = the plan's modules */
    modules: z.array(z.string().min(1).max(64)).max(100).optional(),
    templateKey: z.string().trim().min(1).max(64).default('STANDARD'),
    branding: BrandingInput.optional(),
    admin: z
      .object({
        name: Name,
        email: Email,
        mobile: Mobile,
        employeeCode: z.string().trim().min(1).max(64).optional(),
      })
      .strict(),
    reason: OptionalReason,
  })
  .strict()
  .meta({ id: 'OnboardTenantRequest' });
export type OnboardTenantRequest = z.infer<typeof OnboardTenantRequest>;

export const SubscriptionSummary = z
  .object({
    id: z.uuid(),
    planId: z.uuid(),
    planKey: z.string(),
    planName: z.string(),
    status: z.enum(['TRIAL', 'ACTIVE', 'EXPIRED', 'CANCELLED']),
    billingCycle: BillingCycleValue,
    startDate: IsoDate,
    endDate: IsoDate,
    trialEndsOn: IsoDate.nullable(),
    priceAmount: z.string().nullable(),
    currency: z.string(),
    levelsBand: z.number().int(),
    paymentStatus: z.enum(['NOT_REQUIRED', 'PENDING', 'PAID', 'OVERDUE', 'WAIVED']),
    autoRenew: z.boolean(),
    scheduledChange: z
      .object({ planId: z.uuid(), planKey: z.string(), billingCycle: BillingCycleValue, effectiveDate: IsoDate })
      .nullable(),
    daysToExpiry: z.number().int(),
    version: z.number().int(),
  })
  .meta({ id: 'SubscriptionSummary' });
export type SubscriptionSummary = z.infer<typeof SubscriptionSummary>;

export const TransitionOption = z
  .object({
    toStatus: TenantStatusValue,
    action: z.string(),
    revokesSessions: z.boolean(),
    requiresReason: z.boolean(),
    /** The organization must have a current (TRIAL / ACTIVE) subscription (→ else 409 INVALID_TRANSITION) */
    requiresActiveSubscription: z.boolean(),
    labels: LanguageLabels,
  })
  .meta({ id: 'TransitionOption' });

export const TenantDetail = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    legalName: z.string().nullable(),
    industry: z.string().nullable(),
    country: z.string(),
    timezone: z.string(),
    status: TenantStatusValue,
    configVersion: z.number().int(),
    entitlementVersion: z.number().int(),
    maxHierarchyLevels: z.number().int(),
    contactName: z.string().nullable(),
    contactEmail: z.string().nullable(),
    contactPhone: z.string().nullable(),
    address: z.string().nullable(),
    templateKey: z.string().nullable(),
    branding: Branding,
    /** tenant_code may change only while TRIAL and never activated (C-30) */
    codeEditable: z.boolean(),
    activatedAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    subscription: SubscriptionSummary.nullable(),
    allowedTransitions: z.array(TransitionOption),
  })
  .meta({ id: 'TenantDetail' });
export type TenantDetail = z.infer<typeof TenantDetail>;

export const OnboardTenantResponse = z
  .object({
    tenant: TenantDetail,
    admin: z.object({
      id: z.uuid(),
      name: z.string(),
      email: z.string(),
      mobile: z.string(),
      employeeCode: z.string(),
      roleKey: z.string(),
    }),
    invitation: z.object({ status: z.enum(['SENT', 'FAILED']), channel: z.literal('EMAIL') }),
  })
  .meta({ id: 'OnboardTenantResponse' });

export const TENANT_SORTS = ['createdAt', 'name', 'code', 'status'] as const;
export const TenantListQuery = PageQuery.extend({
  search: z.string().trim().max(100).optional(),
  status: TenantStatusValue.optional(),
  industry: z.string().trim().max(64).optional(),
  country: Country.optional(),
  planKey: z.string().trim().max(64).optional(),
  sort: z.enum(TENANT_SORTS).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
});
export const TenantListRow = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    legalName: z.string().nullable(),
    industry: z.string().nullable(),
    country: z.string(),
    status: TenantStatusValue,
    configVersion: z.number().int(),
    maxHierarchyLevels: z.number().int(),
    activatedAt: z.string().nullable(),
    createdAt: z.string(),
    subscription: z
      .object({
        planKey: z.string(),
        planName: z.string(),
        status: z.string(),
        billingCycle: BillingCycleValue,
        endDate: IsoDate,
        paymentStatus: z.string(),
      })
      .nullable(),
  })
  .meta({ id: 'TenantListRow' });
export const TenantList = z.array(TenantListRow).meta({ id: 'TenantList' });

export const TenantUpdateRequest = z
  .object({
    code: OrgCode.optional(),
    name: Name.optional(),
    legalName: Name.nullable().optional(),
    industry: z.string().trim().max(64).nullable().optional(),
    contactName: Name.nullable().optional(),
    contactEmail: Email.nullable().optional(),
    contactPhone: Mobile.nullable().optional(),
    address: LongText.nullable().optional(),
    country: Country.optional(),
    timezone: TimeZone.optional(),
    reason: Reason,
  })
  .strict()
  .refine((o) => Object.keys(o).some((k) => k !== 'reason'), 'At least one field is required')
  .meta({ id: 'TenantUpdateRequest' });

export const StatusHistoryRow = z
  .object({
    id: z.uuid(),
    fromStatus: TenantStatusValue.nullable(),
    toStatus: TenantStatusValue,
    action: z.string(),
    reason: z.string().nullable(),
    actorType: z.enum(['PLATFORM_USER', 'SYSTEM']),
    actorPlatformUserId: z.uuid().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'StatusHistoryRow' });
export const StatusHistoryList = z.array(StatusHistoryRow).meta({ id: 'StatusHistoryList' });

export const TransitionRow = z
  .object({
    fromStatus: TenantStatusValue,
    toStatus: TenantStatusValue,
    action: z.string(),
    revokesSessions: z.boolean(),
    requiresReason: z.boolean(),
    /** The organization must have a current (TRIAL / ACTIVE) subscription (→ else 409 INVALID_TRANSITION) */
    requiresActiveSubscription: z.boolean(),
    labels: LanguageLabels,
  })
  .meta({ id: 'TransitionRow' });
export const TransitionList = z.array(TransitionRow).meta({ id: 'TransitionList' });

export const ResendInviteResponse = z
  .object({ status: z.enum(['SENT', 'FAILED']), userId: z.uuid() })
  .meta({ id: 'ResendInviteResponse' });
export const ResendInviteRequest = z
  /** userId: default the first Org Admin; must hold an admin role (template adminRoleKey or `role.record.manage`) */
  .object({ userId: z.uuid().optional(), reason: Reason })
  .strict()
  .meta({ id: 'ResendInviteRequest' });
