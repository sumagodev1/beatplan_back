import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PERMISSION_GATES } from '../../prisma/seed-rbac.js';
import { MemoryState, MemoryUnitOfWork } from '../../test/support/memory-sync-store.js';
import { SYNC_PUSH_GATES } from '../rbac/permission-keys.js';
import { SyncPushService } from './sync-push.service.js';

/**
 * Sync push authorization (PHASE4_CONTRACT §7, §11): an operation outside the caller's any-of set, or before the
 * location disclosure is accepted, is BLOCKED_BY_POLICY with error FORBIDDEN + details — NOT recorded, so it stays in
 * the outbox and succeeds unchanged (same operationId) once allowed. Duplicates are answered before the check.
 */
const NOW = new Date('2026-12-15T06:00:00.000Z');
const GATES = new Map(PERMISSION_GATES.map((g) => [g.key, g.anyOf]));
const FIELD = [
  'portal.mobile.access',
  'att.record.mark',
  'visit.record.create',
  'visit.unplanned.create',
  'customer.field.create',
  'task.record.execute',
  'exp.claim.submit',
];

function setup(permissions: string[], accepted = true, gates: ReadonlyMap<string, readonly string[]> = GATES) {
  const state = new MemoryState();
  const svc = new SyncPushService(new MemoryUnitOfWork(state), { SYNC_OFFLINE_THRESHOLD_SECONDS: 300 });
  const actor = {
    tenantId: randomUUID(),
    userId: randomUUID(),
    authz: { permissions: new Set(permissions), locationDisclosureAccepted: accepted, gates },
  };
  return { state, svc, actor, push: (ops: unknown[]) => svc.push(actor, ops, () => NOW) };
}
const op = (o: Record<string, unknown>) => ({
  operationId: randomUUID(),
  entityId: randomUUID(),
  baseVersion: null,
  clientTime: NOW.toISOString(),
  payload: {},
  ...o,
});
const customerCreate = () => op({ entity: 'customer', op: 'CREATE', payload: { name: 'Shop', category: 'A' } });
const attendanceCreate = () => op({ entity: 'attendance', op: 'CREATE', payload: { date: '2026-12-15' } });

describe('sync push — permission gates', () => {
  it('every entity × op has a seeded, non-empty gate (fail closed otherwise)', () => {
    for (const gates of Object.values(SYNC_PUSH_GATES))
      for (const g of Object.values(gates)) expect(GATES.get(g)!.length, g).toBeGreaterThan(0);
  });

  it('the Mobile-only Field Employee (MOBILE keys only) may push customer CREATE and attendance', async () => {
    const { push, state } = setup(FIELD);
    const [c, a] = await push([customerCreate(), attendanceCreate()]);
    expect([c!.status, a!.status]).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect(state.processed.size).toBe(2);
  });

  it('a manager holding only customer.record.create may create a customer (any-of, §11)', async () => {
    const { push } = setup(['portal.mobile.access', 'customer.record.create']);
    expect((await push([customerCreate()]))[0]!.status).toBe('ACCEPTED');
  });

  it('missing permission → BLOCKED_BY_POLICY FORBIDDEN details.permission = first key of the set; nothing recorded', async () => {
    const { push, state } = setup(['portal.mobile.access', 'att.record.mark']);
    const c = customerCreate();
    const [r] = await push([c]);
    expect(r).toMatchObject({
      operationId: c.operationId,
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'FORBIDDEN', details: { permission: GATES.get('mobile.customer.create')![0] } },
    });
    expect(state.processed.size).toBe(0);
    expect(state.customers.size).toBe(0);
    expect(state.audits).toEqual([]);
    expect(state.outbox).toEqual([]);
  });

  it('visit steps (UPDATE / ACTION) need visit.record.create: a viewer (visit.record.view) is blocked', async () => {
    const { push } = setup(['portal.mobile.access', 'visit.record.view']);
    const [u, a] = await push([
      op({ entity: 'visit', op: 'UPDATE', baseVersion: 1, payload: { notes: 'x' } }),
      op({ entity: 'visit', op: 'ACTION', action: 'check_in', baseVersion: 1, payload: {} }),
    ]);
    for (const r of [u!, a!]) {
      expect(r).toMatchObject({
        status: 'BLOCKED_BY_POLICY',
        error: { details: { permission: 'visit.record.create' } },
      });
    }
  });

  it('visit CREATE accepts visit.unplanned.create alone (any-of)', async () => {
    const { push } = setup(['visit.unplanned.create']);
    const [r] = await push([op({ entity: 'visit', op: 'CREATE', payload: { customerId: randomUUID() } })]);
    // not blocked by permission (the payload / customer checks decide the rest)
    expect(r!.status === 'BLOCKED_BY_POLICY' && r!.error?.code === 'FORBIDDEN').toBe(false);
  });

  it('an unknown / empty gate denies everyone (fail closed)', async () => {
    const { push } = setup(FIELD, true, new Map());
    const [r] = await push([attendanceCreate()]);
    expect(r).toMatchObject({ status: 'BLOCKED_BY_POLICY', error: { code: 'FORBIDDEN' } });
  });

  it('permission is checked before the disclosure: no permission + no disclosure → details.permission', async () => {
    const { push } = setup(['portal.mobile.access'], false);
    const [r] = await push([attendanceCreate()]);
    expect(r!.error?.details).toEqual({ permission: 'att.record.mark' });
  });

  it('disclosure not accepted → BLOCKED_BY_POLICY details.reason LOCATION_DISCLOSURE; nothing recorded', async () => {
    const { push, state } = setup(FIELD, false);
    const [r] = await push([attendanceCreate()]);
    expect(r).toMatchObject({
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'FORBIDDEN', details: { reason: 'LOCATION_DISCLOSURE' } },
    });
    expect(state.processed.size).toBe(0);
  });

  it('the held operation succeeds unchanged (same operationId) once the permission is given back', async () => {
    const blocked = setup(['portal.mobile.access']);
    const c = customerCreate();
    expect((await blocked.push([c]))[0]!.status).toBe('BLOCKED_BY_POLICY');
    // same store, permission granted (the refreshed authorization of the next request)
    blocked.actor.authz.permissions = new Set(FIELD);
    const [ok] = await blocked.push([c]);
    expect(ok).toMatchObject({ operationId: c.operationId, status: 'ACCEPTED', serverVersion: 1 });
  });

  it('an operation accepted earlier stays DUPLICATE_ALREADY_PROCESSED after the permission is removed', async () => {
    const s = setup(FIELD);
    const c = customerCreate();
    expect((await s.push([c]))[0]!.status).toBe('ACCEPTED');
    s.actor.authz.permissions = new Set();
    s.actor.authz.locationDisclosureAccepted = false;
    expect((await s.push([c]))[0]).toMatchObject({ status: 'DUPLICATE_ALREADY_PROCESSED', serverVersion: 1 });
  });

  it('a mixed batch: allowed ops apply, refused ones are held, order and ids preserved', async () => {
    const { push, state } = setup(['portal.mobile.access', 'att.record.mark']);
    const ops = [customerCreate(), attendanceCreate(), customerCreate()];
    const res = await push(ops);
    expect(res.map((r) => [r.operationId, r.status])).toEqual([
      [ops[0]!.operationId, 'BLOCKED_BY_POLICY'],
      [ops[1]!.operationId, 'ACCEPTED'],
      [ops[2]!.operationId, 'BLOCKED_BY_POLICY'],
    ]);
    expect(state.processed.size).toBe(1);
  });

  it('without authz (engine unit tests / internal callers) no permission check is applied', async () => {
    const state = new MemoryState();
    const svc = new SyncPushService(new MemoryUnitOfWork(state), { SYNC_OFFLINE_THRESHOLD_SECONDS: 300 });
    const [r] = await svc.push({ tenantId: randomUUID(), userId: randomUUID() }, [customerCreate()], () => NOW);
    expect(r!.status).toBe('ACCEPTED');
  });
});
