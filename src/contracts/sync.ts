import { z } from 'zod';
import { UnsentWork } from './unsent.js';

export const SYNC_MAX_OPERATIONS = 100;
export const SYNC_ENTITIES = [
  'customer',
  // Phase 10 (PHASE10_CONTRACT §7.3): custom records + standalone form submissions (phone order: after customer,
  // before visit — a visit form may look a record up)
  'entity_record',
  'form_submission',
  'visit',
  'attendance',
  'attendance_correction',
  'leave_request',
  'task',
  'expense_claim',
] as const;
export const SYNC_OPS = ['CREATE', 'UPDATE', 'DELETE', 'ACTION'] as const;
export const SYNC_RESULT_STATUSES = [
  'ACCEPTED',
  'REJECTED',
  'CONFLICT',
  'RETRYABLE_FAILURE',
  'BLOCKED_BY_POLICY',
  'DUPLICATE_ALREADY_PROCESSED',
] as const;
export const PULL_DATASETS = [
  'customers',
  'visits',
  'attendance',
  'masters',
  'terminology',
  'beats',
  'plans',
  'leave',
  'tasks',
  'expenses',
  // Phase 10 (§7.3): own records of entities marked mobileOffline
  'entity_records',
] as const;

export const SyncEntity = z.enum(SYNC_ENTITIES);
export type SyncEntity = z.infer<typeof SyncEntity>;
export const SyncOp = z.enum(SYNC_OPS);
export type SyncOp = z.infer<typeof SyncOp>;
export type SyncResultStatus = (typeof SYNC_RESULT_STATUSES)[number];
export const PullDataset = z.enum(PULL_DATASETS);
export type PullDataset = z.infer<typeof PullDataset>;

/** One outbox operation (strictly validated per operation → REJECTED/VALIDATION_FAILED, not a 400). */
export const SyncOperation = z
  .object({
    operationId: z.uuid(),
    entity: SyncEntity,
    entityId: z.uuid(),
    op: SyncOp,
    action: z.string().min(1).max(64).nullish(),
    payload: z.record(z.string(), z.unknown()),
    baseVersion: z.number().int().nonnegative().nullable(),
    clientTime: z.iso.datetime({ offset: true }),
  })
  .meta({ id: 'SyncOperation' });
export type SyncOperation = z.infer<typeof SyncOperation>;

/** Request envelope: only operationId is checked at this level so every operation still gets its own result. */
export const SyncPushRequest = z
  .object({
    operations: z
      .array(z.looseObject({ operationId: z.uuid() }))
      .min(1)
      .max(SYNC_MAX_OPERATIONS),
    /** Phase 9 (§3.2, optional): the phone's clock when it sent the batch — skew correction of late offline times */
    deviceTime: z.iso.datetime({ offset: true }).optional(),
    /** P11-C82: the person this work belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    /** P11-C51: what stays on the phone besides these operations */
    unsent: UnsentWork.optional().catch(undefined),
  })
  .meta({ id: 'SyncPushRequest', description: 'operations: SyncOperation[] (max 100)' });

/**
 * Simulator re-test: the documented `error.details.reason` values the phone maps to its own text. Policy refusals
 * have code FORBIDDEN; the permanent ones (sync-outcome PERMANENT_REFUSAL_REASONS, e.g. ATTENDANCE_REQUIRED: a visit
 * check-in before the attendance day is open, DAY_CHECKED_OUT: after the day's check-out) come back REJECTED with
 * `permanent: true`; liftable blocks stay BLOCKED_BY_POLICY.
 */
export const SYNC_ERROR_REASONS = [
  'ATTENDANCE_REQUIRED',
  'DAY_CHECKED_OUT',
  'NOT_OWN_VISIT',
  'NOT_ASSIGNEE',
  'NOT_DRAFT',
  'MOCK_LOCATION',
  'OUT_OF_RADIUS',
  'OUTSIDE_GEOFENCE',
  'OFFLINE_NOT_ALLOWED',
  'UNPLANNED_NOT_ALLOWED',
  'LOCATION_DISCLOSURE',
  'OPEN_DAY_EXISTS',
  'DAY_CLOSED',
  'DATE_MISMATCH',
  'APPROVAL_PENDING',
  'CORRECTION_PENDING',
  'ALREADY_DECIDED',
  'SELF_APPROVAL_FORBIDDEN',
  'NOT_JOINABLE',
  'GUARD_FAILED',
  'DUPLICATE',
  'VERSION_CONFLICT',
  // Phase 10 (§7.3): a form submission against a form / version that is no longer published (permanent)
  'STALE_VERSION',
  // Phase 10 (§7.3): the record waits for an approval (entity_record UPDATE / transition)
  'PENDING_APPROVAL',
  // Phase 10 (§7.3): the record's state no longer allows edits (permanent)
  'RECORD_LOCKED',
  // Phase 10 (§7.4): visit before "Start field work" with attendance.startFieldWorkStep (liftable, not permanent)
  'FIELD_WORK_NOT_STARTED',
  // Phase 10 (§7.3): the transition is not possible from the record's current state / its guard fails (permanent)
  'NOT_FROM_STATE',
  // Phase 11 (P11-C49): the visit was handed over to someone else (status CONFLICT, permanent). The sent work is kept
  // on the server; its files may still be uploaded (visit as parent, as usual), exactly those the operation names
  'HANDED_OVER',
  // Phase 11 (P11-K43): CONFLICT — this operation id was already applied with other content
  'OPERATION_ID_REUSED',
] as const;
export const SyncErrorReason = z.enum(SYNC_ERROR_REASONS).meta({ id: 'SyncErrorReason' });

export const SyncPushResult = z
  .object({
    operationId: z.string(),
    status: z.enum(SYNC_RESULT_STATUSES),
    serverVersion: z.number().int().optional(),
    serverRecord: z.record(z.string(), z.unknown()).optional(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        /** Phase 4: `{ permission }` (FORBIDDEN, missing permission) or `{ reason: 'LOCATION_DISCLOSURE' }` */
        details: z
          .looseObject({
            permission: z.string().optional(),
            /** Known reasons: SyncErrorReason (open list: a newer server may send others — show `message`) */
            reason: z.union([SyncErrorReason, z.string()]).optional(),
            /**
             * Simulator re-test: true = sending this operation again can never succeed (status REJECTED; the phone
             * stops retrying and shows the reason). Absent = BLOCKED_BY_POLICY blocks that can be lifted.
             */
            permanent: z.boolean().optional(),
            /**
             * Phase 7: DUPLICATE_SUSPECTED candidates ({ id, name, code, distanceM, score, matchedOn[], outOfScope }).
             * Review fix H1 (§11.8): out-of-scope candidates have id / name / code / distanceM / score null.
             */
            candidates: z.array(z.record(z.string(), z.unknown())).optional(),
            /** Number of redacted (out-of-scope) candidates */
            hiddenMatches: z.number().int().optional(),
            /** Phase 7: VALIDATION_FAILED field issues ({ path, code, params }) */
            issues: z.array(z.record(z.string(), z.unknown())).optional(),
            field: z.string().optional(),
            /** Phase 7: EVIDENCE_REQUIRED — missing evidence kinds (gps, comment) */
            missing: z.array(z.string()).optional(),
            /** Phase 7: FORBIDDEN on a visit transition — any of these permissions */
            anyOf: z.array(z.string()).optional(),
            /**
             * Phase 9: OPEN_DAY_EXISTS { dayId, date }; OUTSIDE_GEOFENCE / OUT_OF_RADIUS { distanceM, radiusM };
             * review §11.12: DAY_CLOSED { dayId, date, recordedAt }; DATE_MISMATCH { recordedDate, recordedAt, issues }
             */
            dayId: z.string().optional(),
            /** the operation's day (YYYY-MM-DD) */
            date: z.string().optional(),
            /** HANDED_OVER: who has the visit now, since when, and the record that keeps the sent work */
            toUserId: z.string().optional(),
            toUserName: z.string().nullable().optional(),
            handedOverAt: z.string().optional(),
            conflictId: z.string().optional(),
            /** DATE_MISMATCH: organization-local day of the recorded (server-corrected) time, YYYY-MM-DD */
            recordedDate: z.string().optional(),
            /** DATE_MISMATCH / DAY_CLOSED: the recorded (server-corrected) instant, ISO 8601 */
            recordedAt: z.string().optional(),
            distanceM: z.number().optional(),
            radiusM: z.number().optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .meta({ id: 'SyncPushResult' });
export type SyncPushResult = z.infer<typeof SyncPushResult>;

export const SyncPushResponse = z.object({ results: z.array(SyncPushResult) }).meta({ id: 'SyncPushResponse' });
export type SyncPushResponse = z.infer<typeof SyncPushResponse>;

export const SyncPullQuery = z
  .object({ dataset: PullDataset, cursor: z.string().max(2048).optional() })
  .meta({ id: 'SyncPullQuery' });

export const PullChange = z
  .object({
    entity: z.string(),
    id: z.string(),
    version: z.number().int(),
    deleted: z.boolean(),
    record: z.record(z.string(), z.unknown()).optional(),
    /**
     * Phase 10 (PHASE10_CONTRACT §11.9.7), dataset `plans` only: why this plan left the pull — set on the tombstone of
     * a plan that was cancelled / rejected (a cancelled-category state), absent for a deleted one and on older servers.
     */
    cancellation: z
      .object({
        /** state code it ended in (plan workflow, e.g. CANCELLED, REJECTED) */
        status: z.string(),
        /**
         * Reason code of the system (WEEK_PLAN_COVERS | NON_WORKING_DAY | NO_VALID_ITEMS | DAY_PASSED), or the comment
         * a person gave; null without one
         */
        reason: z.string().nullable(),
        kind: z.string(),
        /** first day of the plan's period (YYYY-MM-DD) */
        date: z.string(),
        /** WEEK_PLAN_COVERS: my weekly plan that covers the day (null otherwise) */
        weekPlanId: z.uuid().nullable(),
      })
      .optional(),
  })
  .meta({ id: 'PullChange' });
export type PullChange = z.infer<typeof PullChange>;

export const SyncPullResponse = z
  .object({
    changes: z.array(PullChange),
    nextCursor: z.string(),
    hasMore: z.boolean(),
    resetRequired: z.boolean(),
  })
  .meta({ id: 'SyncPullResponse' });
export type SyncPullResponse = z.infer<typeof SyncPullResponse>;
