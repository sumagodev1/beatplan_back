import { randomUUID } from 'node:crypto';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
} from '../support/harness.js';

describeDb('Mobile sync push / pull against PostgreSQL', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let sa: Session;
  let sb: Session;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'SYNA');
    B = await seedTestTenant(h, 'SYNB');
    sa = await login(h, A.code);
    sb = await login(h, B.code);
  });
  afterAll(async () => h.close());

  const push = (s: Session, operations: unknown[], extra: Record<string, string> = {}) =>
    h
      .http()
      .post('/api/v1/mobile/sync/push')
      .set({ ...s.headers, ...extra })
      .send({ operations });
  const pull = (s: Session, dataset: string, cursor?: string) =>
    h
      .http()
      .get('/api/v1/mobile/sync/pull')
      .query(cursor === undefined ? { dataset } : { dataset, cursor })
      .set(s.headers);

  it('accepts a visit check-in, writes audit + outbox + processed op in one transaction', async () => {
    const visitId = A.visitIds[0]!;
    const op = syncOp({
      entity: 'visit',
      entityId: visitId,
      op: 'ACTION',
      action: 'check_in',
      baseVersion: 1,
      payload: { status: 'IN_PROGRESS', checkInLat: 19.99, checkInLng: 73.79 },
    });
    const r = await push(sa, [op]).expect(200);
    expect(r.body.data.results).toEqual([
      {
        operationId: op.operationId,
        status: 'ACCEPTED',
        serverVersion: 2,
        serverRecord: expect.objectContaining({ id: visitId, status: 'IN_PROGRESS', version: 2 }),
      },
    ]);
    expect(await h.owner.auditLog.count({ where: { entityId: visitId, action: 'visit.check_in' } })).toBe(1);
    expect(await h.owner.outboxEvent.count({ where: { aggregateId: visitId, eventType: 'visit.check_in' } })).toBe(1);
    expect(
      await h.owner.processedSyncOperation.count({ where: { operationId: op.operationId, tenantId: A.tenantId } }),
    ).toBe(1);
  });

  it('a duplicate operationId is not applied twice (sequential and concurrent)', async () => {
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Dup Test Store', category: 'B' } });
    const first = await push(sa, [op]).expect(200);
    expect(first.body.data.results[0]).toMatchObject({ status: 'ACCEPTED', serverVersion: 1 });
    const again = await push(sa, [op]).expect(200);
    expect(again.body.data.results[0]).toMatchObject({
      operationId: op.operationId,
      status: 'DUPLICATE_ALREADY_PROCESSED',
      serverVersion: 1,
    });

    const upd = syncOp({
      entity: 'customer',
      entityId: op.entityId,
      op: 'UPDATE',
      baseVersion: 1,
      payload: { name: 'Renamed' },
    });
    const results = await Promise.all([push(sa, [upd]), push(sa, [upd]), push(sa, [upd])]);
    const statuses = results.map((r) => r.body.data.results[0].status as string).sort();
    expect(statuses.filter((s) => s === 'ACCEPTED')).toHaveLength(1);
    expect(statuses.every((s) => s === 'ACCEPTED' || s === 'DUPLICATE_ALREADY_PROCESSED' || s === 'CONFLICT')).toBe(
      true,
    );
    const row = await h.owner.customer.findUnique({ where: { id: op.entityId } });
    expect(row!.version).toBe(2);
    expect(await h.owner.auditLog.count({ where: { entityId: op.entityId, action: 'customer.updated' } })).toBe(1);
  });

  it('CONFLICT with serverRecord when baseVersion is stale', async () => {
    const visitId = A.visitIds[1]!;
    const r = await push(sa, [
      syncOp({ entity: 'visit', entityId: visitId, op: 'UPDATE', baseVersion: 7, payload: { notes: 'x' } }),
    ]).expect(200);
    expect(r.body.data.results[0]).toMatchObject({
      status: 'CONFLICT',
      serverVersion: 1,
      serverRecord: { id: visitId, version: 1 },
    });
  });

  it('invalid transition and invalid payload are REJECTED per operation', async () => {
    const visitId = A.visitIds[2]!;
    const r = await push(sa, [
      syncOp({ entity: 'visit', entityId: visitId, op: 'ACTION', action: 'complete', baseVersion: 1, payload: {} }),
      syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 42 } }),
    ]).expect(200);
    expect(r.body.data.results.map((x: { error: { code: string } }) => x.error.code)).toEqual([
      'INVALID_TRANSITION',
      'VALIDATION_FAILED',
    ]);
  });

  it('tenant A cannot sync-push into tenant B records', async () => {
    const bCustomer = B.customerIds[0]!;
    const bVisit = B.visitIds[0]!;
    const before = await h.owner.customer.findUnique({ where: { id: bCustomer } });
    const r = await push(sa, [
      syncOp({
        entity: 'customer',
        entityId: bCustomer,
        op: 'UPDATE',
        baseVersion: 1,
        payload: { name: 'owned by A' },
      }),
      syncOp({ entity: 'visit', entityId: bVisit, op: 'ACTION', action: 'check_in', baseVersion: 1, payload: {} }),
      syncOp({ entity: 'customer', entityId: bCustomer, op: 'CREATE', payload: { name: 'clash' } }),
      syncOp({ entity: 'visit', op: 'CREATE', payload: { customerId: bCustomer, plannedDate: A.today } }),
    ]).expect(200);
    expect(
      r.body.data.results.map((x: { status: string; error: { code: string } }) => `${x.status}:${x.error.code}`),
    ).toEqual(['REJECTED:NOT_FOUND', 'REJECTED:NOT_FOUND', 'REJECTED:DUPLICATE', 'REJECTED:NOT_FOUND']);
    const after = await h.owner.customer.findUnique({ where: { id: bCustomer } });
    expect(after).toEqual(before);
    expect((await h.owner.visit.findUnique({ where: { id: bVisit } }))!.status).toBe('PLANNED');
    expect(
      await h.owner.auditLog.count({ where: { tenantId: A.tenantId, entityId: { in: [bCustomer, bVisit] } } }),
    ).toBe(0);
  });

  it("an operationId already used by tenant B does not collide with tenant A's", async () => {
    const shared = randomUUID();
    const ra = await push(sa, [
      syncOp({ operationId: shared, entity: 'customer', op: 'CREATE', payload: { name: 'A shop' } }),
    ]).expect(200);
    const rb = await push(sb, [
      syncOp({ operationId: shared, entity: 'customer', op: 'CREATE', payload: { name: 'B shop' } }),
    ]).expect(200);
    expect(ra.body.data.results[0].status).toBe('ACCEPTED');
    expect(rb.body.data.results[0].status).toBe('ACCEPTED');
  });

  it('pull pages through a dataset with an opaque cursor and returns only own-tenant / own-user rows', async () => {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await pull(sa, 'customers', cursor).expect(200);
      const d = r.body.data as {
        changes: { id: string; entity: string }[];
        nextCursor: string;
        hasMore: boolean;
        resetRequired: boolean;
      };
      expect(d.resetRequired).toBe(false);
      ids.push(...d.changes.map((c) => c.id));
      cursor = d.nextCursor;
      if (!d.hasMore) break;
    }
    expect(ids).toEqual(expect.arrayContaining(A.customerIds));
    expect(ids.some((id) => B.customerIds.includes(id))).toBe(false);
    expect(new Set(ids).size).toBe(ids.length);
    // nothing new → empty page, same position
    const again = await pull(sa, 'customers', cursor).expect(200);
    expect(again.body.data.changes).toEqual([]);
  });

  it('pull returns masters (en/hi/mr) and terminology, then deltas only', async () => {
    // Phase 6: every D.2 list is seeded (more than one page of values)
    const keys = new Set<string>();
    let mc: string | undefined;
    for (let i = 0; i < 20; i++) {
      const m = await pull(sa, 'masters', mc).expect(200);
      m.body.data.changes.forEach((c: { record: { listKey: string } }) => keys.add(c.record.listKey));
      mc = m.body.data.nextCursor;
      if (!m.body.data.hasMore) break;
    }
    expect([...keys]).toEqual(
      expect.arrayContaining(['customer_category', 'missed_reason', 'visit_outcome', 'task_category', 'leave_type']),
    );
    const t = await pull(sa, 'terminology').expect(200);
    expect(
      t.body.data.changes.find((c: { record: { key: string } }) => c.record.key === 'customer').record.labels,
    ).toEqual({ en: 'Outlet', hi: 'आउटलेट', mr: 'आउटलेट' });
    let cursor: string = t.body.data.nextCursor;
    while (true) {
      const n = await pull(sa, 'terminology', cursor).expect(200);
      cursor = n.body.data.nextCursor;
      if (!n.body.data.hasMore) {
        expect(n.body.data.changes).toEqual([]);
        break;
      }
    }
    await h.owner.tenantTerminology.updateMany({
      where: { tenantId: A.tenantId, key: 'beat' },
      data: { labels: { en: 'Beat', hi: 'बीट', mr: 'बीट' }, version: 2, updatedAt: new Date() },
    });
    const delta = await pull(sa, 'terminology', cursor).expect(200);
    expect(delta.body.data.changes).toHaveLength(1);
    expect(delta.body.data.changes[0]).toMatchObject({ entity: 'terminology', version: 2, record: { key: 'beat' } });
  });

  it('deleted records come back as tombstones', async () => {
    const create = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Temp' } });
    await push(sa, [create]).expect(200);
    const start = await pull(sa, 'customers');
    let cursor: string = start.body.data.nextCursor;
    while ((await pull(sa, 'customers', cursor)).body.data.hasMore)
      cursor = (await pull(sa, 'customers', cursor)).body.data.nextCursor;
    const drain = await pull(sa, 'customers', cursor);
    cursor = drain.body.data.nextCursor;
    await push(sa, [syncOp({ entity: 'customer', entityId: create.entityId, op: 'DELETE', baseVersion: 1 })]).expect(
      200,
    );
    const d = await pull(sa, 'customers', cursor).expect(200);
    expect(d.body.data.changes).toContainEqual({ entity: 'customer', id: create.entityId, version: 2, deleted: true });
  });

  it('invalid, foreign or tampered cursors → resetRequired', async () => {
    const bad = await pull(sa, 'visits', 'garbage').expect(200);
    expect(bad.body.data).toEqual({ changes: [], nextCursor: '', hasMore: false, resetRequired: true });
    const bCursor = (await pull(sb, 'visits')).body.data.nextCursor as string;
    expect((await pull(sa, 'visits', bCursor)).body.data.resetRequired).toBe(true);
    const aCursor = (await pull(sa, 'visits')).body.data.nextCursor as string;
    expect((await pull(sa, 'customers', aCursor)).body.data.resetRequired).toBe(true);
    await pull(sa, 'orders').expect(400);
  });

  it('Idempotency-Key replays the stored response without re-executing', async () => {
    const key = `idem-${randomUUID()}`;
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Idem' } });
    const r1 = await push(sa, [op], { 'Idempotency-Key': key }).expect(200);
    const r2 = await push(sa, [op], { 'Idempotency-Key': key }).expect(200);
    expect(r2.body.data).toEqual(r1.body.data);
    expect(r2.body.data.results[0].status).toBe('ACCEPTED');
    const other = await push(sa, [syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Other' } })], {
      'Idempotency-Key': key,
    }).expect(409);
    expect(other.body.error.code).toBe('CONFLICT');
  });

  it('rejects more than 100 operations and malformed envelopes with VALIDATION_FAILED', async () => {
    const many = Array.from({ length: 101 }, () =>
      syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'x' } }),
    );
    const r = await push(sa, many).expect(400);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    await push(sa, [{ operationId: 'not-a-uuid' }]).expect(400);
  });
});
