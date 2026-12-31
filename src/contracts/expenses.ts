import { z } from 'zod';
import { IsoDate, StoredIsoDate } from './common.js';

/**
 * PHASE9_CONTRACT §8 — expense claims (phone: create / edit / submit / withdraw, also offline as sync entity
 * `expense_claim`; web: review, decisions, policies, exports). Amounts are numbers with 2 decimals.
 */
const Labels = z.record(z.string(), z.string());
const Money = z.number().min(0).max(10_000_000);
const bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const EXPENSE_VIOLATIONS = [
  'OVER_CAP',
  'NO_RECEIPT',
  'DISTANCE_MISMATCH',
  'DUPLICATE_RECEIPT',
  'OUTSIDE_CLAIM_PERIOD',
  'FUTURE_DATE',
  'LATE_SUBMISSION',
  'POLICY_MISSING',
] as const;

export const ExpenseViolation = z
  .object({
    code: z.enum(EXPENSE_VIOLATIONS),
    policyId: z.uuid().nullable(),
    params: z.record(z.string(), z.unknown()),
    message: z.string(),
  })
  .meta({ id: 'ExpenseViolation' });

export const ExpenseItemInput = z
  .object({
    /** client id (kept across saves) */
    id: z.uuid().optional(),
    typeCode: z.string().min(1).max(64),
    // StoredIsoDate: an old date of this draft may come back unchanged; a new / changed one must be in the year range
    date: StoredIsoDate,
    amount: Money,
    description: z.string().max(1000).nullish(),
    distanceKm: z.number().min(0).max(5000).nullish(),
    customerId: z.uuid().nullish(),
    visitId: z.uuid().nullish(),
    receiptFileIds: z.array(z.uuid()).max(5).optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .meta({ id: 'ExpenseItemInput' });

export const ExpenseClaimDraft = z
  .object({
    /** client id (offline create) */
    id: z.uuid().optional(),
    title: z.string().trim().max(200).nullish(),
    // StoredIsoDate: see ExpenseItemInput.date (checked by the service)
    periodFrom: StoredIsoDate,
    periodTo: StoredIsoDate,
    items: z.array(ExpenseItemInput).max(100),
    customData: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .meta({ id: 'ExpenseClaimDraft' });

export const ExpenseClaimUpdate = ExpenseClaimDraft.omit({ id: true })
  .extend({ version: z.number().int().min(1) })
  .strict()
  .meta({ id: 'ExpenseClaimUpdate' });

export const ExpenseItemAdjustment = z
  .object({
    itemId: z.uuid(),
    approvedAmount: Money,
    comment: z.string().max(1000).nullish(),
  })
  .strict()
  .meta({ id: 'ExpenseItemAdjustment' });

export const ExpenseClaimTransition = z
  .object({
    action: z.string().min(1).max(64),
    version: z.number().int().min(1),
    comment: z.string().trim().max(2000).nullish(),
    itemAdjustments: z.array(ExpenseItemAdjustment).max(100).optional(),
  })
  .strict()
  .meta({ id: 'ExpenseClaimTransition' });

export const ExpenseItem = z
  .object({
    id: z.uuid(),
    typeCode: z.string(),
    date: IsoDate,
    amount: z.number(),
    description: z.string().nullable(),
    distanceKm: z.number().nullable(),
    autoDistanceKm: z.number().nullable(),
    ratePerKm: z.number().nullable(),
    receiptFileIds: z.array(z.uuid()),
    customerId: z.uuid().nullable(),
    visitId: z.uuid().nullable(),
    violations: z.array(ExpenseViolation),
    approvedAmount: z.number().nullable(),
    comment: z.string().nullable(),
    customData: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'ExpenseItem' });

export const ExpenseClaimRow = z
  .object({
    id: z.uuid(),
    number: z.string(),
    userId: z.uuid(),
    userName: z.string().nullable(),
    /**
     * Simulator round 3: the reason given with the current status by someone other than the claimant (reject / return
     * / approve comment; null without one) and who gave it
     */
    decisionComment: z.string().nullable(),
    decidedByName: z.string().nullable(),
    periodFrom: IsoDate,
    periodTo: IsoDate,
    title: z.string().nullable(),
    status: z.string(),
    statusLabels: Labels,
    statusCategory: z.string().nullable(),
    currency: z.string(),
    totalAmount: z.number(),
    approvedAmount: z.number().nullable(),
    itemCount: z.number().int(),
    violationCount: z.number().int(),
    approvalRequestId: z.uuid().nullable(),
    submittedAt: z.string().nullable(),
    decidedAt: z.string().nullable(),
    paidAt: z.string().nullable(),
    exportedAt: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'ExpenseClaimRow' });

export const ExpenseClaimHistoryEntry = z
  .object({
    id: z.uuid(),
    kind: z.string(),
    action: z.string().nullable(),
    fromState: z.string().nullable(),
    toState: z.string().nullable(),
    comment: z.string().nullable(),
    data: z.record(z.string(), z.unknown()),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    source: z.string(),
    at: z.string(),
  })
  .meta({ id: 'ExpenseClaimHistoryEntry' });

export const ExpenseClaim = ExpenseClaimRow.extend({
  items: z.array(ExpenseItem),
  /** workflow actions the caller may run now */
  actions: z.array(
    z.object({
      action: z.string(),
      to: z.string(),
      labels: Labels,
      reasonRequired: z.boolean(),
      /** review fix (§11.12): this action accepts `itemAdjustments` (transition metadata; seeded approve = true) */
      allowsItemAdjustments: z.boolean(),
    }),
  ),
  customData: z.record(z.string(), z.unknown()),
  /** §4.2d (P11-B179): a place somebody else filled in was left out (sent only when true) */
  positionsHidden: z.literal(true).optional(),
}).meta({ id: 'ExpenseClaim' });

export const ExpenseClaimDetail = ExpenseClaim.extend({
  history: z.array(ExpenseClaimHistoryEntry),
}).meta({ id: 'ExpenseClaimDetail' });

export const MobileExpenseClaimsQuery = z
  .object({
    status: z.string().max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(30),
  })
  .meta({ id: 'MobileExpenseClaimsQuery' });

export const ExpenseClaimsQuery = z
  .object({
    status: z.string().max(64).optional(),
    userId: z.uuid().optional(),
    /** people of this node's subtree (reporting / territory nodes of the caller's scope) */
    nodeId: z.uuid().optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    /** only claims with at least one violation (any code) or this code */
    violation: z.string().max(64).optional(),
    exported: bool,
    mine: bool,
    q: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .meta({ id: 'ExpenseClaimsQuery' });

export const ExpenseDayQuery = z.object({ date: IsoDate.optional() }).meta({ id: 'ExpenseDayQuery' });

export const ExpenseDistance = z
  .object({
    date: IsoDate,
    distanceKm: z.number().nullable(),
    source: z.enum(['SUMMARY', 'LIVE', 'NONE']),
    ratePerKm: z.number().nullable(),
    suggestedAmount: z.number().nullable(),
  })
  .meta({ id: 'ExpenseDistance' });

export const ExpensePolicyPeriod = z.enum(['PER_ITEM', 'PER_DAY', 'PER_MONTH']);

export const ExpenseTypePolicy = z
  .object({
    typeCode: z.string(),
    labels: Labels,
    distanceBased: z.boolean(),
    receiptRequired: z.boolean(),
    policyId: z.uuid().nullable(),
    policyCode: z.string().nullable(),
    period: ExpensePolicyPeriod.nullable(),
    capAmount: z.number().nullable(),
    ratePerKm: z.number().nullable(),
    receiptRequiredAbove: z.number().nullable(),
    distanceTolerancePct: z.number().int().nullable(),
  })
  .meta({ id: 'ExpenseTypePolicy' });

export const MyExpensePolicy = z
  .object({
    date: IsoDate,
    currency: z.string(),
    submitWithinDays: z.number().int(),
    types: z.array(ExpenseTypePolicy),
  })
  .meta({ id: 'MyExpensePolicy' });

const AppliesTo = z
  .object({
    roleIds: z.array(z.uuid()).max(100).optional(),
    gradeCodes: z.array(z.string().max(64)).max(100).optional(),
  })
  .strict();

export const ExpensePolicyInput = z
  .object({
    code: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().trim().min(1).max(200),
    typeCode: z.string().min(1).max(64),
    appliesTo: AppliesTo.default({}),
    period: ExpensePolicyPeriod,
    capAmount: Money.nullish(),
    ratePerKm: z.number().min(0).max(10_000).nullish(),
    receiptRequiredAbove: Money.nullish(),
    distanceTolerancePct: z.number().int().min(0).max(1000).default(10),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullish(),
  })
  .strict()
  .meta({ id: 'ExpensePolicyInput' });

export const ExpensePolicyPatch = ExpensePolicyInput.omit({ code: true })
  .partial()
  .extend({ version: z.number().int().min(1), reason: z.string().trim().max(500).optional() })
  .strict()
  .meta({ id: 'ExpensePolicyPatch' });

export const ExpensePolicyVersionRequest = z
  .object({ version: z.number().int().min(1), reason: z.string().trim().max(500).optional() })
  .strict()
  .meta({ id: 'ExpensePolicyVersionRequest' });

export const ExpensePolicyRow = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    typeCode: z.string(),
    appliesTo: z.object({ roleIds: z.array(z.uuid()).optional(), gradeCodes: z.array(z.string()).optional() }),
    period: ExpensePolicyPeriod,
    capAmount: z.number().nullable(),
    ratePerKm: z.number().nullable(),
    receiptRequiredAbove: z.number().nullable(),
    distanceTolerancePct: z.number().int(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullable(),
    active: z.boolean(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'ExpensePolicyRow' });

export const ExpensePoliciesQuery = z
  .object({ typeCode: z.string().max(64).optional(), active: bool })
  .meta({ id: 'ExpensePoliciesQuery' });

export const ExpenseExportRequest = z
  .object({
    from: IsoDate,
    to: IsoDate,
    /** claim status to export (default APPROVED) */
    status: z.string().max(64).optional(),
    format: z.enum(['CSV', 'XLSX']).default('CSV'),
    /** master expense_export_profile code (seed PAYROLL, ACCOUNTING) */
    profile: z.string().min(1).max(64),
    markExported: z.boolean().default(false),
    /** review M1: claims already exported are left out unless this is true (an explicit re-export) */
    includeExported: z.boolean().default(false),
  })
  .strict()
  .meta({ id: 'ExpenseExportRequest' });

export const ExpenseExportRow = z
  .object({
    id: z.uuid(),
    exportJobId: z.uuid(),
    status: z.string(),
    profile: z.string(),
    format: z.string(),
    rowCount: z.number().int(),
    claimCount: z.number().int(),
    fileId: z.uuid().nullable(),
    fileName: z.string().nullable(),
    markExported: z.boolean(),
    createdBy: z.object({ id: z.uuid(), name: z.string().nullable() }).nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'ExpenseExportRow' });

export const ExpenseExportsQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(30),
  })
  .meta({ id: 'ExpenseExportsQuery' });
