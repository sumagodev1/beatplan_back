import { z } from 'zod';
import { SystemReason } from './system-reason.js';
import { inYearRangeRule, LanguageLabels } from './common.js';

/**
 * PHASE8_CONTRACT §1–§2 / §11.1 — planning periods, monthly / weekly / daily plans, plan items, plan versions, change
 * requests. Plan statuses come from the published `plan` workflow (organization data); the ACTION keys of
 * POST /admin/plans/:id/transitions are contract identifiers (submit, withdraw, approve, reject, reopen, publish, start,
 * complete, cancel).
 */
const Reason = z.string().trim().min(1).max(500);
const MasterCode = z.string().trim().min(1).max(64);
const IsoDate = z.iso.date().refine(...inYearRangeRule);
const HhMm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const Version = z.number().int().min(1);

export const PLANNING_PERIOD_KINDS = ['MONTH', 'WEEK', 'DAY'] as const;
export const PlanningPeriodKind = z.enum(PLANNING_PERIOD_KINDS);
/** Technical item kinds: a visit to a customer, a monthly commitment (target type + value), an activity / campaign. */
export const PLAN_ITEM_TYPES = ['VISIT', 'COMMITMENT', 'ACTIVITY'] as const;
/** Where an item came from (badges on web / mobile; history keeps `originItemId`). */
export const PLAN_ITEM_SOURCES = [
  'GENERATED',
  'MANUAL',
  'CARRY_FORWARD',
  'PENDING',
  'REASSIGNED',
  'RESCHEDULED',
  'RECURRENCE',
  'TEMPLATE',
  'COPY',
  'DUE',
  'TASK',
  'ISSUE',
  /** Phase 10 (§11.9.6): next visit asked for when a visit was completed (visit follow-up, carry_forward FOLLOW_UP) */
  'FOLLOW_UP',
] as const;
/** What happened to the item (technical lifecycle; the visit itself follows the visit workflow). */
export const PLAN_ITEM_STATES = [
  'PLANNED',
  'EXECUTED',
  'MISSED',
  'PENDING',
  'CARRIED_FORWARD',
  'REASSIGNED',
  'RESCHEDULED',
  'CANCELLED',
] as const;

// ───────────────────────────── periods ─────────────────────────────

export const PlanningPeriod = z
  .object({
    id: z.uuid(),
    kind: PlanningPeriodKind,
    startDate: z.string(),
    endDate: z.string(),
    parentId: z.uuid().nullable(),
    /** OPEN | CLOSED */
    status: z.enum(['OPEN', 'CLOSED']),
    /** e.g. 2026-12, 2026-W51, 2026-12-17 */
    label: z.string(),
    closedAt: z.string().nullable(),
    closedBy: z.uuid().nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'PlanningPeriod' });
export const PlanningPeriodList = z.array(PlanningPeriod).meta({ id: 'PlanningPeriodList' });

export const PeriodsQuery = z.object({
  kind: PlanningPeriodKind.optional(),
  /** periods ending on / after */
  from: IsoDate.optional(),
  /** periods starting on / before */
  to: IsoDate.optional(),
  status: z.enum(['OPEN', 'CLOSED']).optional(),
  /** the period of this kind containing this day */
  containing: IsoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});

export const PeriodsGenerateRequest = z
  .object({
    /** Generate months / weeks / days through this day (default: today + the organization planning horizon) */
    through: IsoDate.optional(),
  })
  .strict()
  .meta({ id: 'PeriodsGenerateRequest' });
export const PeriodsGenerateResult = z
  .object({ created: z.number().int(), from: z.string(), through: z.string() })
  .meta({ id: 'PeriodsGenerateResult' });

// ───────────────────────────── plans ─────────────────────────────

export const PlanItemOrigin = z
  .object({
    /** The first item of the chain (the original planned visit) */
    itemId: z.uuid(),
    date: z.string().nullable(),
    userId: z.uuid().nullable(),
    userName: z.string().nullable(),
    planId: z.uuid(),
    /** Missed / pending reason of the latest move (master missed_reason) */
    reasonCode: z.string().nullable(),
    /** How many times the work was carried forward */
    carryForwardCount: z.number().int(),
    /** Each move, oldest first: action (exception action), from / to day and employee */
    moves: z.array(
      z.object({
        action: z.string(),
        fromDate: z.string().nullable(),
        toDate: z.string().nullable(),
        fromUserId: z.uuid().nullable(),
        toUserId: z.uuid().nullable(),
        reasonCode: z.string().nullable(),
        remark: z.string().nullable(),
        systemReason: SystemReason,
        at: z.string(),
      }),
    ),
  })
  .meta({ id: 'PlanItemOrigin' });

export const PlanItem = z
  .object({
    id: z.uuid(),
    planId: z.uuid(),
    itemType: z.enum(PLAN_ITEM_TYPES),
    userId: z.uuid().nullable(),
    userName: z.string().nullable(),
    customerId: z.uuid().nullable(),
    customerCode: z.string().nullable(),
    /** null when the customer is outside the caller's customer scope */
    customerName: z.string().nullable(),
    customerLat: z.number().nullable(),
    customerLng: z.number().nullable(),
    beatId: z.uuid().nullable(),
    beatCode: z.string().nullable(),
    date: z.string().nullable(),
    endDate: z.string().nullable(),
    sequence: z.number().int().nullable(),
    timeFrom: z.string().nullable(),
    timeTo: z.string().nullable(),
    /** master visit_purpose */
    purposeCode: z.string().nullable(),
    /** master priority */
    priorityCode: z.string().nullable(),
    expectedOutcome: z.string().nullable(),
    taskRef: z.string().nullable(),
    targetRef: z.uuid().nullable(),
    /** COMMITMENT: master target_type + value */
    metricCode: z.string().nullable(),
    value: z.number().nullable(),
    title: z.string().nullable(),
    source: z.enum(PLAN_ITEM_SOURCES),
    originItemId: z.uuid().nullable(),
    /** Phase 10 (D-13): the plannable issue a `source = ISSUE` item came from */
    originIssueId: z.uuid().nullable().optional(),
    sourceItemId: z.uuid().nullable(),
    state: z.enum(PLAN_ITEM_STATES),
    visitId: z.uuid().nullable(),
    /** State code of the linked visit (visit workflow) */
    visitStatus: z.string().nullable(),
    /** Carry-forward / reassign / reschedule history (null for an original item) */
    origin: PlanItemOrigin.nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'PlanItem' });

export const WorkPlanRow = z
  .object({
    id: z.uuid(),
    kind: PlanningPeriodKind,
    periodId: z.uuid(),
    periodStart: z.string(),
    periodEnd: z.string(),
    nodeId: z.uuid().nullable(),
    nodeName: z.string().nullable(),
    ownerUserId: z.uuid().nullable(),
    ownerName: z.string().nullable(),
    parentPlanId: z.uuid().nullable(),
    title: z.string(),
    /** State code of the `plan` workflow */
    status: z.string(),
    statusLabels: LanguageLabels,
    /** OPEN | IN_PROGRESS | DONE | CANCELLED (workflow category) */
    statusCategory: z.string(),
    workflowVersion: z.number().int(),
    /** Content can no longer be edited directly: approved / published / past the daily lock time → change request */
    locked: z.boolean(),
    lockedReason: z.string().nullable(),
    itemCount: z.number().int(),
    visitCount: z.number().int(),
    submittedAt: z.string().nullable(),
    approvedAt: z.string().nullable(),
    publishedAt: z.string().nullable(),
    /** Pending approval request (approval inbox) */
    approvalRequestId: z.uuid().nullable(),
    pendingApproval: z.boolean(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
    /**
     * Phase 10 (PHASE10_CONTRACT §11.9.1 / §11.9.7): a plan its owner made through the own-plan route
     * (`POST /mobile/plans/day`) and I am that owner
     */
    ownPlan: z.boolean().optional(),
    /**
     * Phase 10 (§11.9.7): I may approve / reject this plan NOW. With a waiting approval request: I am a pending approver
     * of its current step (routed, delegated to me, escalated, fallback), not the requester / owner, and the plan is in
     * my approval scope — decide through `/approvals/requests/:requestId/actions`. Without a request: the plan's state
     * has an `approve` transition I hold the permission for (scope included), and it is not my own plan — decide through
     * the plan transition. Always false in the sync pull (my own plans, which I never decide).
     */
    canDecide: z.boolean().optional(),
    /**
     * Phase 10 (§11.9.7): how the plan was made, the same for every caller — `OWN` = by its owner through the own-plan
     * route (`POST /mobile/plans/day`); null = any other way (web, generated, templates)
     */
    origin: z.string().nullable().optional(),
  })
  .meta({ id: 'WorkPlanRow' });
export const WorkPlanList = z.array(WorkPlanRow).meta({ id: 'WorkPlanList' });

export const PlanAction = z
  .object({
    action: z.string(),
    to: z.string(),
    labels: LanguageLabels,
    reasonRequired: z.boolean(),
  })
  .meta({ id: 'PlanAction' });

/**
 * P11-C50: a day of a submitted plan that is over the limit, or holds a customer twice, or a month beyond its approved
 * commitment, only because of work others put into it (handed over, carried forward, rescheduled or added by somebody
 * else). Never a refusal; the approver sees it. `customers`: the visits others put in (CAPACITY_EXCEEDED,
 * EXCEEDS_PARENT) or the customers planned more than once (DUPLICATE_VISIT, planned / max null). EXCEEDS_PARENT: `date`
 * = first day of the month, `planned` = visits of everyone under the commitment. P11-C75: a move of visits into a week
 * (reschedule, reassign, carry forward, hand-over, week closure) answers with it too, `customers` = the moved visits.
 */
export const PlanLoadWarning = z
  .object({
    code: z.enum(['CAPACITY_EXCEEDED', 'DUPLICATE_VISIT', 'EXCEEDS_PARENT']),
    date: IsoDate,
    planned: z.number().int().nullable(),
    max: z.number().int().nullable(),
    customers: z.array(z.object({ id: z.uuid(), name: z.string().nullable() })),
  })
  .meta({ id: 'PlanLoadWarning' });
export type PlanLoadWarning = z.infer<typeof PlanLoadWarning>;

export const PlanVersionEntry = z
  .object({
    version: z.number().int(),
    /** CREATED | EDITED | ITEMS_ADDED | ITEMS_UPDATED | ITEMS_REMOVED | SEQUENCED | GENERATED | <workflow action> |
     * CHANGE_APPLIED | EXCEPTION_ACTION */
    action: z.string(),
    status: z.string(),
    reason: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    at: z.string(),
    itemCount: z.number().int(),
    /**
     * Phase 11 (P11-C50, P11-C75): what this submission, change or move warned about; a submission's also in
     * `record.data.warnings` of its approval request
     */
    warnings: z.array(PlanLoadWarning).optional(),
  })
  .meta({ id: 'PlanVersionEntry' });

export const PlanChangeRequestRow = z
  .object({
    id: z.uuid(),
    planId: z.uuid(),
    planKind: PlanningPeriodKind,
    planTitle: z.string(),
    ownerUserId: z.uuid().nullable(),
    ownerName: z.string().nullable(),
    /** PENDING | APPROVED (applied) | REJECTED | CANCELLED */
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']),
    reason: z.string(),
    diff: z.object({
      add: z.array(z.record(z.string(), z.unknown())),
      remove: z.array(z.uuid()),
      update: z.array(z.object({ id: z.uuid(), patch: z.record(z.string(), z.unknown()) })),
    }),
    requestedBy: z.uuid(),
    requestedByName: z.string().nullable(),
    approvalRequestId: z.uuid().nullable(),
    decidedBy: z.uuid().nullable(),
    decidedAt: z.string().nullable(),
    decisionComment: z.string().nullable(),
    planVersion: z.number().int(),
    appliedVersion: z.number().int().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
  })
  .meta({ id: 'PlanChangeRequestRow' });
export const PlanChangeRequestList = z.array(PlanChangeRequestRow).meta({ id: 'PlanChangeRequestList' });

/** Effective planning rules of the plan's owner (the web never guesses capacity / duplicates, §11.9). */
export const PlanPolicyView = z
  .object({
    maxVisitsPerDay: z.number().int(),
    allowDuplicateVisits: z.boolean(),
    carryForwardEscalateAfter: z.number().int(),
    reapproveOnEdit: z.boolean(),
  })
  .meta({ id: 'PlanPolicyView' });

export const WorkPlanDetail = WorkPlanRow.extend({
  policy: PlanPolicyView,
  notes: z.string().nullable(),
  customData: z.record(z.string(), z.unknown()),
  /** Ordered by date, sequence (commitments / activities first) */
  items: z.array(PlanItem),
  /** Workflow actions from the current state the caller may run */
  actions: z.array(PlanAction),
  /** Items can be added / changed / removed directly (otherwise: change request) */
  editable: z.boolean(),
  changeRequests: z.array(PlanChangeRequestRow),
  versions: z.array(PlanVersionEntry),
}).meta({ id: 'WorkPlanDetail' });

export const PlansQuery = z.object({
  kind: PlanningPeriodKind.optional(),
  periodId: z.uuid().optional(),
  /** plans whose period overlaps [from, to] */
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  status: z.string().max(64).optional(),
  ownerUserId: z.uuid().optional(),
  nodeId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20),
});

export const PlanItemInput = z
  .object({
    itemType: z.enum(PLAN_ITEM_TYPES).default('VISIT'),
    customerId: z.uuid().nullish(),
    beatId: z.uuid().nullish(),
    /** VISIT: the day (inside the plan period); ACTIVITY: first day */
    date: IsoDate.nullish(),
    endDate: IsoDate.nullish(),
    sequence: z.number().int().min(1).max(500).nullish(),
    timeFrom: HhMm.nullish(),
    timeTo: HhMm.nullish(),
    purposeCode: MasterCode.nullish(),
    priorityCode: MasterCode.nullish(),
    expectedOutcome: z.string().trim().max(500).nullish(),
    taskRef: z.string().trim().max(100).nullish(),
    /**
     * MONTH plans (§11.10): the target id (the plan node's whole share) or an allocation directly below that share
     * (child node or person), same period and metric
     */
    targetRef: z.uuid().nullish(),
    metricCode: MasterCode.nullish(),
    value: z.number().min(0).max(1e15).nullish(),
    title: z.string().trim().max(200).nullish(),
  })
  .strict()
  .meta({ id: 'PlanItemInput' });

export const WorkPlanCreateRequest = z
  .object({
    kind: PlanningPeriodKind,
    /** The period (default: the period of `kind` containing `date`) */
    periodId: z.uuid().optional(),
    date: IsoDate.optional(),
    /** Employee plan (weekly / daily) */
    ownerUserId: z.uuid().optional(),
    /** Node plan (monthly commitments) — reporting-tree node */
    nodeId: z.uuid().optional(),
    title: z.string().trim().max(200).optional(),
    notes: z.string().trim().max(2000).optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
    items: z.array(PlanItemInput).max(1000).optional(),
    /** WEEK: fill the plan from beats, frequency, recurrences and carry-forward (module 2) */
    generate: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'WorkPlanCreateRequest' });

export const WorkPlanUpdateRequest = z
  .object({
    version: Version,
    title: z.string().trim().max(200).optional(),
    notes: z.string().trim().max(2000).nullish(),
    customData: z.record(z.string(), z.unknown()).optional(),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'WorkPlanUpdateRequest' });

export const PlanItemsAddRequest = z
  .object({
    version: Version,
    items: z.array(PlanItemInput).min(1).max(1000),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'PlanItemsAddRequest' });

export const PlanItemPatch = PlanItemInput.omit({ itemType: true }).partial().meta({ id: 'PlanItemPatch' });
export const PlanItemsUpdateRequest = z
  .object({
    version: Version,
    items: z
      .array(z.object({ id: z.uuid(), patch: PlanItemPatch }).strict())
      .min(1)
      .max(1000),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'PlanItemsUpdateRequest' });

export const PlanItemsRemoveRequest = z
  .object({ version: Version, itemIds: z.array(z.uuid()).min(1).max(1000), reason: Reason.optional() })
  .strict()
  .meta({ id: 'PlanItemsRemoveRequest' });

/**
 * POST /admin/plans/:id/edit (§11.9) — one all-or-nothing edit of a draft plan: remove → update → add → sequence, one
 * version bump + one history entry with the reason. Sequences list every visit of the day; an item added in the same
 * request is referenced as `add:<index>` (its position in `add`).
 */
export const PlanEditRequest = z
  .object({
    version: Version,
    reason: Reason,
    remove: z.array(z.uuid()).max(1000).default([]),
    update: z
      .array(z.object({ id: z.uuid(), patch: PlanItemPatch }).strict())
      .max(1000)
      .default([]),
    add: z.array(PlanItemInput).max(1000).default([]),
    sequences: z
      .array(
        z
          .object({
            date: IsoDate,
            itemIds: z
              .array(z.union([z.uuid(), z.string().regex(/^add:\d{1,4}$/)]))
              .min(1)
              .max(500),
          })
          .strict(),
      )
      .max(31)
      .default([]),
  })
  .strict()
  .refine((x) => x.remove.length + x.update.length + x.add.length + x.sequences.length > 0, {
    message: 'Nothing to change',
    path: ['remove'],
  })
  .meta({ id: 'PlanEditRequest' });

export const PlanStateEntry = z
  .object({
    code: z.string(),
    labels: z.record(z.string(), z.string()),
    category: z.string(),
    initial: z.boolean(),
    terminal: z.boolean(),
    /** workflow version the state comes from (the published one, or an older one still used by plans) */
    version: z.number().int(),
  })
  .meta({ id: 'PlanStateEntry' });
export const PlanStateList = z.array(PlanStateEntry).meta({ id: 'PlanStateList' });

export const PlanSequenceRequest = z
  .object({
    version: Version,
    date: IsoDate,
    /** Every visit item of that day in the new order (sequence = position from 1) */
    itemIds: z.array(z.uuid()).min(1).max(500),
  })
  .strict()
  .meta({ id: 'PlanSequenceRequest' });

export const PlanTransitionRequest = z
  .object({
    action: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    version: Version,
    comment: z.string().trim().max(1000).optional(),
  })
  .strict()
  .meta({ id: 'PlanTransitionRequest' });

export const PlanVersionsResult = z.array(PlanVersionEntry).meta({ id: 'PlanVersionsResult' });
export const PlanVersionSnapshot = PlanVersionEntry.extend({
  snapshot: z.record(z.string(), z.unknown()),
}).meta({ id: 'PlanVersionSnapshot' });

export const PlanChangeRequestCreate = z
  .object({
    /** The plan version the diff was made against */
    version: Version,
    reason: Reason,
    add: z.array(PlanItemInput).max(500).default([]),
    remove: z.array(z.uuid()).max(500).default([]),
    update: z
      .array(z.object({ id: z.uuid(), patch: PlanItemPatch }).strict())
      .max(500)
      .default([]),
  })
  .strict()
  .meta({ id: 'PlanChangeRequestCreate' });

export const PlanChangeRequestsQuery = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional(),
  planId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20),
});

export const PlanChangeDecisionRequest = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    version: Version,
    comment: z.string().trim().max(1000).optional(),
  })
  .strict()
  .meta({ id: 'PlanChangeDecisionRequest' });

export const PlanChangeCancelRequest = z
  .object({ version: Version, comment: z.string().trim().max(1000).optional() })
  .strict()
  .meta({ id: 'PlanChangeCancelRequest' });

/** GET /mobile/plans — my weekly and daily plans covering `date` (default today) with their items. */
export const MobilePlansQuery = z.object({ date: IsoDate.optional() });

/**
 * Phase 10 (PHASE10_CONTRACT §11.9.1): POST /mobile/plans/day — my own daily plan (owner = me, never from the client).
 * Items: VISIT (default) or ACTIVITY; `date` may be left out (= the plan date). `submit` (default true): created and
 * submitted in one transaction.
 */
export const MobileDayPlanCreateRequest = z
  .object({
    date: IsoDate,
    items: z.array(PlanItemInput).min(1).max(100),
    title: z.string().trim().max(200).optional(),
    notes: z.string().trim().max(2000).optional(),
    submit: z.boolean().default(true),
  })
  .strict()
  .meta({ id: 'MobileDayPlanCreateRequest' });
/**
 * Simulator part 2 N6: my latest plan of a period that ended without going into force (rejected, cancelled, …: a
 * state of category CANCELLED), with the reason the decider gave. Shown only while no live plan of that kind covers
 * the day.
 */
export const MobileClosedPlan = z
  .object({
    id: z.uuid(),
    kind: z.enum(['WEEK', 'DAY']),
    /** Workflow state code (plan workflow, `workflowVersion`) */
    status: z.string(),
    workflowVersion: z.number().int(),
    /** Action that closed it (reject, cancel, withdraw, …) */
    action: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    /** Reason / comment given with that action (null when none) */
    reason: z.string().nullable(),
    decidedBy: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    decidedAt: z.string(),
  })
  .meta({ id: 'MobileClosedPlan' });

/** Simulator part 2: where "Plan my day" may start (plan.own.create holders; null otherwise). */
export const MobileOwnDayStart = z
  .object({
    /** First day I may create my own daily plan for (not past, not after today's lock time, a working day, no live
     * weekly or daily plan of mine covering it), within the planning horizon; null when none */
    firstDay: z.string().nullable(),
    /** Today's lock time (HH:MM, organization time zone) */
    lockTime: z.string(),
    /** true when today is already past the lock time */
    todayLocked: z.boolean(),
    /** Last day of the planning horizon */
    horizonEnd: z.string(),
  })
  .meta({ id: 'MobileOwnDayStart' });

export const MobilePlans = z
  .object({
    date: z.string(),
    week: WorkPlanDetail.nullable(),
    day: WorkPlanDetail.nullable(),
    /** N6: my rejected / cancelled weekly plan of `date` (only when `week` is null) */
    closedWeek: MobileClosedPlan.nullable(),
    /** N6: my rejected / cancelled daily plan of `date` (only when `day` is null) */
    closedDay: MobileClosedPlan.nullable(),
    ownDay: MobileOwnDayStart.nullable(),
  })
  .meta({ id: 'MobilePlans' });

// ───────────────────────────── module 2: generation, daily publish, builder support (§11.2) ─────────────────────────────

export const GENERATION_SKIP_REASONS = [
  'CAPACITY',
  'DUPLICATE',
  'NON_WORKING',
  'NOT_DUE',
  'INACTIVE',
  'NOT_REACHABLE',
  'OUTSIDE_PERIOD',
] as const;
export const GenerationSkip = z
  .object({ customerId: z.string(), date: z.string(), reason: z.enum(GENERATION_SKIP_REASONS) })
  .meta({ id: 'GenerationSkip' });

/** POST /admin/plans/:id/generate — adds the missing generated items to a weekly plan (idempotent). */
export const PlanGenerateRequest = z.object({ version: Version }).strict().meta({ id: 'PlanGenerateRequest' });
export const PlanGenerateResult = z
  .object({ added: z.number().int(), skipped: z.array(GenerationSkip), plan: WorkPlanDetail })
  .meta({ id: 'PlanGenerateResult' });

export const NON_WORKING_REASONS = ['WEEKLY_OFF', 'HOLIDAY', 'ABSENCE', 'LEAVE', 'NOT_WORKING_DAY'] as const;
/** GET /admin/plans/:id/impact — read-only checks before submit / publish. */
export const BEAT_GAPS = ['NO_BEATS', 'NO_DAYS', 'NO_DAY_LEFT', 'NO_CUSTOMERS'] as const;
export const PlanImpact = z
  .object({
    planId: z.string(),
    ok: z.boolean(),
    policy: PlanPolicyView,
    /** carried-forward / moved work of this owner waiting for a weekly plan up to this week's end (never lost) */
    waitingCarryForwards: z.number().int(),
    /** Phase 9: leave requests of the owner still waiting for a decision in the plan's range (warning only) */
    leavePending: z
      .array(
        z.object({
          requestId: z.string(),
          fromDate: z.string(),
          toDate: z.string(),
          typeCode: z.string(),
          days: z.number(),
        }),
      )
      .optional(),
    days: z.array(
      z.object({
        date: z.string(),
        working: z.boolean(),
        reason: z.enum(NON_WORKING_REASONS).nullable(),
        planned: z.number().int(),
        capacity: z.number().int(),
        overCapacity: z.boolean(),
      }),
    ),
    capacity: z.array(z.object({ date: z.string(), planned: z.number().int(), max: z.number().int() })),
    /**
     * WEEK plans: why generation from the owner's beats adds nothing (from today on). NO_BEATS = none assigned (beatId
     * null); per beat: no preferred days, no working preferred day left this week, no active customers. At most 20;
     * without beat.record.view one entry per code, without the beat's id and name.
     */
    beatGaps: z
      .array(z.object({ code: z.enum(BEAT_GAPS), beatId: z.string().nullable(), beatName: z.string().nullable() }))
      .optional(),
    /** Number of reasons before the limit of `beatGaps` */
    beatGapsTotal: z.number().int().optional(),
    duplicates: z.array(z.object({ date: z.string(), customerId: z.string(), itemIds: z.array(z.string()) })),
    nonWorkingConflicts: z.array(
      z.object({ itemId: z.string(), date: z.string(), reason: z.enum(NON_WORKING_REASONS) }),
    ),
    inactiveCustomers: z.array(z.object({ itemId: z.string(), customerId: z.string().nullable() })),
    /**
     * MONTH plans: commitments above the plan node's share of the target of the same metric (§11.10). `blocking` =
     * policy planning.commitmentOverTarget is BLOCK (submit / approve answer 409 EXCEEDS_PARENT).
     */
    targetWarnings: z.array(
      z.object({
        metricCode: z.string(),
        targetId: z.string(),
        allocationId: z.string().nullable(),
        parentValue: z.number(),
        allocated: z.number(),
        remaining: z.number(),
        blocking: z.boolean(),
      }),
    ),
  })
  .meta({ id: 'PlanImpact' });

/** POST /admin/planning/daily/generate — DAY plans of `date` from approved / running weekly plans (bulk, idempotent). */
export const DailyGenerateRequest = z
  .object({ date: IsoDate, ownerUserIds: z.array(z.uuid()).max(1000).optional() })
  .strict()
  .meta({ id: 'DailyGenerateRequest' });
export const DailyGenerateResult = z
  .object({ plans: z.number().int(), items: z.number().int(), started: z.number().int() })
  .meta({ id: 'DailyGenerateResult' });
/** POST /admin/planning/daily/publish — publishes the DAY plans of `date` in my scope (or the given ones) → visits. */
export const DailyPublishRequest = z
  .object({
    date: IsoDate,
    planIds: z.array(z.uuid()).max(1000).optional(),
    ownerUserIds: z.array(z.uuid()).max(1000).optional(),
  })
  .strict()
  .meta({ id: 'DailyPublishRequest' });
export const DailyPublishResult = z
  .object({ plans: z.number().int(), visits: z.number().int(), planIds: z.array(z.string()) })
  .meta({ id: 'DailyPublishResult' });

/** GET /admin/plans/:id/candidates — customers the plan owner can visit, with due information. */
export const PlanCandidatesQuery = z.object({
  /** day the candidate would be planned on (default: first day of the plan period) — due / planned flags use it */
  date: IsoDate.optional(),
  q: z.string().trim().max(100).optional(),
  beatId: z.uuid().optional(),
  territoryNodeId: z.uuid().optional(),
  category: MasterCode.optional(),
  customerClass: MasterCode.optional(),
  dueOnly: z.enum(['true', 'false']).optional(),
  /** minLng,minLat,maxLng,maxLat */
  bbox: z
    .string()
    .regex(/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/)
    .optional(),
  /** map lasso: lng lat pairs "lng,lat;lng,lat;…" (3–200 points) */
  polygon: z
    .string()
    .regex(/^-?\d+(\.\d+)?,-?\d+(\.\d+)?(;-?\d+(\.\d+)?,-?\d+(\.\d+)?){2,199}$/)
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});
export const PlanCandidate = z
  .object({
    customerId: z.string(),
    code: z.string().nullable(),
    name: z.string(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    category: z.string().nullable(),
    customerClass: z.string().nullable(),
    territoryNodeId: z.string().nullable(),
    beatIds: z.array(z.string()),
    everyNDays: z.number().int().nullable(),
    lastVisitDate: z.string().nullable(),
    nextDueDate: z.string().nullable(),
    due: z.boolean(),
    plannedDates: z.array(z.string()),
  })
  .meta({ id: 'PlanCandidate' });
export const PlanCandidateList = z.array(PlanCandidate).meta({ id: 'PlanCandidateList' });

/** POST /admin/plans/:id/copy — copies the visit items of another weekly plan (other week and / or employee). */
export const PlanCopyRequest = z
  .object({ version: Version, sourcePlanId: z.uuid(), reason: Reason.optional() })
  .strict()
  .meta({ id: 'PlanCopyRequest' });
export const PlanBulkResult = z
  .object({ added: z.number().int(), skipped: z.array(GenerationSkip), plan: WorkPlanDetail })
  .meta({ id: 'PlanBulkResult' });

export const PlanTemplateItem = z
  .object({
    weekday: z.number().int().min(1).max(7),
    customerId: z.uuid(),
    sequence: z.number().int().min(1).max(500).nullish(),
    purposeCode: MasterCode.nullish(),
    priorityCode: MasterCode.nullish(),
    timeFrom: HhMm.nullish(),
    timeTo: HhMm.nullish(),
    expectedOutcome: z.string().trim().max(500).nullish(),
  })
  .strict()
  .meta({ id: 'PlanTemplateItem' });
export const PlanTemplate = z
  .object({
    id: z.string(),
    name: z.string(),
    labels: LanguageLabels,
    kind: z.string(),
    ownerUserId: z.string().nullable(),
    items: z.array(PlanTemplateItem),
    itemCount: z.number().int(),
    createdBy: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'PlanTemplate' });
export const PlanTemplateList = z.array(PlanTemplate).meta({ id: 'PlanTemplateList' });
export const PlanTemplatesQuery = z.object({
  ownerUserId: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
/** Either `items` or `fromPlanId` (the visit items of a weekly plan, by weekday). */
export const PlanTemplateCreateRequest = z
  .object({
    name: z.string().trim().min(1).max(120),
    labels: LanguageLabels.optional(),
    ownerUserId: z.uuid().nullish(),
    items: z.array(PlanTemplateItem).max(1000).optional(),
    fromPlanId: z.uuid().optional(),
  })
  .strict()
  .meta({ id: 'PlanTemplateCreateRequest' });
export const PlanTemplateUpdateRequest = z
  .object({
    version: Version,
    name: z.string().trim().min(1).max(120).optional(),
    labels: LanguageLabels.optional(),
    items: z.array(PlanTemplateItem).max(1000).optional(),
  })
  .strict()
  .meta({ id: 'PlanTemplateUpdateRequest' });
export const PlanTemplateApplyRequest = z
  .object({ version: Version, templateId: z.uuid() })
  .strict()
  .meta({ id: 'PlanTemplateApplyRequest' });

export const RECURRENCE_PATTERNS = ['WEEKLY', 'EVERY_N_WEEKS', 'MONTHLY_DAY'] as const;
export const PlanRecurrence = z
  .object({
    id: z.string(),
    ownerUserId: z.string(),
    ownerName: z.string().nullable(),
    customerId: z.string(),
    customerName: z.string().nullable(),
    pattern: z.enum(RECURRENCE_PATTERNS),
    weekday: z.number().int().nullable(),
    intervalWeeks: z.number().int().nullable(),
    dayOfMonth: z.number().int().nullable(),
    startDate: z.string(),
    endDate: z.string().nullable(),
    purposeCode: z.string().nullable(),
    priorityCode: z.string().nullable(),
    timeFrom: z.string().nullable(),
    timeTo: z.string().nullable(),
    active: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'PlanRecurrence' });
export const PlanRecurrenceList = z.array(PlanRecurrence).meta({ id: 'PlanRecurrenceList' });
export const PlanRecurrencesQuery = z.object({
  ownerUserId: z.uuid().optional(),
  customerId: z.uuid().optional(),
  active: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
const RecurrenceFields = z.object({
  pattern: z.enum(RECURRENCE_PATTERNS),
  weekday: z.number().int().min(1).max(7).nullish(),
  intervalWeeks: z.number().int().min(1).max(12).nullish(),
  dayOfMonth: z.number().int().min(1).max(31).nullish(),
  startDate: IsoDate,
  endDate: IsoDate.nullish(),
  purposeCode: MasterCode.nullish(),
  priorityCode: MasterCode.nullish(),
  timeFrom: HhMm.nullish(),
  timeTo: HhMm.nullish(),
});
export const PlanRecurrenceCreateRequest = RecurrenceFields.extend({ ownerUserId: z.uuid(), customerId: z.uuid() })
  .strict()
  .meta({ id: 'PlanRecurrenceCreateRequest' });
export const PlanRecurrenceUpdateRequest = RecurrenceFields.partial()
  .extend({ version: Version, active: z.boolean().optional() })
  .strict()
  .meta({ id: 'PlanRecurrenceUpdateRequest' });

// ───────────────────────────── module 3: targets, allocations, KPI (§11.3) ─────────────────────────────

export const TARGET_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'PUBLISHED'] as const;
const Money = z.number().min(0).max(1e15);

export const TargetTypeInfo = z
  .object({
    code: z.string(),
    labels: LanguageLabels,
    unit: z.string(),
    aggregation: z.string(),
    kpiKey: z.string().nullable(),
  })
  .meta({ id: 'TargetTypeInfo' });

/** Achievement of one subject for one target type: Target / Planned / Actual / Gap / Achievement %. */
export const TargetAchievement = z
  .object({
    typeCode: z.string(),
    type: TargetTypeInfo,
    target: z.number().nullable(),
    planned: z.number().nullable(),
    actual: z.number().nullable(),
    gap: z.number().nullable(),
    achievementPct: z.number().nullable(),
    /**
     * (Phase 11, §2.8 / §2.8b) Why actual, gap or achievement are missing: NOT_OPEN (P11-C81) = the caller sees the
     * target, but not the figures of its KPI (a key, a module, or the scope of a key on the subject is missing); SCOPE =
     * only people outside the caller's scope had a value; PARTIAL = actual and target have values, but the actual is only
     * a part of the target's people (a depth, or hidden people); RETENTION / BUILDING / NO_BASE as in the figures.
     */
    reason: z.enum(['NO_BASE', 'RETENTION', 'BUILDING', 'SCOPE', 'PARTIAL', 'NOT_OPEN']).optional(),
    /** Only GPS measures: people the caller can't see are left out of the actual */
    hiddenPeople: z.literal(true).optional(),
    /** A closed week whose frozen node actual the caller may not read: the live actual within the caller's scope */
    closedValueAvailable: z.literal(false).optional(),
    /**
     * (Phase 11, P11-B98) Why `planned` is empty: NO_BASE = the type has no planned KPI of its own and the period covers
     * part of a month with a monthly commitment; a monthly commitment is never split into weeks
     */
    plannedReason: z.enum(['NO_BASE']).optional(),
  })
  .meta({ id: 'TargetAchievement' });

export const TargetAllocation = z
  .object({
    id: z.string(),
    parentAllocationId: z.string().nullable(),
    nodeId: z.string().nullable(),
    nodeName: z.string().nullable(),
    levelKey: z.string().nullable(),
    userId: z.string().nullable(),
    userName: z.string().nullable(),
    value: z.number(),
    /** value − sum of this allocation's own children (SUM types); null for AVG types */
    remaining: z.number().nullable(),
    childCount: z.number().int(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'TargetAllocation' });

export const TargetRow = z
  .object({
    id: z.string(),
    periodId: z.string(),
    periodKind: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    periodLabel: z.string(),
    nodeId: z.string(),
    nodeName: z.string().nullable(),
    typeCode: z.string(),
    type: TargetTypeInfo,
    value: z.number(),
    allocated: z.number(),
    remaining: z.number().nullable(),
    /** a state of the `target` workflow (data; the seeded default has DRAFT, PENDING_APPROVAL, PUBLISHED) */
    status: z.string(),
    statusLabels: z.record(z.string(), z.string()),
    /** OPEN | IN_PROGRESS (= in force) | DONE | CANCELLED */
    statusCategory: z.string(),
    actions: z.array(z.object({ action: z.string(), to: z.string(), labels: z.record(z.string(), z.string()) })),
    /** TARGET = the whole target; SHARE = the caller's share (value / allocated / remaining are the share's) */
    viewerScope: z.enum(['TARGET', 'SHARE']),
    notes: z.string().nullable(),
    approvalRequestId: z.string().nullable(),
    publishedAt: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'TargetRow' });
export const TargetList = z.array(TargetRow).meta({ id: 'TargetList' });
export const TargetDetail = TargetRow.extend({
  allocations: z.array(TargetAllocation),
  /** caller below the target's node: their share (value / allocated / remaining of the row are the share's) */
  myShare: z
    .object({
      allocationId: z.string().nullable(),
      nodeId: z.string(),
      nodeName: z.string().nullable(),
      value: z.number(),
      allocated: z.number(),
      remaining: z.number(),
    })
    .nullable(),
  /** child nodes and people of the anchor node (in my scope) the share can be split to — the allocation editor */
  allocatable: z.array(
    z.object({
      kind: z.enum(['NODE', 'USER']),
      nodeId: z.string().nullable(),
      userId: z.string().nullable(),
      name: z.string(),
      levelKey: z.string().nullable(),
      allocationId: z.string().nullable(),
      value: z.number().nullable(),
    }),
  ),
  achievement: TargetAchievement,
}).meta({ id: 'TargetDetail' });

export const TargetsQuery = z.object({
  periodId: z.uuid().optional(),
  periodKind: z.enum(['MONTH', 'WEEK']).optional(),
  /** targets whose period contains this day */
  date: IsoDate.optional(),
  nodeId: z.uuid().optional(),
  typeCode: MasterCode.optional(),
  status: z.string().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export const TargetCreateRequest = z
  .object({
    periodKind: z.enum(['MONTH', 'WEEK']),
    /** a day of the period (default today) */
    date: IsoDate.optional(),
    periodId: z.uuid().optional(),
    /** reporting-tree node (default: the root of the reporting tree) */
    nodeId: z.uuid().optional(),
    typeCode: MasterCode,
    value: Money,
    notes: z.string().trim().max(1000).nullish(),
  })
  .strict()
  .meta({ id: 'TargetCreateRequest' });
export const TargetUpdateRequest = z
  .object({ version: Version, value: Money.optional(), notes: z.string().trim().max(1000).nullish(), reason: Reason })
  .strict()
  .meta({ id: 'TargetUpdateRequest' });
/** Replaces the children of one parent (the target itself or one allocation) in one step. */
export const TargetAllocateRequest = z
  .object({
    version: Version,
    parentAllocationId: z.uuid().nullish(),
    allocations: z
      .array(
        z
          .object({ nodeId: z.uuid().optional(), userId: z.uuid().optional(), value: Money })
          .strict()
          .refine((a) => !!a.nodeId !== !!a.userId, { message: 'nodeId or userId' }),
      )
      .max(500),
    reason: Reason.optional(),
  })
  .strict()
  .meta({ id: 'TargetAllocateRequest' });
export const TargetTransitionRequest = z
  .object({ action: z.string().min(1).max(64), version: Version, comment: Reason.optional() })
  .strict()
  .meta({ id: 'TargetTransitionRequest' });
export const TargetHistoryEntry = z
  .object({
    id: z.string(),
    action: z.string(),
    allocationId: z.string().nullable(),
    before: z.unknown().nullable(),
    after: z.unknown().nullable(),
    reason: z.string().nullable(),
    actorUserId: z.string().nullable(),
    actorName: z.string().nullable(),
    at: z.string(),
  })
  .meta({ id: 'TargetHistoryEntry' });
export const TargetHistoryList = z.array(TargetHistoryEntry).meta({ id: 'TargetHistoryList' });

/** GET /admin/targets/achievement — a node subtree or a person for a period. */
export const AchievementQuery = z
  .object({
    periodId: z.uuid().optional(),
    periodKind: z.enum(['MONTH', 'WEEK']).default('MONTH'),
    date: IsoDate.optional(),
    nodeId: z.uuid().optional(),
    userId: z.uuid().optional(),
  })
  .refine((q) => !(q.nodeId && q.userId), { message: 'nodeId or userId' });
export const AchievementResult = z
  .object({
    /** true = values of a closed week read from its frozen snapshots (never recomputed) */
    frozen: z.boolean(),
    /** null when the period does not exist yet (a read never creates it) */
    periodId: z.string().nullable(),
    periodKind: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    periodLabel: z.string(),
    subjectKind: z.enum(['NODE', 'USER']),
    subjectId: z.string(),
    subjectName: z.string().nullable(),
    items: z.array(TargetAchievement),
    kpis: z.array(
      z.object({ code: z.string(), labels: LanguageLabels, unit: z.string(), value: z.number().nullable() }),
    ),
    asOf: z.string(),
  })
  .meta({ id: 'AchievementResult' });

/** GET /mobile/targets/me — my published targets of the current period of the kind. */
export const MobileTargetsQuery = z.object({
  periodKind: z.enum(['MONTH', 'WEEK']).default('MONTH'),
  date: IsoDate.optional(),
});
export const MobileTargets = z
  .object({
    periodKind: z.string(),
    periodId: z.string().nullable(),
    periodStart: z.string(),
    periodEnd: z.string(),
    periodLabel: z.string(),
    items: z.array(TargetAchievement),
    asOf: z.string(),
  })
  .meta({ id: 'MobileTargets' });

// KpiDefinitionRow / KpiDefinitionList: contracts/insights.ts (Phase 11)

// ───────────────────────────── module 4: exceptions, actions, carry-forward (§11.4) ─────────────────────────────

/** PLANNED_MOVE (P8-B4): a manager moved still-planned work (reassign / reschedule) — same history and approvals */
export const EXCEPTION_KINDS = ['MISSED', 'PENDING', 'ABSENCE', 'PRESENT_NO_VISIT', 'PLANNED_MOVE'] as const;
export const EXCEPTION_STATUSES = ['OPEN', 'ACTIONED', 'CLOSED'] as const;
export const EXCEPTION_ACTIONS = ['RESCHEDULE', 'REASSIGN', 'CARRY_FORWARD', 'CANCEL', 'ESCALATE', 'CLOSE'] as const;

export const ExceptionActionEntry = z
  .object({
    id: z.string(),
    action: z.string(),
    params: z.record(z.string(), z.unknown()),
    newPlanItemId: z.string().nullable(),
    newVisitId: z.string().nullable(),
    newUserId: z.string().nullable(),
    newDate: z.string().nullable(),
    reason: z.string().nullable(),
    remark: z.string().nullable(),
    actorUserId: z.string().nullable(),
    actorName: z.string().nullable(),
    at: z.string(),
  })
  .meta({ id: 'ExceptionActionEntry' });

/** Moves the exception engine runs after an approval (MoveAction): system operations, not organization data */
export const PENDING_MOVE_ACTIONS = ['RESCHEDULE', 'REASSIGN', 'CARRY_FORWARD'] as const;
/** The change a pending approval request asks for (exception rows, waiting carry-forward rows) */
export const PendingAction = z
  .object({
    action: z.enum(PENDING_MOVE_ACTIONS),
    userId: z.uuid(),
    date: IsoDate.nullable(),
    reason: z.string().nullable(),
    remark: z.string().nullable(),
  })
  .meta({ id: 'PendingAction' });

export const CarryForwardRecordRow = z
  .object({
    id: z.string(),
    /** null for a FOLLOW_UP asked on a visit without a plan item (Phase 9 §6.2) */
    originItemId: z.string().nullable(),
    fromItemId: z.string().nullable(),
    fromVisitId: z.string().nullable().optional(),
    toItemId: z.string().nullable(),
    exceptionId: z.string().nullable(),
    decision: z.string(),
    customerId: z.string().nullable(),
    customerName: z.string().nullable(),
    originalUserId: z.string(),
    originalUserName: z.string().nullable(),
    originalDate: z.string(),
    originalWeek: z.string().nullable(),
    newUserId: z.string(),
    newUserName: z.string().nullable(),
    newDate: z.string(),
    newWeek: z.string().nullable(),
    reasonCode: z.string().nullable(),
    remark: z.string().nullable(),
    systemReason: SystemReason,
    chainCount: z.number().int(),
    actorUserId: z.string().nullable(),
    /** approval request waiting on this record (reassign routed to the inbox); null = nothing pending (Phase 9 §11.11) */
    pendingRequestId: z.uuid().nullable(),
    /** the change the pending request asks for; null when nothing is pending */
    pendingAction: PendingAction.nullable(),
    /** review fix (§11.12): send it back on POST /carry-forwards/:id/reassign (CONFLICT on mismatch) */
    version: z.number().int(),
    at: z.string(),
  })
  .meta({ id: 'CarryForwardRecordRow' });
export const CarryForwardRecordList = z.array(CarryForwardRecordRow).meta({ id: 'CarryForwardRecordList' });

export const ExceptionActionOption = z
  .object({
    action: z.string(),
    labels: z.record(z.string(), z.string()),
    reasonRequired: z.boolean(),
    dateRequired: z.boolean(),
    userRequired: z.boolean(),
  })
  .meta({ id: 'ExceptionActionOption' });
export const ExceptionRow = z
  .object({
    /** actions offered now (master exception_action; empty when not OPEN or an approval is pending) */
    availableActions: z.array(ExceptionActionOption),
    id: z.string(),
    kind: z.enum(EXCEPTION_KINDS),
    status: z.enum(EXCEPTION_STATUSES),
    userId: z.string(),
    userName: z.string().nullable(),
    customerId: z.string().nullable(),
    customerName: z.string().nullable(),
    visitId: z.string().nullable(),
    planItemId: z.string().nullable(),
    date: z.string(),
    reasonCode: z.string().nullable(),
    remark: z.string().nullable(),
    ownerUserId: z.string().nullable(),
    ownerName: z.string().nullable(),
    escalationLevel: z.number().int(),
    source: z.string(),
    replanningEventId: z.string().nullable(),
    carryForwardCount: z.number().int(),
    pendingAction: PendingAction.nullable(),
    approvalRequestId: z.string().nullable(),
    lastAction: z.string().nullable(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'ExceptionRow' });
export const ExceptionList = z.array(ExceptionRow).meta({ id: 'ExceptionList' });
export const ExceptionDetail = ExceptionRow.extend({
  actions: z.array(ExceptionActionEntry),
  chain: z.array(CarryForwardRecordRow),
  policy: z.object({ carryForwardEscalateAfter: z.number().int() }),
  /** Answer of an action that moved the work: months the receiving week takes beyond their approved commitment */
  warnings: z.array(PlanLoadWarning).optional(),
}).meta({ id: 'ExceptionDetail' });
export const ExceptionCountsQuery = z.object({ status: z.enum(EXCEPTION_STATUSES).optional() });
export const ExceptionCounts = z
  .object({
    /** status counted (OPEN unless ?status= is given) */
    status: z.string().nullable(),
    /** one entry per exception kind (MISSED, PENDING, ABSENCE, PRESENT_NO_VISIT), 0 when none */
    byKind: z.record(z.string(), z.number().int()),
    /** of those, escalated at least once (escalation_level > 0) */
    escalated: z.number().int(),
    /** of those, owned by me */
    mine: z.number().int(),
    total: z.number().int(),
  })
  .meta({ id: 'ExceptionCounts' });

export const ExceptionsQuery = z.object({
  kind: z.enum(EXCEPTION_KINDS).optional(),
  status: z.enum(EXCEPTION_STATUSES).optional(),
  userId: z.uuid().optional(),
  ownerUserId: z.uuid().optional(),
  /** exceptions owned by me */
  mine: z.enum(['true', 'false']).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  replanningEventId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const ExceptionActionFields = {
  action: z.enum(EXCEPTION_ACTIONS),
  /** RESCHEDULE / CARRY_FORWARD / REASSIGN: the new day (REASSIGN default: the same day) */
  date: IsoDate.optional(),
  /** REASSIGN / CARRY_FORWARD: the new employee (in scope; CARRY_FORWARD default: the same employee) */
  userId: z.uuid().optional(),
  /** CANCEL: reason code (master missed_reason) or text; ESCALATE / CLOSE: free text */
  reason: z.string().trim().min(1).max(500).optional(),
  remark: z.string().trim().max(1000).optional(),
};
export const ExceptionActionRequest = z
  .object({ version: Version, ...ExceptionActionFields })
  .strict()
  .meta({ id: 'ExceptionActionRequest' });
export const ExceptionBulkActionRequest = z
  .object({
    items: z
      .array(z.object({ id: z.uuid(), version: Version }).strict())
      .min(1)
      .max(500),
    ...ExceptionActionFields,
  })
  .strict()
  .meta({ id: 'ExceptionBulkActionRequest' });
/**
 * POST /admin/plans/:id/items/move (P8-B4): reassign / reschedule still-PLANNED visits of a plan — the listed items, or
 * every remaining one (today onwards) when `itemIds` is absent (whole plan → another employee). Each move is recorded
 * as a PLANNED_MOVE exception with its carry-forward record and origin link; REASSIGN (any week) and moves into a later
 * week go through the approval engine (entity `carry_forward`, action `reassign` / `carry_forward`) when an
 * organization rule matches.
 */
export const PlanItemsMoveRequest = z
  .object({
    version: Version,
    action: z.enum(['REASSIGN', 'RESCHEDULE']),
    itemIds: z.array(z.uuid()).min(1).max(500).optional(),
    /** RESCHEDULE: required; REASSIGN: default the item's own day (today when it has passed) */
    date: IsoDate.optional(),
    /** REASSIGN: required */
    userId: z.uuid().optional(),
    reason: z.string().trim().min(1).max(500),
    remark: z.string().trim().max(1000).optional(),
  })
  .strict()
  .meta({ id: 'PlanItemsMoveRequest' });
export const PlanItemsMoveResult = z
  .object({
    /** one PLANNED_MOVE exception per moved item (ACTIONED, or OPEN with approvalRequestId while approval waits) */
    moved: z.array(ExceptionRow),
    plan: WorkPlanDetail,
    /** months the receiving weeks take beyond their approved commitment, after the last move (never a refusal) */
    warnings: z.array(PlanLoadWarning).optional(),
  })
  .meta({ id: 'PlanItemsMoveResult' });

export const ExceptionBulkActionResult = z
  .array(
    z.object({
      id: z.string(),
      ok: z.boolean(),
      exception: ExceptionRow.nullable(),
      error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }).nullable(),
      /** a move done: months the receiving week takes beyond their approved commitment (never a refusal) */
      warnings: z.array(PlanLoadWarning).optional(),
    }),
  )
  .meta({ id: 'ExceptionBulkActionResult' });
/** Phase 9 (§9): reassign a carry-forward that still waits for a plan */
export const CarryForwardReassignRequest = z
  .object({
    /** the row's `version` (review fix §11.12): a different current version → 409 CONFLICT { reason: VERSION_CONFLICT } */
    version: z.number().int().min(0).optional(),
    userId: z.uuid(),
    date: IsoDate.optional(),
    reason: z.string().trim().min(1).max(500),
    remark: z.string().trim().max(1000).nullish(),
  })
  .strict()
  .meta({ id: 'CarryForwardReassignRequest' });

export const CarryForwardsQuery = z.object({
  userId: z.uuid().optional(),
  customerId: z.uuid().optional(),
  originItemId: z.uuid().optional(),
  /** true: moved work still waiting for the receiver's weekly plan (`toItemId` null); false: placed */
  waiting: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// ───────────────────────────── module 5: absence replanning, issues (§11.5) ─────────────────────────────

export const REPLANNING_STATUSES = ['OPEN', 'DONE', 'CANCELLED'] as const;
export const ReplanningEventRow = z
  .object({
    id: z.string(),
    userId: z.string(),
    userName: z.string().nullable(),
    fromDate: z.string(),
    toDate: z.string(),
    /** MANUAL (manager); Phase 9: LEAVE, NO_CHECK_IN */
    trigger: z.string(),
    /** Phase 9: the approved leave request that raised it (trigger LEAVE) */
    leaveRequestId: z.string().nullable().optional(),
    reason: z.string().nullable(),
    remark: z.string().nullable(),
    status: z.enum(REPLANNING_STATUSES),
    ownerUserId: z.string().nullable(),
    ownerName: z.string().nullable(),
    /** planned visits that got an ABSENCE exception */
    affectedCount: z.number().int(),
    /** of those, still OPEN */
    openCount: z.number().int(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
    closedAt: z.string().nullable(),
  })
  .meta({ id: 'ReplanningEventRow' });
export const ReplanningEventList = z.array(ReplanningEventRow).meta({ id: 'ReplanningEventList' });
export const ReplanningDetailQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});
export const ReplanningEventDetail = ReplanningEventRow.extend({
  /** one page of the affected work (page / pageSize query) */
  affected: z.array(ExceptionRow),
  affectedTotal: z.number().int(),
  affectedHasMore: z.boolean(),
  /** teammates (same reporting manager) per day from the first affected day to 7 days after the range */
  availability: z.array(
    z.object({
      userId: z.string(),
      userName: z.string(),
      days: z.array(
        z.object({
          date: z.string(),
          planned: z.number().int(),
          capacity: z.number().int(),
          free: z.number().int(),
          /** false when the teammate is absent that day */
          available: z.boolean(),
        }),
      ),
    }),
  ),
  /** up to 3 per open exception: same beat that day, then nearest (km to their planned customers), then capacity */
  suggestions: z.array(
    z.object({
      exceptionId: z.string(),
      /** Phase 10 (simulator report M5): the outlet of the exception, so a suggestion names it */
      customerId: z.string().nullable().optional(),
      customerName: z.string().nullable().optional(),
      userId: z.string(),
      userName: z.string(),
      date: z.string(),
      basis: z.enum(['SAME_BEAT', 'NEAREST', 'CAPACITY']),
      distanceKm: z.number().nullable(),
      free: z.number().int(),
    }),
  ),
}).meta({ id: 'ReplanningEventDetail' });
export const ReplanningEventsQuery = z.object({
  status: z.enum(REPLANNING_STATUSES).optional(),
  userId: z.uuid().optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export const ReplanningCreateRequest = z
  .object({
    userId: z.uuid(),
    fromDate: IsoDate,
    toDate: IsoDate,
    reason: z.string().trim().min(1).max(200).optional(),
    remark: z.string().trim().max(1000).optional(),
  })
  .strict()
  .meta({ id: 'ReplanningCreateRequest' });
export const ReplanningTransitionRequest = z
  .object({ action: z.enum(['close', 'cancel']), version: Version, comment: z.string().trim().max(1000).optional() })
  .strict()
  .meta({ id: 'ReplanningTransitionRequest' });

const Person = z.object({ id: z.string(), name: z.string() });
/** Field names match the phone's wire shape (beatplan_mobileapp src/core/issues.ts). */
export const IssueSummary = z
  .object({
    id: z.string(),
    /** master issue_type */
    typeCode: z.string().nullable(),
    title: z.string(),
    description: z.string().nullable(),
    status: z.string(),
    statusLabels: z.record(z.string(), z.string()).nullable(),
    statusCategory: z.string().nullable(),
    raisedBy: Person.nullable(),
    owner: Person.nullable(),
    customerId: z.string().nullable(),
    visitId: z.string().nullable(),
    exceptionId: z.string().nullable(),
    escalationLevel: z.number().int(),
    slaDueAt: z.string().nullable(),
    overdue: z.boolean(),
    resolvedAt: z.string().nullable(),
    commentCount: z.number().int(),
    version: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'IssueSummary' });
export const IssueList = z.array(IssueSummary).meta({ id: 'IssueList' });
export const IssueDetail = IssueSummary.extend({
  /** I may reply (SEC8-M4) */
  canComment: z.boolean(),
  /** workflow actions I may run now */
  actions: z.array(
    z.object({
      action: z.string(),
      to: z.string(),
      labels: z.record(z.string(), z.string()).nullable(),
      reasonRequired: z.boolean(),
    }),
  ),
  /** the thread, oldest first: COMMENT | TRANSITION | ESCALATION | REMINDER */
  comments: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      author: Person.nullable(),
      body: z.string(),
      metadata: z.record(z.string(), z.unknown()),
      createdAt: z.string(),
      /** P11-K40: a COMMENT sent with an `operationId` that is a UUID — that id; null on other rows */
      clientId: z.uuid().nullable(),
    }),
  ),
}).meta({ id: 'IssueDetail' });
export const IssuesQuery = z.object({
  status: z.string().max(60).optional(),
  typeCode: z.string().max(60).optional(),
  ownerUserId: z.uuid().optional(),
  raisedByUserId: z.uuid().optional(),
  mine: z.enum(['raised', 'owned']).optional(),
  open: z.enum(['true', 'false']).optional(),
  overdue: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
/** GET /mobile/issues (§11.9): my inbox — all = raised by me or routed to me (raisedBy null = System escalation). */
export const MobileIssuesQuery = z.object({
  box: z.enum(['all', 'raised', 'assigned']).default('all'),
  status: z.string().max(60).optional(),
  open: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export const IssueCreateRequest = z
  .object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(4000).nullish(),
    typeCode: z.string().trim().max(60).optional(),
    /** default: my reporting manager; up my reporting line, or (issue.record.respond) someone in my scope */
    toUserId: z.uuid().optional(),
    customerId: z.uuid().nullish(),
    visitId: z.uuid().nullish(),
    /** P11-K43: the client's id of this issue; sent again after any time it is not raised twice */
    operationId: z.string().max(100).optional(),
  })
  .strict()
  .meta({ id: 'IssueCreateRequest' });
export const IssueCommentRequest = z
  .object({
    body: z.string().trim().min(1).max(4000),
    /** P11-K40: the client's id of this comment; sent again after any time it is not posted twice */
    operationId: z.string().max(100).optional(),
  })
  .strict()
  .meta({ id: 'IssueCommentRequest' });
export const IssueTransitionRequest = z
  .object({ action: z.string().min(1).max(60), version: Version, comment: z.string().trim().max(4000).optional() })
  .strict()
  .meta({ id: 'IssueTransitionRequest' });
export const IssueEscalateRequest = z
  .object({ version: Version, comment: z.string().trim().max(4000).optional() })
  .strict()
  .meta({ id: 'IssueEscalateRequest' });

// ───────────────────────────── module 6: week closure + summary (§11.6) ─────────────────────────────

export const WeekCloseRequest = z
  .object({
    /** the WEEK period; or `date` (any day of the week); default: last week */
    periodId: z.uuid().optional(),
    date: IsoDate.optional(),
  })
  .strict()
  .meta({ id: 'WeekCloseRequest' });
export const WeekClosureRow = z
  .object({
    id: z.string(),
    periodId: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    periodLabel: z.string(),
    /** RUNNING exists only inside the closing transaction (never seen by readers); listed rows are DONE (L1) */
    status: z.enum(['RUNNING', 'DONE']),
    /** null = closed by the planning.maintenance job */
    closedBy: z.string().nullable(),
    closedByName: z.string().nullable(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
    durationMs: z.number().int().nullable(),
    employees: z.number().int(),
    pendingFlagged: z.number().int(),
    carriedForward: z.number().int(),
    plansCompleted: z.number().int(),
    totals: z.record(z.string(), z.number()),
    /** duration of each closure step in ms (pending, freeze, carryForward, completePlans) */
    timings: z.record(z.string(), z.number()),
    /** list only: true = employees / totals are those of the caller's scope, not the organization's (SEC8-L1) */
    scoped: z.boolean().optional(),
  })
  .meta({ id: 'WeekClosureRow' });
export const WeekClosureList = z.array(WeekClosureRow).meta({ id: 'WeekClosureList' });
export const WeekClosuresQuery = z.object({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
const WeekFigures = z.object({
  employees: z.number().int(),
  planned: z.number().int(),
  /** Phase 11 §2.9: planned visits of the days up to today (all of them for a past or closed week), the base of adherence */
  plannedToDate: z.number().int(),
  completed: z.number().int(),
  missed: z.number().int(),
  pending: z.number().int(),
  carriedForward: z.number().int(),
  rescheduled: z.number().int(),
  reassigned: z.number().int(),
  unplanned: z.number().int(),
  sales: z.number(),
  collection: z.number(),
  coveragePct: z.number().nullable(),
  productivePct: z.number().nullable(),
  adherencePct: z.number().nullable(),
  /** week visit target (published WEEK targets of a completed_visits type, people's shares) */
  target: z.number().nullable(),
  achievementPct: z.number().nullable(),
  gap: z.number().nullable(),
});
export const WeekSummary = z
  .object({
    periodId: z.string(),
    periodStart: z.string(),
    periodEnd: z.string(),
    periodLabel: z.string(),
    /** true: frozen at closure; false: live preview of an open week */
    frozen: z.boolean(),
    closure: WeekClosureRow.nullable(),
    totals: WeekFigures,
    /** child nodes of `nodeId` (default: the reporting root) */
    nodes: z.array(WeekFigures.extend({ nodeId: z.string(), nodeName: z.string() })),
    employees: z.array(
      WeekFigures.extend({
        userId: z.string(),
        userName: z.string(),
        nodeId: z.string().nullable(),
        nodeName: z.string().nullable(),
      }),
    ),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
  })
  .meta({ id: 'WeekSummary' });
export const WeekSummaryQuery = z.object({
  periodId: z.uuid().optional(),
  /** any day of the week (default today) */
  date: IsoDate.optional(),
  nodeId: z.uuid().optional(),
  userId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});
