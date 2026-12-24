import { randomUUID } from 'node:crypto';
import { MemoryState, MemoryUnitOfWork } from '../../test/support/memory-sync-store.js';
import { SyncPushService } from './sync-push.service.js';

const actor = { tenantId: randomUUID(), userId: randomUUID() };
const NOW = new Date('2026-12-14T06:00:00.000Z');

function setup() {
  const state = new MemoryState();
  const uow = new MemoryUnitOfWork(state);
  const svc = new SyncPushService(uow, { SYNC_OFFLINE_THRESHOLD_SECONDS: 300 });
  const push = (ops: unknown[]) => svc.push(actor, ops, () => NOW);
  return { state, uow, svc, push };
}

const op = (o: Record<string, unknown>) => ({
  operationId: randomUUID(),
  entityId: randomUUID(),
  baseVersion: null,
  clientTime: NOW.toISOString(),
  payload: {},
  ...o,
});

function seedVisit(state: MemoryState, over: Record<string, unknown> = {}) {
  const customerId = randomUUID();
  state.customers.set(customerId, {
    id: customerId,
    code: 'C1',
    name: 'Shop',
    phone: null,
    category: 'A',
    address: null,
    lat: null,
    lng: null,
    version: 1,
    assignedUserId: actor.userId,
    deletedAt: null,
  });
  const id = randomUUID();
  state.visits.set(id, {
    id,
    customerId,
    plannedDate: '2026-12-14',
    sequence: 1,
    status: 'PLANNED',
    outcome: null,
    notes: null,
    missedReason: null,
    checkInAt: null,
    checkInLat: null,
    checkInLng: null,
    completedAt: null,
    version: 1,
    userId: actor.userId,
    deletedAt: null,
    ...over,
  });
  return id;
}

describe('SyncPushService', () => {
  it('accepts a customer CREATE, returns version 1 + server record, writes audit + outbox', async () => {
    const { push, state } = setup();
    const o = op({
      entity: 'customer',
      op: 'CREATE',
      payload: { name: 'New Shop', category: 'A', lat: 19.9, lng: 73.7 },
    });
    const [r] = await push([o]);
    expect(r).toMatchObject({ operationId: o.operationId, status: 'ACCEPTED', serverVersion: 1 });
    expect(r!.serverRecord).toMatchObject({ id: o.entityId, name: 'New Shop', category: 'A', version: 1 });
    // PHASE7_CONTRACT §11.0: customers carry their assigned employee on the wire
    expect(r!.serverRecord).toHaveProperty('assignedUserId', actor.userId);
    expect(state.audits).toEqual([{ action: 'customer.created', entityId: o.entityId }]);
    expect(state.outbox).toEqual([{ eventType: 'customer.created', aggregateId: o.entityId }]);
    expect(state.processed.get(o.operationId)?.serverVersion).toBe(1);
  });

  it('is idempotent by operationId: re-sent op → DUPLICATE_ALREADY_PROCESSED with the original serverVersion, not applied twice', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const o = op({
      entity: 'visit',
      entityId: visitId,
      op: 'ACTION',
      action: 'check_in',
      baseVersion: 1,
      payload: { status: 'IN_PROGRESS' },
    });
    const [first] = await push([o]);
    expect(first).toMatchObject({ status: 'ACCEPTED', serverVersion: 2 });
    // someone else changes the visit afterwards
    state.visits.set(visitId, { ...state.visits.get(visitId)!, version: 3, notes: 'manager edit' });
    const [again] = await push([o]);
    expect(again).toMatchObject({
      operationId: o.operationId,
      status: 'DUPLICATE_ALREADY_PROCESSED',
      serverVersion: 2,
    });
    expect(state.visits.get(visitId)!.version).toBe(3);
    expect(state.audits).toHaveLength(1);
    expect(state.outbox).toHaveLength(1);
  });

  it('treats the same operationId twice in one batch as a duplicate', async () => {
    const { push } = setup();
    const o = op({ entity: 'customer', op: 'CREATE', payload: { name: 'A' } });
    const r = await push([o, o]);
    expect(r.map((x) => x.status)).toEqual(['ACCEPTED', 'DUPLICATE_ALREADY_PROCESSED']);
  });

  it('returns CONFLICT with serverRecord when baseVersion != current version', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state, { version: 4, notes: 'server' });
    const [r] = await push([
      op({ entity: 'visit', entityId: visitId, op: 'UPDATE', baseVersion: 3, payload: { notes: 'mine' } }),
    ]);
    expect(r).toMatchObject({ status: 'CONFLICT', serverVersion: 4, error: { code: 'CONFLICT' } });
    expect(r!.serverRecord).toMatchObject({ id: visitId, notes: 'server', version: 4 });
    expect(state.visits.get(visitId)!.notes).toBe('server');
    expect(state.processed.size).toBe(0);
  });

  it('null baseVersion on an existing record is a CONFLICT (no blind last-write-wins)', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const [r] = await push([
      op({ entity: 'visit', entityId: visitId, op: 'UPDATE', baseVersion: null, payload: { notes: 'x' } }),
    ]);
    expect(r!.status).toBe('CONFLICT');
  });

  it('rejects invalid payloads with VALIDATION_FAILED (per operation, others still processed)', async () => {
    const { push } = setup();
    const bad = op({ entity: 'customer', op: 'CREATE', payload: { name: '' } });
    const badEnvelope = {
      operationId: randomUUID(),
      entity: 'order',
      op: 'CREATE',
      payload: {},
      baseVersion: null,
      clientTime: 'yesterday',
    };
    const good = op({ entity: 'customer', op: 'CREATE', payload: { name: 'Ok' } });
    const r = await push([bad, badEnvelope, good]);
    expect(r.map((x) => x.operationId)).toEqual([bad.operationId, badEnvelope.operationId, good.operationId]);
    expect(r[0]).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    expect(r[1]).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    expect(r[2]!.status).toBe('ACCEPTED');
  });

  it('validates master codes (customer category, visit outcome)', async () => {
    const { push } = setup();
    const [r] = await push([op({ entity: 'customer', op: 'CREATE', payload: { name: 'X', category: 'Z' } })]);
    expect(r).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
  });

  it('validates visit transitions against the workflow → INVALID_TRANSITION', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const [skip] = await push([
      op({ entity: 'visit', entityId: visitId, op: 'ACTION', action: 'complete', baseVersion: 1, payload: {} }),
    ]);
    expect(skip).toMatchObject({ status: 'REJECTED', error: { code: 'INVALID_TRANSITION' } });
    const [mismatch] = await push([
      op({
        entity: 'visit',
        entityId: visitId,
        op: 'ACTION',
        action: 'check_in',
        baseVersion: 1,
        payload: { status: 'COMPLETED' },
      }),
    ]);
    expect(mismatch).toMatchObject({ status: 'REJECTED', error: { code: 'INVALID_TRANSITION' } });
    const [viaUpdate] = await push([
      op({ entity: 'visit', entityId: visitId, op: 'UPDATE', baseVersion: 1, payload: { status: 'COMPLETED' } }),
    ]);
    expect(viaUpdate).toMatchObject({ status: 'REJECTED', error: { code: 'INVALID_TRANSITION' } });
  });

  it('runs PLANNED→IN_PROGRESS→COMPLETED with server time winning', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const clientTime = '2026-12-14T05:58:00.000Z';
    const [a] = await push([
      op({
        entity: 'visit',
        entityId: visitId,
        op: 'ACTION',
        action: 'check_in',
        baseVersion: 1,
        clientTime,
        payload: { checkInLat: 19.99, checkInLng: 73.78, checkInAt: '2000-01-01T00:00:00Z' },
      }),
    ]);
    expect(a!.serverRecord).toMatchObject({ status: 'IN_PROGRESS', checkInAt: NOW.toISOString(), checkInLat: 19.99 });
    const [b] = await push([
      op({
        entity: 'visit',
        entityId: visitId,
        op: 'ACTION',
        action: 'complete',
        baseVersion: 2,
        payload: { outcome: 'ORDER', notes: 'done' },
      }),
    ]);
    expect(b).toMatchObject({ status: 'ACCEPTED', serverVersion: 3 });
    expect(b!.serverRecord).toMatchObject({ status: 'COMPLETED', outcome: 'ORDER', completedAt: NOW.toISOString() });
  });

  it('PLANNED→MISSED requires a valid missed reason code', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const [bad] = await push([
      op({
        entity: 'visit',
        entityId: visitId,
        op: 'ACTION',
        action: 'mark_missed',
        baseVersion: 1,
        payload: { missedReason: 'NOPE' },
      }),
    ]);
    expect(bad!.status).toBe('REJECTED');
    const [ok] = await push([
      op({
        entity: 'visit',
        entityId: visitId,
        op: 'ACTION',
        action: 'mark_missed',
        baseVersion: 1,
        payload: { missedReason: 'SHOP_CLOSED' },
      }),
    ]);
    expect(ok!.serverRecord).toMatchObject({ status: 'MISSED', missedReason: 'SHOP_CLOSED' });
  });

  it('Phase 8: a missed reason with metadata remarkRequired (OTHER) needs a remark', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const mk = (payload: Record<string, unknown>) =>
      op({ entity: 'visit', entityId: visitId, op: 'ACTION', action: 'mark_missed', baseVersion: 1, payload });
    const [bad] = await push([mk({ missedReason: 'OTHER' })]);
    expect(bad!.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { issues: [{ path: 'payload.notes', code: 'REMARK_REQUIRED', params: { reason: 'OTHER' } }] },
    });
    const [ok] = await push([mk({ missedReason: 'OTHER', notes: 'Owner travelling' })]);
    expect(ok!.serverRecord).toMatchObject({ status: 'MISSED', missedReason: 'OTHER', notes: 'Owner travelling' });
    // the planning listeners hear the transition with the target state's category
    expect(state.visitEvents).toEqual([{ from: 'PLANNED', to: 'MISSED', category: 'CANCELLED' }]);
  });

  it('rejects records owned by someone else (SCOPE_VIOLATION) and unknown records (NOT_FOUND)', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state, { userId: randomUUID() });
    const [scope] = await push([
      op({ entity: 'visit', entityId: visitId, op: 'ACTION', action: 'check_in', baseVersion: 1 }),
    ]);
    expect(scope).toMatchObject({ status: 'REJECTED', error: { code: 'SCOPE_VIOLATION' } });
    const [missing] = await push([op({ entity: 'customer', op: 'UPDATE', baseVersion: 1, payload: { name: 'x' } })]);
    expect(missing).toMatchObject({ status: 'REJECTED', error: { code: 'NOT_FOUND' } });
  });

  it('visit CREATE without a sequence stores no stop number (null, 2026-12-17); a given sequence is kept', async () => {
    const { push, state } = setup();
    const customerId = state.visits.get(seedVisit(state))!.customerId;
    const bare = op({ entity: 'visit', op: 'CREATE', payload: { customerId, plannedDate: '2026-12-14' } });
    const placed = op({
      entity: 'visit',
      op: 'CREATE',
      payload: { customerId, plannedDate: '2026-12-14', sequence: 2 },
    });
    const [a, b] = await push([bare, placed]);
    expect(a).toMatchObject({ status: 'ACCEPTED', serverRecord: { sequence: null } });
    expect(state.visits.get(bare.entityId as string)!.sequence).toBeNull();
    expect(b).toMatchObject({ status: 'ACCEPTED', serverRecord: { sequence: 2 } });
  });

  it('CREATE on an existing id is REJECTED as DUPLICATE', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const customerId = state.visits.get(visitId)!.customerId;
    const [r] = await push([op({ entity: 'customer', entityId: customerId, op: 'CREATE', payload: { name: 'X' } })]);
    expect(r).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE' } });
  });

  it('refuses offline attendance when the tenant policy forbids it (REJECTED, permanent — §11.13)', async () => {
    const { push, state } = setup();
    state.settings = { ...state.settings, policies: { allowOfflineAttendance: false, visitRadiusMeters: 200 } };
    const offline = op({
      entity: 'attendance',
      op: 'CREATE',
      clientTime: '2026-12-14T04:00:00.000Z',
      payload: { date: '2026-12-14' },
    });
    const [r] = await push([offline]);
    expect(r).toMatchObject({
      status: 'REJECTED',
      error: { details: { reason: 'OFFLINE_NOT_ALLOWED', permanent: true } },
    });
    const online = op({
      entity: 'attendance',
      op: 'CREATE',
      payload: { date: '2026-12-14', checkInLat: 19.9, checkInLng: 73.7 },
    });
    const [ok] = await push([online]);
    expect(ok!.serverRecord).toMatchObject({ date: '2026-12-14', checkInAt: NOW.toISOString() });
    const [twice] = await push([op({ entity: 'attendance', op: 'CREATE', payload: { date: '2026-12-14' } })]);
    expect(twice).toMatchObject({ status: 'REJECTED', error: { code: 'DUPLICATE' } });
  });

  it('attendance check-out sets server time once; second check-out is INVALID_TRANSITION', async () => {
    const { push } = setup();
    const create = op({ entity: 'attendance', op: 'CREATE', payload: { date: '2026-12-14' } });
    await push([create]);
    const [out] = await push([
      op({
        entity: 'attendance',
        entityId: create.entityId,
        op: 'UPDATE',
        baseVersion: 1,
        payload: { checkOut: true },
      }),
    ]);
    expect(out!.serverRecord).toMatchObject({ checkOutAt: NOW.toISOString(), version: 2 });
    const [again] = await push([
      op({
        entity: 'attendance',
        entityId: create.entityId,
        op: 'UPDATE',
        baseVersion: 2,
        payload: { checkOut: true },
      }),
    ]);
    expect(again).toMatchObject({ status: 'REJECTED', error: { code: 'INVALID_TRANSITION' } });
  });

  it('visits cannot be deleted (pending work never disappears)', async () => {
    const { push, state } = setup();
    const visitId = seedVisit(state);
    const [r] = await push([op({ entity: 'visit', entityId: visitId, op: 'DELETE', baseVersion: 1 })]);
    expect(r).toMatchObject({ status: 'REJECTED', error: { code: 'FORBIDDEN' } });
    expect(state.visits.get(visitId)!.deletedAt).toBeNull();
  });

  it('infrastructure failures become RETRYABLE_FAILURE and nothing is recorded', async () => {
    const { push, state } = setup();
    state.failNext = true;
    const o = op({ entity: 'customer', op: 'CREATE', payload: { name: 'X' } });
    const [r] = await push([o]);
    expect(r).toMatchObject({ status: 'RETRYABLE_FAILURE', error: { code: 'INTERNAL_ERROR' } });
    expect(state.processed.size).toBe(0);
    const [retry] = await push([o]);
    expect(retry!.status).toBe('ACCEPTED');
  });

  it('review: an operation building on a RETRYABLE_FAILURE of the same batch is held back, never a final NOT_FOUND', async () => {
    const { push, state } = setup();
    state.failNext = true;
    const parent = op({ entity: 'customer', op: 'CREATE', payload: { name: 'Parent' } });
    const sameEntity = op({
      entity: 'customer',
      entityId: parent.entityId,
      op: 'UPDATE',
      baseVersion: 1,
      payload: { name: 'P2' },
    });
    const byPayload = op({
      entity: 'customer',
      op: 'CREATE',
      payload: { name: 'Child', parentRef: parent.entityId.toUpperCase() },
    });
    const unrelated = op({ entity: 'customer', op: 'CREATE', payload: { name: 'Other' } });
    const r = await push([parent, sameEntity, byPayload, unrelated]);
    expect(r.map((x) => x.status)).toEqual(['RETRYABLE_FAILURE', 'RETRYABLE_FAILURE', 'RETRYABLE_FAILURE', 'ACCEPTED']);
    for (const x of [r[1]!, r[2]!])
      expect(x.error).toMatchObject({ details: { reason: 'DEPENDENCY_PENDING', dependsOn: parent.operationId } });
    expect(state.processed.has(sameEntity.operationId)).toBe(false);
    expect(state.processed.has(byPayload.operationId)).toBe(false);
    // sent again: the parent goes through, then the dependants in order
    const again = await push([parent, sameEntity, byPayload]);
    expect(again.map((x) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
  });

  it('a concurrent duplicate (unique violation on processed op) resolves to DUPLICATE_ALREADY_PROCESSED', async () => {
    const { push, state } = setup();
    const o = op({ entity: 'customer', op: 'CREATE', payload: { name: 'X' } });
    // Simulate: another request already stored the processed op but findProcessed missed it (race).
    const realFind = state.processed.get.bind(state.processed);
    let calls = 0;
    state.processed.get = (k: string) => (calls++ === 0 ? undefined : realFind(k));
    state.processed.set(o.operationId, {
      operationId: o.operationId,
      entity: 'customer',
      entityId: o.entityId,
      serverVersion: 1,
    });
    const [r] = await push([o]);
    expect(r).toMatchObject({ status: 'DUPLICATE_ALREADY_PROCESSED', serverVersion: 1 });
  });
});
