import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
const L = (en: string) => ({ en });

/**
 * Phase 7 carried-in GAPS (PHASE7_CONTRACT §6 / §11.7): record location + near-me, record lookup by ids, batched user
 * names, territory restructure moves customers and beats, visit workflow exception states run in the sync push.
 */
describeDb('Phase 7 — carried-in gaps (§11.7)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;

  const req = (
    method: 'get' | 'post' | 'put' | 'patch',
    path: string,
    s: { headers: Record<string, string> },
    body?: object,
  ) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  const push = (operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(field.headers).send({ operations });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7G');
    B = await seedTestTenant(h, 'P7H');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('entity records: geo field stored as location, near-me filter, lookup by ids, locationField checks', async () => {
    const bad = await req('post', '/admin/studio/entities', admin, {
      key: 'site',
      labels: L('Site'),
      pluralLabels: L('Sites'),
      definition: {
        schema: { schemaVersion: 1, fields: [{ key: 'name', type: 'text', labels: L('Name'), required: true }] },
        locationField: 'name',
      },
      reason: 'sites',
    }).expect(400);
    expect(JSON.stringify(bad.body.error.details)).toContain('NOT_GEO');
    await req('post', '/admin/studio/entities', admin, {
      key: 'site',
      labels: L('Site'),
      pluralLabels: L('Sites'),
      definition: {
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'name', type: 'text', labels: L('Name'), required: true },
            { key: 'spot', type: 'geo', labels: L('Spot') },
          ],
        },
        titleTemplate: '{name}',
        searchFields: ['name'],
      },
      reason: 'sites',
    }).expect(201);
    await req('post', '/admin/studio/entities/site/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', ['entity.site.view', 'entity.site.create', 'entity.site.update']);
    const mk = async (name: string, spot?: object) =>
      (await req('post', '/entities/site/records', admin, { data: { name, ...(spot ? { spot } : {}) } }).expect(201))
        .body.data as { id: string; location: unknown; version: number };
    const near = await mk('Near', { lat: 19.9975, lng: 73.7898, accuracy: 12, capturedAt: '2026-12-16T05:00:00.000Z' });
    const far = await mk('Far', { lat: 19.9975, lng: 73.8098 }); // ≈ 2.1 km east
    const none = await mk('Nowhere');
    expect(near.location).toEqual({
      lat: 19.9975,
      lng: 73.7898,
      accuracyM: 12,
      capturedAt: '2026-12-16T05:00:00.000Z',
    });
    expect(none.location).toBeNull();
    const within = async (radiusM: number) =>
      (
        (
          await req('get', `/entities/site/records?nearLat=19.9975&nearLng=73.7900&radiusM=${radiusM}`, admin).expect(
            200,
          )
        ).body.data as { title: string }[]
      )
        .map((r) => r.title)
        .sort();
    expect(await within(500)).toEqual(['Near']);
    expect(await within(5000)).toEqual(['Far', 'Near']);
    // the location follows an update of the geo field
    const moved = await req('patch', `/entities/site/records/${far.id}`, admin, {
      data: { name: 'Far', spot: { lat: 19.998, lng: 73.7905 } },
      version: 1,
    });
    expect([200, 201]).toContain(moved.status);
    expect(moved.body.data.location).toMatchObject({ lat: 19.998, lng: 73.7905, accuracyM: null });
    expect(await within(500)).toEqual(['Far', 'Near']);
    // lookup titles by id (§11.7.2): only the asked ids, only in scope
    const ids = (
      (await req('get', `/entities/site/records?ids=${near.id},${none.id},${randomUUID()}`, admin).expect(200)).body
        .data as { id: string }[]
    )
      .map((r) => r.id)
      .sort();
    expect(ids).toEqual([near.id, none.id].sort());
    await req('get', `/entities/site/records?ids=not-a-uuid`, admin).expect(400);
  });

  it('GET /admin/users/names: batched names in scope; other organizations never resolve', async () => {
    const r = await req('get', `/admin/users/names?ids=${A.userId},${A.managerId},${B.userId}`, admin).expect(200);
    const list = r.body.data as { id: string; name: string; employeeCode: string | null; status: string }[];
    expect(list.map((u) => u.id).sort()).toEqual([A.userId, A.managerId].sort());
    expect(list.find((u) => u.id === A.userId)).toMatchObject({ name: 'Field User', status: expect.any(String) });
    expect((await req('get', `/admin/users/names?ids=${A.userId}`, adminB).expect(200)).body.data).toEqual([]);
    await req('get', '/admin/users/names?ids=x', admin).expect(400);
    // a field user has no employee.record.view
    await h.http().get(`${api}/admin/users/names?ids=${A.userId}`).set(field.headers).expect(403);
  });

  it('territory REMOVE_LEVEL moves customers and beats of the removed nodes to the parent, with history', async () => {
    const T = A.nodeIds.TERRITORY!;
    const cid = A.customerIds[3]!;
    await h.owner.customer.update({ where: { id: cid }, data: { territoryNodeId: T.city } });
    const beat = (
      await req('post', '/admin/beats', admin, {
        name: 'City beat',
        territoryNodeId: T.city,
        customerIds: [cid],
        reason: 'x',
      }).expect(200)
    ).body.data as { id: string };
    const levels = (await req('get', '/admin/hierarchy/trees/TERRITORY/levels', admin).expect(200)).body.data as {
      id: string;
      key: string;
    }[];
    const city = await h.owner.hierarchyNode.findUnique({ where: { id: T.city } });
    const level = levels.find((l) => l.id === city!.levelId)!;
    const body = { operation: 'REMOVE_LEVEL', levelId: level.id, reason: 'no cities' };
    const pv = (await req('post', '/admin/hierarchy/trees/TERRITORY/restructure/preview', admin, body).expect(200)).body
      .data;
    const ap = await req('post', '/admin/hierarchy/trees/TERRITORY/restructure/apply', admin, {
      ...body,
      previewToken: pv.previewToken,
    }).expect(200);
    expect(JSON.stringify(ap.body.data)).toContain('CUSTOMERS_MOVED');
    expect(JSON.stringify(ap.body.data)).not.toContain('CUSTOMERS_BY_NODE_PHASE7');
    expect((await h.owner.customer.findUnique({ where: { id: cid } }))!.territoryNodeId).toBe(T.state);
    expect((await h.owner.beat.findUnique({ where: { id: beat.id } }))!.territoryNodeId).toBe(T.state);
    const hist = await h.owner.customerHistory.findMany({ where: { customerId: cid } });
    expect(hist.some((x) => x.action === 'REASSIGNED')).toBe(true);
  });

  it('visit workflow v2: unplanned start, reason-required cancel / reschedule, engine permissions on transitions', async () => {
    const boot = (await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200)).body.data;
    expect(boot.workflows.visit.states.map((s: { code: string }) => s.code)).toEqual(
      expect.arrayContaining(['UNPLANNED', 'RESCHEDULE_REQUESTED', 'CANCELLED']),
    );
    const cust = A.customerIds[0]!;
    const unplanned = syncOp({
      entity: 'visit',
      op: 'CREATE',
      payload: { customerId: cust, plannedDate: '2026-12-16', status: 'UNPLANNED' },
    });
    const wrongStart = syncOp({
      entity: 'visit',
      op: 'CREATE',
      payload: { customerId: cust, plannedDate: '2026-12-16', status: 'CANCELLED' },
    });
    const r1 = (await push([unplanned, wrongStart]).expect(200)).body.data.results;
    expect(r1[0]).toMatchObject({ status: 'ACCEPTED', serverRecord: expect.objectContaining({ status: 'UNPLANNED' }) });
    expect(r1[1].error.code).toBe('INVALID_TRANSITION');

    const planned = A.visitIds[1]!;
    const noReason = syncOp({ entity: 'visit', entityId: planned, op: 'ACTION', action: 'cancel', baseVersion: 1 });
    const r2 = (await push([noReason]).expect(200)).body.data.results[0];
    expect(r2.error).toMatchObject({ code: 'EVIDENCE_REQUIRED', details: { missing: ['comment'] } });
    const resched = syncOp({
      entity: 'visit',
      entityId: planned,
      op: 'ACTION',
      action: 'request_reschedule',
      baseVersion: 1,
      payload: { comment: 'Shop closed today' },
    });
    const r3 = (await push([resched]).expect(200)).body.data.results[0];
    expect(r3).toMatchObject({
      status: 'ACCEPTED',
      serverRecord: expect.objectContaining({ status: 'RESCHEDULE_REQUESTED', notes: 'Shop closed today' }),
    });
    const cancel = syncOp({
      entity: 'visit',
      entityId: planned,
      op: 'ACTION',
      action: 'cancel',
      baseVersion: 2,
      payload: { comment: 'Outlet shut' },
    });
    expect((await push([cancel]).expect(200)).body.data.results[0].serverRecord.status).toBe('CANCELLED');

    // studio: transition permissions are accepted on the visit workflow now; approval routing (rejectTo) stays refused (Phase 9)
    const d = (await req('get', '/admin/studio/workflows/visit', admin).expect(200)).body.data;
    const def = d.draft ?? d.published;
    const withSide = {
      ...def,
      transitions: def.transitions.map((t: { action: string }, i: number) =>
        i === 0 ? { ...t, rejectTo: 'PLANNED' } : t,
      ),
    };
    const refused = await req('patch', '/admin/studio/workflows/visit', admin, {
      definition: withSide,
      version: d.version,
      reason: 'x',
    });
    expect(JSON.stringify(refused.body)).toContain('NOT_SUPPORTED_FOR_VISIT');
    const gated = {
      ...def,
      transitions: def.transitions.map((t: { action: string }) =>
        t.action === 'check_in' ? { ...t, permissions: ['employee.record.view'] } : t,
      ),
    };
    const saved = await req('patch', '/admin/studio/workflows/visit', admin, {
      definition: gated,
      version: d.version,
      reason: 'joint only',
    }).expect(200);
    await req('post', '/admin/studio/workflows/visit/publish', admin, {
      version: saved.body.data.version,
      reason: 'joint only',
    }).expect(201);
    // the field user lacks employee.record.view → check-in refused per operation
    const visit = A.visitIds[2]!;
    // a visit made before the change keeps the rules of its own version (P11-C79); this one runs in the new version
    const { version: newest } = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: A.tenantId, key: 'visit', isPublished: true },
      orderBy: { version: 'desc' },
    });
    await h.owner.visit.update({ where: { id: visit }, data: { workflowVersion: newest } });
    const ci = syncOp({ entity: 'visit', entityId: visit, op: 'ACTION', action: 'check_in', baseVersion: 1 });
    const r4 = (await push([ci]).expect(200)).body.data.results[0];
    expect(r4.error).toMatchObject({ code: 'FORBIDDEN', details: { anyOf: ['employee.record.view'] } });
  });
});
