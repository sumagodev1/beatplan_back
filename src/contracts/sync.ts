import { z } from 'zod';

export const SYNC_MAX_OPERATIONS = 100;
export const SYNC_ENTITIES = [
  'customer',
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
  })
  .meta({ id: 'SyncPushRequest', description: 'operations: SyncOperation[] (max 100)' });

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
            reason: z.string().optional(),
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
