import type { ErrorCode } from '../contracts/error-codes.js';
import type { SyncPushResult } from '../contracts/sync.js';

type Details = NonNullable<SyncPushResult['error']>['details'];

/**
 * Business outcome of one sync operation (thrown inside the operation's transaction to stop processing; the push
 * engine rolls the operation's writes back to its savepoint and answers with the result). Shared with the entity
 * handlers of later modules (attendance, corrections, leave, tasks, claims — PHASE9_CONTRACT §10.3).
 */
export class OpOutcome extends Error {
  constructor(readonly result: Omit<SyncPushResult, 'operationId'>) {
    super(result.status);
  }
}

/**
 * Simulator re-test (PHASE9_CONTRACT §11.13): refusals that sending the same operation again can never turn into a
 * success (the operation itself carries the offending fact: its time, place, owner or state). They are answered
 * REJECTED with `details.permanent: true` — the phone stops retrying, keeps the record visible and shows its text.
 * BLOCKED_BY_POLICY stays for blocks an administrator / the person can lift (subscription, module, permission,
 * location disclosure): the phone keeps those operations and retries.
 */
export const PERMANENT_REFUSAL_REASONS: ReadonlySet<string> = new Set([
  'ATTENDANCE_REQUIRED',
  'DAY_CHECKED_OUT',
  'NOT_OWN_VISIT',
  'UNPLANNED_NOT_ALLOWED',
  'OUT_OF_RADIUS',
  'NOT_JOINABLE',
  'NOT_ASSIGNEE',
  'NOT_DRAFT',
  'OUTSIDE_GEOFENCE',
  'MOCK_LOCATION',
  'OFFLINE_NOT_ALLOWED',
  // Phase 10 (§7.3)
  'STALE_VERSION',
  'RECORD_LOCKED',
  'NOT_FROM_STATE',
  'GUARD_FAILED',
  // Phase 10 (simulator H8): the same check-in without a location can never pass; the phone checks in again with one
  'LOCATION_REQUIRED',
]);
const isPermanent = (details?: Details) =>
  typeof details?.reason === 'string' && PERMANENT_REFUSAL_REASONS.has(details.reason);
const withPermanent = (details?: Details): Details | undefined =>
  isPermanent(details) ? { ...details, permanent: true } : details;

export const reject = (code: ErrorCode, message: string, details?: Details) => {
  const d = withPermanent(details);
  return new OpOutcome({ status: 'REJECTED', error: { code, message, ...(d ? { details: d } : {}) } });
};

/**
 * A policy refusal (code FORBIDDEN): a permanent reason (PERMANENT_REFUSAL_REASONS) → REJECTED + permanent; anything
 * else → BLOCKED_BY_POLICY (not recorded, the phone keeps the operation and retries).
 */
export const blocked = (message: string, details?: Details) =>
  isPermanent(details)
    ? reject('FORBIDDEN', message, details)
    : new OpOutcome({
        status: 'BLOCKED_BY_POLICY',
        error: { code: 'FORBIDDEN', message, ...(details ? { details } : {}) },
      });

/** CONFLICT with the server's copy (the phone shows both and keeps its change visible). */
export const conflictWith = (serverVersion: number | undefined, serverRecord: Record<string, unknown> | undefined) =>
  new OpOutcome({
    status: 'CONFLICT',
    ...(serverVersion !== undefined ? { serverVersion } : {}),
    ...(serverRecord ? { serverRecord } : {}),
    error: { code: 'CONFLICT', message: 'Record changed on server' },
  });
