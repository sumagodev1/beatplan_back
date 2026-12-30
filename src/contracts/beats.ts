import { z } from 'zod';
import { SystemReason } from './system-reason.js';
import { inYearRangeRule, LanguageLabels } from './common.js';

/**
 * PHASE7_CONTRACT §5 / §11.6 — beats: an ordered customer list, preferred weekdays, effective-dated assignments
 * (employee or team), append-only history. Every change can be previewed (impact) and needs `confirmImpact` when it
 * touches open future visits (409 IMPACT_CONFIRMATION_REQUIRED).
 */
const Reason = z.string().trim().min(1).max(500);
const MasterCode = z.string().trim().min(1).max(64);
const IsoDate = z.iso.date().refine(...inYearRangeRule);
const BeatCode = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_./-]*$/, 'letters, digits, _ . / -');

/** Weekday codes on the wire (1 = MON … 7 = SUN in storage). */
export const WEEKDAY_CODES = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export const WeekdayCode = z.enum(WEEKDAY_CODES);
/** Input: a weekday code (any case, 3+ letters) or an ISO weekday number 1–7 → stored ISO number. */
export const WeekdayIn = z.union([
  z.number().int().min(1).max(7),
  z
    .string()
    .trim()
    .transform((s, c) => {
      const i = WEEKDAY_CODES.indexOf(s.slice(0, 3).toUpperCase() as (typeof WEEKDAY_CODES)[number]);
      if (i < 0) {
        c.addIssue({ code: 'custom', message: 'MON … SUN or 1 … 7' });
        return z.NEVER;
      }
      return i + 1;
    }),
]);

export const BeatAssignee = z
  .object({
    id: z.uuid(),
    kind: z.enum(['USER', 'TEAM']),
    /** user id (USER) or team id (TEAM) */
    targetId: z.uuid(),
    name: z.string().nullable(),
    effectiveFrom: z.string(),
    effectiveTo: z.string().nullable(),
    reason: z.string().nullable(),
    systemReason: SystemReason,
  })
  .meta({ id: 'BeatAssignee' });

export const BeatRow = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    description: z.string().nullable(),
    territoryNodeId: z.uuid().nullable(),
    territoryName: z.string().nullable(),
    preferredDays: z.array(WeekdayCode),
    /** master visit_frequency (alias `frequency`) */
    frequencyCode: z.string().nullable(),
    frequency: z.string().nullable(),
    /** master priority (alias `priority`) */
    priorityCode: z.string().nullable(),
    priority: z.string().nullable(),
    active: z.boolean(),
    customerCount: z.number().int(),
    /** Current and future assignments (ended ones are in the history) */
    assignees: z.array(BeatAssignee),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'BeatRow' });
export const BeatList = z.array(BeatRow).meta({ id: 'BeatList' });

export const BeatCustomer = z
  .object({
    customerId: z.uuid(),
    sequence: z.number().int(),
    code: z.string().nullable(),
    /** null when `outOfScope` (review fix, security M6 §11.8) */
    name: z.string().nullable(),
    status: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    assignedUserId: z.uuid().nullable(),
    /**
     * The customer's status counts as active (customer_status metadata.active). Inactive members stay in the beat
     * (history) but are left out of the phone's beat record and of future plans (P7-S2). null when `outOfScope`.
     */
    active: z.boolean().nullable(),
    /**
     * The member is outside the caller's customer.record.view scope: only its id + sequence are sent (keep it when
     * saving the sequence; show "a customer you cannot see").
     */
    outOfScope: z.boolean(),
  })
  .meta({ id: 'BeatCustomer' });

export const BeatHistoryEntry = z
  .object({
    id: z.uuid(),
    at: z.string(),
    version: z.number().int(),
    /** CREATED | UPDATED | CUSTOMERS_CHANGED | ASSIGNED | UNASSIGNED | DEACTIVATED | ACTIVATED | DELETED */
    action: z.string(),
    changes: z.record(z.string(), z.unknown()),
    reason: z.string().nullable(),
    systemReason: SystemReason,
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
  })
  .meta({ id: 'BeatHistoryEntry' });

export const BeatDetail = BeatRow.extend({
  /** Live members in sequence order (soft-deleted customers are left out, review L12) */
  customers: z.array(BeatCustomer),
  /** How many of `customers` are outOfScope (security M6) */
  hiddenCustomers: z.number().int(),
  /** Every assignment, ended ones included (newest first) */
  assignmentHistory: z.array(BeatAssignee),
  history: z.array(BeatHistoryEntry),
}).meta({ id: 'BeatDetail' });

export const BeatsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  search: z.string().trim().max(100).optional(),
  active: z.enum(['true', 'false']).optional(),
  territoryNodeId: z.uuid().optional(),
  /** user (or team) currently assigned */
  assigneeId: z.uuid().optional(),
  assignedUserId: z.uuid().optional(),
  customerId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20),
});

const BeatFields = {
  name: z.string().trim().min(1).max(200),
  labels: LanguageLabels.optional(),
  description: z.string().trim().max(1000).nullish(),
  territoryNodeId: z.uuid().nullish(),
  preferredDays: z.array(WeekdayIn).max(7).optional(),
  frequencyCode: MasterCode.nullish(),
  frequency: MasterCode.nullish(),
  priorityCode: MasterCode.nullish(),
  priority: MasterCode.nullish(),
  active: z.boolean().optional(),
};

export const BeatCreateRequest = z
  .object({
    code: BeatCode.nullish(),
    ...BeatFields,
    customerIds: z.array(z.uuid()).max(500).optional(),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'BeatCreateRequest' });

export const BeatUpdateRequest = z
  .object({
    ...BeatFields,
    name: BeatFields.name.optional(),
    code: BeatCode.optional(),
    version: z.number().int().min(1),
    reason: Reason,
    confirmImpact: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'BeatUpdateRequest' });

export const BeatCustomersRequest = z
  .object({
    /** The complete ordered list (sequence = position, from 1) */
    customerIds: z.array(z.uuid()).max(500),
    version: z.number().int().min(1),
    reason: Reason,
    confirmImpact: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'BeatCustomersRequest' });

export const BeatAssignRequest = z
  .object({
    kind: z.enum(['USER', 'TEAM']),
    targetId: z.uuid(),
    effectiveFrom: IsoDate,
    effectiveTo: IsoDate.nullish(),
    version: z.number().int().min(1),
    reason: Reason,
    confirmImpact: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'BeatAssignRequest' });

export const BeatUnassignRequest = z
  .object({
    /** Last day of the assignment (inclusive); default today */
    effectiveTo: IsoDate.optional(),
    version: z.number().int().min(1),
    reason: Reason,
    confirmImpact: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'BeatUnassignRequest' });

/** A change described for its impact preview — the same content as the write. */
export const BeatChange = z
  .discriminatedUnion('op', [
    z.object({ op: z.literal('UPDATE'), patch: z.object(BeatFields).partial().extend({ code: BeatCode.optional() }) }),
    z.object({ op: z.literal('SEQUENCE'), customerIds: z.array(z.uuid()).max(500) }),
    z.object({
      op: z.literal('ASSIGN'),
      kind: z.enum(['USER', 'TEAM']),
      targetId: z.uuid(),
      effectiveFrom: IsoDate,
      effectiveTo: IsoDate.nullish(),
    }),
    z.object({ op: z.literal('UNASSIGN'), assignmentId: z.uuid(), effectiveTo: IsoDate.optional() }),
    z.object({ op: z.literal('DEACTIVATE') }),
  ])
  .meta({ id: 'BeatChange' });

export const BeatImpact = z
  .object({
    /** Open visits from today of the customers / employees this change touches */
    futureVisits: z.number().int(),
    /** Published plan items (Phase 8; 0 until then) */
    planItems: z.number().int(),
    beats: z.number().int(),
    customers: z.number().int(),
    customersAdded: z.number().int(),
    customersRemoved: z.number().int(),
    assigneesAffected: z.number().int(),
    affected: z.array(z.object({ kind: z.string(), id: z.string(), label: z.string() })),
  })
  .meta({ id: 'BeatImpact' });

/** Mobile pull dataset `beats` / GET /mobile/beats: a beat as the assigned employee sees it. */
export const BeatRecord = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    territoryNodeId: z.uuid().nullable(),
    territoryName: z.string().nullable(),
    preferredDays: z.array(WeekdayCode),
    frequency: z.string().nullable(),
    frequencyCode: z.string().nullable(),
    priority: z.string().nullable(),
    priorityCode: z.string().nullable(),
    active: z.boolean(),
    customers: z.array(z.object({ customerId: z.uuid(), sequence: z.number().int() })),
    customerIds: z.array(z.uuid()),
    /** The caller's assignment (the widest one when several): via EMPLOYEE (direct) or TEAM */
    assignment: z.object({
      effectiveFrom: z.string(),
      effectiveTo: z.string().nullable(),
      via: z.enum(['EMPLOYEE', 'TEAM']),
    }),
    /**
     * Review fix M8 (§11.8): every assignment window of the caller from today on (direct and team periods merged when
     * they overlap or touch), by start. `assignment` is the one running today, else the next. Nothing bumps the beat
     * when a window ends — the phone uses these dates (never only `version`).
     */
    assignments: z.array(
      z.object({
        effectiveFrom: z.string(),
        effectiveTo: z.string().nullable(),
        via: z.enum(['EMPLOYEE', 'TEAM']),
      }),
    ),
    effectiveFrom: z.string(),
    effectiveTo: z.string().nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'BeatRecord' });
export const MobileBeatsQuery = z.object({ date: IsoDate.optional() });
export const MobileBeats = z.array(BeatRecord).meta({ id: 'MobileBeats' });
/** §11.8: GET /admin/beats/:id/history */
export const BeatHistory = z.array(BeatHistoryEntry).meta({ id: 'BeatHistory' });
