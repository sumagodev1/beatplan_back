import { z } from 'zod';
import { IsoDate, LanguageLabels, PageQuery } from './common.js';
import { BillingCycleValue, Reason, SubscriptionSummary } from './tenants.js';

/**
 * Phase 3 — entitlement catalogue, plans, prices, add-ons, subscriptions, manual payments, renewal reminders, jobs.
 * docs/generated/PHASE3_CONTRACT.md §3.
 */
export const FeatureKindValue = z.enum(['MODULE', 'LIMIT', 'FEATURE']);
const Key = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'lower_snake_case');
const PlanKey = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/, 'UPPER_SNAKE_CASE');
/** Money as a decimal string with up to 2 decimals (never a float). */
export const Money = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === 'number' ? v.toFixed(2) : v.trim()))
  .pipe(z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Expected an amount like 1999.00'));
const Currency = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/)
  .transform((s) => s.toUpperCase());

// ── Entitlement catalogue (modules / limits / features) ──
export const FeatureRow = z
  .object({
    key: z.string(),
    kind: FeatureKindValue,
    category: z.string(),
    labels: LanguageLabels,
    description: z.string().nullable(),
    unit: z.string().nullable(),
    sortOrder: z.number().int(),
    isActive: z.boolean(),
  })
  .meta({ id: 'FeatureRow' });
export const FeatureList = z.array(FeatureRow).meta({ id: 'FeatureList' });
export const FeatureCreateRequest = z
  .object({
    key: Key,
    kind: FeatureKindValue,
    category: z.string().trim().min(1).max(32),
    labels: LanguageLabels.refine((l) => !!l.en, 'labels.en is required'),
    description: z.string().trim().max(500).optional(),
    unit: z.string().trim().max(32).optional(),
    sortOrder: z.number().int().default(0),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'FeatureCreateRequest' });
export const FeatureUpdateRequest = z
  .object({
    category: z.string().trim().min(1).max(32).optional(),
    labels: LanguageLabels.optional(),
    description: z.string().trim().max(500).nullable().optional(),
    unit: z.string().trim().max(32).nullable().optional(),
    sortOrder: z.number().int().optional(),
    isActive: z.boolean().optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'FeatureUpdateRequest' });

// ── Plans ──
export const PlanEntitlementInput = z
  .object({
    featureKey: z.string().min(1).max(64),
    enabled: z.boolean().default(true),
    /** LIMIT kind: null = unlimited */
    limitValue: z.number().int().min(0).max(10_000_000).nullable().optional(),
  })
  .strict()
  .meta({ id: 'PlanEntitlementInput' });
export const PlanPriceInput = z
  .object({
    billingCycle: BillingCycleValue,
    minLevels: z.number().int().min(1).max(50).default(1),
    maxLevels: z.number().int().min(1).max(50).nullable().optional(),
    currency: Currency.default('INR'),
    amount: Money,
    isActive: z.boolean().default(true),
  })
  .strict()
  .refine((p) => p.maxLevels == null || p.maxLevels >= p.minLevels, 'maxLevels must be ≥ minLevels')
  .meta({ id: 'PlanPriceInput' });
export const PlanCreateRequest = z
  .object({
    key: PlanKey,
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(1000).optional(),
    tierOrder: z.number().int().min(0).max(1000),
    /** Omitted = the platform default billing.policy.trialDays (system settings, close-out E3) */
    trialDays: z.number().int().min(0).max(180).optional(),
    entitlements: z.array(PlanEntitlementInput).max(500),
    prices: z.array(PlanPriceInput).max(200),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'PlanCreateRequest' });
export const PlanUpdateRequest = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    tierOrder: z.number().int().min(0).max(1000).optional(),
    trialDays: z.number().int().min(0).max(180).optional(),
    isActive: z.boolean().optional(),
    /** Replaces the plan's entitlement set (all tenants on the plan get the new entitlements at once) */
    entitlements: z.array(PlanEntitlementInput).max(500).optional(),
    /**
     * Replaces the price list (existing subscriptions keep their period price until renewal). Refused (400) when an
     * organization on the plan — or scheduled to move to it — would have no price for its cycle and depth band.
     */
    prices: z.array(PlanPriceInput).max(200).optional(),
    /** A new entitlement set below some organization's usage → 409 QUOTA_EXCEEDED unless force + remediationPlan */
    force: z.boolean().default(false),
    remediationPlan: z.string().trim().min(10).max(2000).optional(),
    reason: Reason,
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.force && !o.remediationPlan)
      ctx.addIssue({ code: 'custom', path: ['remediationPlan'], message: 'required when force is true' });
  })
  .meta({ id: 'PlanUpdateRequest' });
export const PlanRow = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    tierOrder: z.number().int(),
    trialDays: z.number().int(),
    isActive: z.boolean(),
    version: z.number().int(),
    entitlements: z.array(
      z.object({
        featureKey: z.string(),
        kind: z.string(),
        enabled: z.boolean(),
        limitValue: z.number().int().nullable(),
      }),
    ),
    prices: z.array(
      z.object({
        id: z.uuid(),
        billingCycle: BillingCycleValue,
        minLevels: z.number().int(),
        maxLevels: z.number().int().nullable(),
        currency: z.string(),
        amount: z.string(),
        isActive: z.boolean(),
      }),
    ),
    activeSubscriptions: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'PlanRow' });
export const PlanList = z.array(PlanRow).meta({ id: 'PlanList' });

// ── Add-ons ──
export const AddonRow = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    featureKey: z.string(),
    kind: FeatureKindValue,
    limitIncrement: z.number().int().nullable(),
    prices: z.record(z.string(), z.string()),
    currency: z.string(),
    isActive: z.boolean(),
  })
  .meta({ id: 'AddonRow' });
export const AddonList = z.array(AddonRow).meta({ id: 'AddonList' });
const AddonPrices = z.object({ MONTHLY: Money.optional(), QUARTERLY: Money.optional(), ANNUAL: Money.optional() });
export const AddonCreateRequest = z
  .object({
    key: PlanKey,
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500).optional(),
    featureKey: z.string().min(1).max(64),
    limitIncrement: z.number().int().min(1).max(1_000_000).optional(),
    prices: AddonPrices,
    currency: Currency.default('INR'),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'AddonCreateRequest' });
export const AddonUpdateRequest = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    limitIncrement: z.number().int().min(1).max(1_000_000).optional(),
    prices: AddonPrices.optional(),
    isActive: z.boolean().optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'AddonUpdateRequest' });

// ── Tenant subscription ──
export const TenantAddonRow = z
  .object({
    id: z.uuid(),
    addonId: z.uuid(),
    addonKey: z.string(),
    name: z.string(),
    featureKey: z.string(),
    quantity: z.number().int(),
    status: z.enum(['ACTIVE', 'REMOVED']),
    startDate: IsoDate,
    endDate: IsoDate.nullable(),
  })
  .meta({ id: 'TenantAddonRow' });
export const TenantSubscriptionView = z
  .object({
    current: SubscriptionSummary.nullable(),
    addons: z.array(TenantAddonRow),
    reminderDays: z.array(z.number().int()),
    nextReminderOn: IsoDate.nullable(),
  })
  .meta({ id: 'TenantSubscriptionView' });

export const SubscriptionAssignRequest = z
  .object({
    planKey: z.string().trim().min(1).max(64),
    billingCycle: BillingCycleValue,
    startDate: IsoDate.optional(),
    trial: z.boolean().default(false),
    trialDays: z.number().int().min(1).max(180).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'SubscriptionAssignRequest' });
export const PlanChangeRequest = z
  .object({
    planKey: z.string().trim().min(1).max(64),
    billingCycle: BillingCycleValue.optional(),
    /**
     * Default NEXT_CYCLE (C.1 #7). IMMEDIATE applies the plan now and re-prices the current period from the catalogue
     * (price, currency, depth band; 400 when the plan has no price). A billing-cycle change is only possible with
     * NEXT_CYCLE (or on a TRIAL).
     */
    effective: z.enum(['NEXT_CYCLE', 'IMMEDIATE']).default('NEXT_CYCLE'),
    /** Downgrade with violations: only with force + remediationPlan (S04-121) */
    force: z.boolean().default(false),
    remediationPlan: z.string().trim().min(10).max(2000).optional(),
    reason: Reason,
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.force && !o.remediationPlan)
      ctx.addIssue({ code: 'custom', path: ['remediationPlan'], message: 'required when force is true' });
  })
  .meta({ id: 'PlanChangeRequest' });
export const PreflightViolation = z
  .object({
    featureKey: z.string(),
    kind: FeatureKindValue,
    /** LIMIT: current usage; MODULE / FEATURE: 1 when the organization has data / use of it */
    used: z.number().int(),
    currentLimit: z.number().int().nullable(),
    newLimit: z.number().int().nullable(),
    /** Human-readable affected records, e.g. "12 active users over the limit" */
    affected: z.string(),
  })
  .meta({ id: 'PreflightViolation' });
export const PlanPreflight = z
  .object({
    fromPlanKey: z.string().nullable(),
    toPlanKey: z.string(),
    direction: z.enum(['UPGRADE', 'DOWNGRADE', 'SAME_TIER']),
    ok: z.boolean(),
    violations: z.array(PreflightViolation),
    modulesLost: z.array(z.string()),
    modulesGained: z.array(z.string()),
    /** Disabling a module or lowering a limit never deletes data (S04-120) */
    dataDeleted: z.literal(false),
  })
  .meta({ id: 'PlanPreflight' });
export const PlanChangeResponse = z
  .object({
    preflight: PlanPreflight,
    subscription: SubscriptionSummary,
    applied: z.enum(['SCHEDULED', 'IMMEDIATE']),
  })
  .meta({ id: 'PlanChangeResponse' });
export const SubscriptionRenewRequest = z
  .object({ billingCycle: BillingCycleValue.optional(), reason: Reason })
  .strict()
  .meta({ id: 'SubscriptionRenewRequest' });
export const SubscriptionExtendRequest = z
  .object({
    endDate: IsoDate,
    reason: Reason,
  })
  .strict()
  .meta({ id: 'SubscriptionExtendRequest' });
export const SubscriptionUpdateRequest = z
  .object({
    autoRenew: z.boolean().optional(),
    paymentStatus: z.enum(['PENDING', 'PAID', 'OVERDUE', 'WAIVED']).optional(),
    reason: Reason,
  })
  .strict()
  .refine((o) => o.autoRenew !== undefined || o.paymentStatus !== undefined, 'Nothing to change')
  .meta({ id: 'SubscriptionUpdateRequest' });
export const ReasonRequest = z.object({ reason: Reason }).strict().meta({ id: 'ReasonRequest' });
export const AddonAttachRequest = z
  .object({
    addonKey: z.string().trim().min(1).max(64),
    quantity: z.number().int().min(1).max(1000).default(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'AddonAttachRequest' });
export const SubscriptionHistoryRow = z
  .object({
    id: z.uuid(),
    subscriptionId: z.uuid(),
    action: z.string(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    reason: z.string().nullable(),
    effectiveDate: IsoDate,
    actorType: z.string(),
    actorPlatformUserId: z.uuid().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'SubscriptionHistoryRow' });
export const SubscriptionHistoryList = z.array(SubscriptionHistoryRow).meta({ id: 'SubscriptionHistoryList' });

// ── Manual payments ──
export const PAYMENT_METHODS = ['BANK_TRANSFER', 'CHEQUE', 'UPI', 'CASH', 'CARD', 'OTHER'] as const;
export const PaymentRecordRequest = z
  .object({
    amount: Money,
    currency: Currency.default('INR'),
    paidOn: IsoDate,
    method: z.enum(PAYMENT_METHODS),
    reference: z.string().trim().max(200).optional(),
    notes: z.string().trim().max(1000).optional(),
    periodStart: IsoDate.optional(),
    periodEnd: IsoDate.optional(),
    /**
     * Sets the subscription paymentStatus to PAID (default true) — only once the payments recorded for the current
     * period add up to its price; a partial payment keeps PENDING / OVERDUE.
     */
    markPaid: z.boolean().default(true),
    reason: Reason,
  })
  .strict()
  .superRefine((o, ctx) => {
    if (!(Number(o.amount) > 0)) ctx.addIssue({ code: 'custom', path: ['amount'], message: 'must be greater than 0' });
    if (o.periodStart && o.periodEnd && o.periodStart > o.periodEnd)
      ctx.addIssue({ code: 'custom', path: ['periodEnd'], message: 'must not be before periodStart' });
  })
  .meta({ id: 'PaymentRecordRequest' });
export const PaymentRow = z
  .object({
    id: z.uuid(),
    subscriptionId: z.uuid(),
    amount: z.string(),
    currency: z.string(),
    paidOn: IsoDate,
    method: z.string(),
    reference: z.string().nullable(),
    notes: z.string().nullable(),
    periodStart: IsoDate.nullable(),
    periodEnd: IsoDate.nullable(),
    gateway: z.string(),
    recordedBy: z.uuid().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'PaymentRow' });
export const PaymentList = z.array(PaymentRow).meta({ id: 'PaymentList' });
export const PaymentRecordResponse = PaymentRow.extend({
  /** Sum of the payments recorded for this subscription period (this one included) */
  paidForPeriod: z.string(),
  /** Price of the current period (null for a trial) */
  priceAmount: z.string().nullable(),
  /** Subscription payment status after this payment */
  paymentStatus: z.enum(['NOT_REQUIRED', 'PENDING', 'PAID', 'OVERDUE', 'WAIVED']),
}).meta({ id: 'PaymentRecordResponse' });

// ── Renewal reminders ──
export const ReminderRow = z
  .object({
    id: z.uuid().nullable(),
    tenantId: z.uuid(),
    tenantCode: z.string(),
    tenantName: z.string(),
    subscriptionId: z.uuid(),
    periodEnd: IsoDate,
    daysBefore: z.number().int(),
    dueOn: IsoDate,
    /**
     * SCHEDULED (upcoming, computed — not stored; id null) | SENDING (claimed, delivery in progress) | SENT | FAILED |
     * SKIPPED (superseded after a missed run)
     */
    status: z.enum(['SCHEDULED', 'SENDING', 'SENT', 'FAILED', 'SKIPPED']),
    sentAt: z.string().nullable(),
  })
  .meta({ id: 'ReminderRow' });
export const ReminderList = z.array(ReminderRow).meta({ id: 'ReminderList' });
export const ReminderQuery = PageQuery.extend({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  tenantId: z.uuid().optional(),
});

// ── Jobs ──
export const JobRunRow = z
  .object({
    id: z.uuid(),
    jobKey: z.string(),
    runFor: IsoDate,
    trigger: z.enum(['SCHEDULE', 'MANUAL']),
    /** RUNNING | SUCCEEDED | FAILED (FAILED also when every organization failed) */
    status: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED']),
    summary: z.unknown().nullable(),
    error: z.string().nullable(),
    attempt: z.number().int(),
    tenantId: z.uuid().nullable(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    heartbeatAt: z.string().nullable(),
    nextRetryAt: z.string().nullable(),
  })
  .meta({ id: 'JobRunRow' });
export const JobRow = z
  .object({
    key: z.string(),
    description: z.string(),
    schedule: z.string(),
    lastRun: JobRunRow.nullable(),
  })
  .meta({ id: 'JobRow' });
export const JobList = z.array(JobRow).meta({ id: 'JobList' });
export const JobRunRequest = z
  .object({
    /** Business date to run for; must not be later than today in JOBS_TIMEZONE (default today) */
    asOf: IsoDate.optional(),
    /** Run for one organization only (default: all) */
    tenantId: z.uuid().optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'JobRunRequest' });
/** Manual runs are asynchronous: the run is claimed (status RUNNING) and audited; poll GET /platform/jobs/runs/:id */
export const JobRunResponse = JobRunRow.meta({ id: 'JobRunResponse' });

export const BillingPolicy = z
  .object({
    renewalReminderDays: z.array(z.number().int().min(1).max(365)).min(1).default([30, 15, 7, 1]),
    /** Days after the period end before an unpaid / non-renewing subscription expires */
    graceDays: z.number().int().min(0).max(90).default(0),
  })
  .meta({ id: 'BillingPolicy' });
export type BillingPolicy = z.infer<typeof BillingPolicy>;
