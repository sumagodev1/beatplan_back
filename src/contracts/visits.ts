import { z } from 'zod';
import { IsoDate } from './common.js';
import { FileMeta } from './files.js';
import { ExceptionRow, PlanItemOrigin } from './planning.js';

/** PHASE9_CONTRACT §6.4 — web reads of visit execution (writes stay on the phone sync push). Shapes in §11.6. */

const Labels = z.record(z.string(), z.string());
const bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const VisitsQuery = z
  .object({
    date: IsoDate.optional(),
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    userId: z.uuid().optional(),
    nodeId: z.uuid().optional(),
    teamId: z.uuid().optional(),
    customerId: z.uuid().optional(),
    status: z.string().max(64).optional(),
    /** workflow state category: OPEN | IN_PROGRESS | DONE | CANCELLED */
    category: z.string().max(32).optional(),
    source: z.enum(['PLANNED', 'UNPLANNED']).optional(),
    flag: z.string().max(64).optional(),
    productive: bool,
    /** my own visits only (EW-03) */
    mine: bool,
    q: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .meta({ id: 'VisitsQuery' });

export const VisitRow = z
  .object({
    id: z.uuid(),
    date: IsoDate,
    sequence: z.number().int().nullable(),
    userId: z.uuid(),
    userName: z.string().nullable(),
    customerId: z.uuid(),
    customerCode: z.string().nullable(),
    customerName: z.string().nullable(),
    purposeCode: z.string().nullable(),
    status: z.string(),
    statusLabels: Labels,
    statusCategory: z.string().nullable(),
    source: z.enum(['PLANNED', 'UNPLANNED']),
    /** Planned work that was moved and counts on its new day: in this list, not in `planned` of the summary */
    moved: z.boolean(),
    checkInAt: z.string().nullable(),
    checkOutAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    durationMin: z.number().int().nullable(),
    outcomeCodes: z.array(z.string()),
    productive: z.boolean(),
    radiusResult: z.string().nullable(),
    /** Phase 10 (§11.8): PERMISSION_DENIED | UNAVAILABLE | SKIPPED when the check-in had no position (flag NO_FIX) */
    noFixReason: z.string().nullable().optional(),
    checkInDistanceM: z.number().nullable(),
    /**
     * §4.2d: the distance is rounded up to 100 m and limited, because the caller may not see this person's positions;
     * sent only when true
     */
    checkInDistanceRounded: z.literal(true).optional(),
    /** §4.2d: the real distance is more than `checkInDistanceM` (the organization's limit); sent only when true */
    checkInDistanceOver: z.literal(true).optional(),
    flags: z.array(z.string()),
    participantCount: z.number().int(),
    planItemId: z.uuid().nullable(),
    carryForwardCount: z.number().int(),
    exceptionId: z.uuid().nullable(),
    version: z.number().int(),
  })
  .meta({ id: 'VisitRow' });
export type VisitRow = z.infer<typeof VisitRow>;

/** Web ask (§11.12): states of the published visit workflow (filters / legends), workflow order. */
export const VisitStateView = z
  .object({
    code: z.string(),
    category: z.string(),
    labels: z.record(z.string(), z.string()),
    color: z.string().nullable(),
    initial: z.boolean(),
    terminal: z.boolean(),
  })
  .meta({ id: 'VisitStateView' });

export const VisitSummaryQuery = z
  .object({ date: IsoDate.optional(), nodeId: z.uuid().optional(), teamId: z.uuid().optional() })
  .meta({ id: 'VisitSummaryQuery' });

export const VisitSummary = z
  .object({
    date: IsoDate,
    planned: z.number().int(),
    completed: z.number().int(),
    /** completed = plannedDone + unplannedDone (§11.11: planned = a live plan item points at the visit, as the KPI) */
    plannedDone: z.number().int(),
    unplannedDone: z.number().int(),
    inProgress: z.number().int(),
    missed: z.number().int(),
    pending: z.number().int(),
    unplanned: z.number().int(),
    /** Unplanned visits that were rejected; of the other counts only `byStatus` has them */
    rejected: z.number().int(),
    productive: z.number().int(),
    outOfRadius: z.number().int(),
    evidenceMissing: z.number().int(),
    byStatus: z.array(
      z.object({ status: z.string(), labels: Labels, category: z.string().nullable(), count: z.number().int() }),
    ),
    byUser: z.array(
      z.object({
        userId: z.uuid(),
        userName: z.string().nullable(),
        planned: z.number().int(),
        completed: z.number().int(),
        plannedDone: z.number().int(),
        unplannedDone: z.number().int(),
        missed: z.number().int(),
        productive: z.number().int(),
      }),
    ),
  })
  .meta({ id: 'VisitSummary' });

export const VisitEventRow = z
  .object({
    id: z.uuid(),
    kind: z.string(),
    at: z.string(),
    clientAt: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    accuracyM: z.number().nullable(),
    fromState: z.string().nullable(),
    toState: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    actorName: z.string().nullable(),
    source: z.string(),
    data: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'VisitEventRow' });

export const VisitOutcomeRow = z
  .object({ code: z.string(), labels: Labels, value: z.number().nullable(), note: z.string().nullable() })
  .meta({ id: 'VisitOutcomeRow' });

export const VisitParticipantRow = z
  .object({
    userId: z.uuid(),
    name: z.string().nullable(),
    role: z.enum(['PRIMARY', 'JOINT']),
    joinedAt: z.string(),
    leftAt: z.string().nullable(),
  })
  .meta({ id: 'VisitParticipantRow' });

export const VisitDetail = VisitRow.extend({
  /** §4.2d: at least one stored position of this visit was left out (no pin; "the place is not shown to you") */
  positionsHidden: z.literal(true).optional(),
  notes: z.string().nullable(),
  missedReason: z.string().nullable(),
  checkInLat: z.number().nullable(),
  checkInLng: z.number().nullable(),
  checkInAccuracyM: z.number().nullable(),
  checkOutLat: z.number().nullable(),
  checkOutLng: z.number().nullable(),
  clientCheckInAt: z.string().nullable(),
  clientCheckOutAt: z.string().nullable(),
  customer: z.object({
    id: z.uuid(),
    code: z.string().nullable(),
    name: z.string(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    address: z.string().nullable(),
  }),
  events: z.array(VisitEventRow),
  outcomes: z.array(VisitOutcomeRow),
  form: z
    .object({
      formKey: z.string(),
      formVersion: z.number().int(),
      submissionId: z.uuid(),
      values: z.record(z.string(), z.unknown()),
      schema: z.unknown(),
    })
    .nullable(),
  evidence: z.array(FileMeta),
  participants: z.array(VisitParticipantRow),
  followUps: z.array(
    z.object({
      kind: z.enum(['VISIT', 'TASK']),
      id: z.uuid().nullable(),
      date: IsoDate,
      status: z.string().nullable(),
    }),
  ),
  planItem: z
    .object({
      id: z.uuid(),
      planId: z.uuid(),
      source: z.string(),
      state: z.string(),
      origin: PlanItemOrigin.nullable(),
    })
    .nullable(),
  exception: ExceptionRow.nullable(),
  unplannedApproval: z.object({ status: z.string(), requestId: z.uuid() }).nullable(),
  customData: z.record(z.string(), z.unknown()),
}).meta({ id: 'VisitDetail' });

// ───────────────────────────── Phase 11, P11-C49: work refused after a hand-over ─────────────────────────────

const PagePart = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};
export const VisitHandoverConflictsQuery = z
  .object({
    visitId: z.uuid().optional(),
    /** one of the two people */
    userId: z.uuid().optional(),
    /** the day it was planned for whoever sent the work */
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    ...PagePart,
  })
  .meta({ id: 'VisitHandoverConflictsQuery' });
export const MobileVisitHandoverConflictsQuery = z.object(PagePart).meta({ id: 'MobileVisitHandoverConflictsQuery' });

const Person = z.object({ id: z.uuid(), name: z.string().nullable() });
/**
 * Work that was sent for a visit after it belonged to someone else; the visit was not changed. What was sent is for the
 * sender and for whoever has the sender in scope, never for the one who had the visit; everyone else who sees the visit
 * learns that the record exists (`payloadHidden`, no `files`).
 */
export const VisitHandoverConflict = z
  .object({
    id: z.uuid(),
    visitId: z.uuid(),
    customerId: z.uuid(),
    customerName: z.string().nullable(),
    /** the day it was planned for whoever sent the work, not where it was moved since */
    plannedDate: IsoDate,
    submittedBy: Person,
    /** who had the visit when the work arrived */
    heldBy: Person,
    handedOverBy: Person.nullable(),
    handedOverAt: z.string(),
    /**
     * STARTED: the other person had started or finished it; AFTER_HANDOVER: done after the hand-over; TIME_REFUSED: the
     * phone's clock was too far off or could not be checked, or the time lies before the person had the visit;
     * NOT_ACCEPTED: see `refusal`
     */
    cause: z.enum(['STARTED', 'AFTER_HANDOVER', 'TIME_REFUSED', 'NOT_ACCEPTED']),
    /** code / reason as the visit rules refuse work; reason NO_WORK_STARTED: notes, missed or a cancellation only */
    refusal: z.object({ code: z.string(), reason: z.string().nullable() }).nullable(),
    op: z.string(),
    action: z.string().nullable(),
    /** the phone's clock */
    clientTime: z.string(),
    /** after the clock correction; null when the time was refused */
    workedAt: z.string().nullable(),
    receivedAt: z.string(),
    payload: z.record(z.string(), z.unknown()).nullable(),
    payloadHidden: z.boolean(),
    /** names of what was sent and could not be stored: no values; `*` = a name we do not know (form version or own field that is gone) */
    notStored: z.array(z.string()),
    /** the positions in `payload` and in the data of `files` were removed (gps.rawRetentionDays) */
    positionsRemoved: z.boolean(),
    /** photos, signature, documents and form files of the sent work */
    files: z.array(FileMeta),
    /** files this work names that an earlier record keeps */
    otherFiles: z.array(z.object({ fileId: z.uuid(), conflictId: z.uuid() })),
  })
  .meta({ id: 'VisitHandoverConflict' });
