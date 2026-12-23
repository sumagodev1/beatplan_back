import { SyncPushResult } from '../contracts/sync.js';
import { reject, syncDetails } from './sync-outcome.js';

describe('sync outcome details (contract: an object)', () => {
  it('validation issues (an array) go under `issues`', () => {
    const r = reject('VALIDATION_FAILED', 'bad', [{ path: 'title', code: 'REQUIRED' }] as never).result;
    expect(r.error?.details).toEqual({ issues: [{ path: 'title', code: 'REQUIRED' }] });
    expect(SyncPushResult.safeParse({ operationId: 'o', ...r }).success).toBe(true);
  });
  it('objects pass, anything else is dropped; permanent reasons keep their flag', () => {
    expect(syncDetails({ reason: 'X' })).toEqual({ reason: 'X' });
    expect(syncDetails('text')).toBeUndefined();
    expect(syncDetails(null)).toBeUndefined();
    expect(reject('FORBIDDEN', 'no', { reason: 'NOT_ASSIGNEE' }).result.error?.details).toEqual({
      reason: 'NOT_ASSIGNEE',
      permanent: true,
    });
  });
});
