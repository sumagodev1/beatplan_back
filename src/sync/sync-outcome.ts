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

export const reject = (code: ErrorCode, message: string, details?: Details) =>
  new OpOutcome({ status: 'REJECTED', error: { code, message, ...(details ? { details } : {}) } });

/** BLOCKED_BY_POLICY: not recorded, the phone keeps the operation (e.g. offline not allowed, outside geofence BLOCK). */
export const blocked = (message: string, details?: Details) =>
  new OpOutcome({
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
