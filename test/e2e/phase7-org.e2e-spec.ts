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

const api = '/api/v1';
/** Metres → degrees of latitude with the server's haversine radius (R = 6 371 000 m). */
const dLat = (m: number) => (m / 6_371_000) * (180 / Math.PI);
const BASE = { lat: 19.9975, lng: 73.7898 };
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * PHASE7 exit criteria (BUILD_GUIDE Part K Phase 7): duplicate detection exact + fuzzy at the 200 m boundary (admin and
 * phone), a field employee's customers + beat handed over by a transfer with history and past-date reads intact, and the
 * M.2 authorization / isolation rows of the new routes. Imports at volume: test/perf/phase7-imports.perf-spec.ts.
 */
describeDb('E2E: Phase 7 exit — customers, beats, transfer history, authorization', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;
  let today = '';

  const get = (path: string, s: { headers: Record<string, string> } = admin) =>
    h.http().get(`${api}${path}`).set(s.headers);
  const send = (m: 'post' | 'patch', path: string, body: object, s: { headers: Record<string, string> } = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const push = (operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(field.headers).send({ operations });
  const pull = async (dataset: string) => {
    const r = await h.http().get(`${api}/mobile/sync/pull`).query({ dataset }).set(field.headers).expect(200);
    return r.body.data.changes as { id: string; deleted: boolean }[];
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'E7A');
    B = await seedTestTenant(h, 'E7B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    today = (await h.owner.$queryRaw<{ d: string }[]>`SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`)[0]!
      .d;
  });
  afterAll(async () => h.close());

  it('duplicates: exact phone anywhere, fuzzy name inside 200 m (199 m flagged, 201 m saved), override → review', async () => {
    const base = (
      await send('post', '/admin/customers', {
        name: 'Shree Ganesh Traders',
        phone: '+91 98220 11111',
        assignedUserId: A.userId,
        ...BASE,
      }).expect(200)
    ).body.data as { id: string };
    const near = await send('post', '/admin/customers', {
      name: 'Shri Ganesh Traders',
      lat: BASE.lat + dLat(199),
      lng: BASE.lng,
    }).expect(409);
    expect(near.body.error.code).toBe('DUPLICATE_SUSPECTED');
    expect(near.body.error.details.candidates[0]).toMatchObject({ id: base.id, matchedOn: ['name'] });
    expect(near.body.error.details.candidates[0].distanceM).toBeGreaterThan(198);
    expect(near.body.error.details.candidates[0].distanceM).toBeLessThanOrEqual(200);
    await send('post', '/admin/customers', {
      name: 'Shri Ganesh Traders',
      lat: BASE.lat + dLat(201),
      lng: BASE.lng,
    }).expect(200);
    // exact phone: any distance, other formatting
    const phone = await send('post', '/admin/customers', {
      name: 'Totally Different Store',
      phone: '9822011111',
      lat: BASE.lat + 1,
      lng: BASE.lng,
    }).expect(409);
    expect(phone.body.error.details.candidates[0]).toMatchObject({ id: base.id, matchedOn: ['phone'], score: 1 });
    // the phone gets the same answer per operation; the batch goes on
    const dup = syncOp({
      entity: 'customer',
      op: 'CREATE',
      payload: { name: 'Shree Ganesh Traders', lat: BASE.lat + dLat(50), lng: BASE.lng },
    });
    const okOp = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Kale Kirana', lat: 20.1, lng: 73.9 } });
    const res = (await push([dup, okOp]).expect(200)).body.data.results as {
      status: string;
      error?: { code: string };
    }[];
    expect(res.map((r) => r.error?.code ?? r.status)).toEqual(['DUPLICATE_SUSPECTED', 'ACCEPTED']);
    // override with a reason code → saved + a review row
    const kept = (
      await send('post', '/admin/customers', {
        name: 'Totally Different Store',
        phone: '9822011111',
        lat: BASE.lat + 1,
        lng: BASE.lng,
        duplicateOverride: { reason: 'DIFFERENT_BUSINESS', remark: 'Same owner, second shop' },
      }).expect(200)
    ).body.data as { id: string };
    const reviews = (await get(`/admin/customers/duplicates?customerId=${kept.id}`).expect(200)).body.data;
    expect(reviews).toEqual([
      expect.objectContaining({ candidateId: base.id, matchedOn: ['phone'], overrideReasonCode: 'DIFFERENT_BUSINESS' }),
    ]);
  });

  it('transfer: customers + beat handed over with history; past-date reads keep the old picture; phone follows', async () => {
    const T = A.nodeIds.TERRITORY!;
    const custs = A.customerIds.slice(0, 2);
    const beat = (
      await send('post', '/admin/beats', {
        name: 'Nashik Monday',
        territoryNodeId: T.city,
        preferredDays: ['MON'],
        customerIds: custs,
        reason: 'plan',
      }).expect(200)
    ).body.data as { id: string; version: number };
    await send('post', `/admin/beats/${beat.id}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: today,
      version: beat.version,
      reason: 'Rahul covers it',
    }).expect(200);
    // the phone sees the beat and the customers
    expect((await pull('beats')).find((c) => c.id === beat.id)).toMatchObject({ deleted: false });
    const mine = (await get(`/mobile/beats?date=${today}`, field).expect(200)).body.data;
    expect(JSON.stringify(mine)).toContain(beat.id);
    const before = (await get(`/admin/employees/${A.userId}/as-of?date=${today}`).expect(200)).body.data;

    // preview saves nothing
    const body = {
      territories: { primaryNodeId: T.state, additionalNodeIds: [] },
      reassignments: [
        { group: 'customers', mode: 'REASSIGN', toUserId: A.managerId },
        { group: 'beats', mode: 'REASSIGN', toUserId: A.managerId },
      ],
      reason: 'Moved to the state desk',
    };
    const pv = (await send('post', `/admin/employees/${A.userId}/transfer/preview`, body).expect(200)).body.data;
    expect(pv.preview).toBe(true);
    expect((await h.owner.customer.findUnique({ where: { id: custs[0]! } }))!.assignedUserId).toBe(A.userId);
    const done = (await send('post', `/admin/employees/${A.userId}/transfer`, body).expect(200)).body.data;
    expect(done.reassignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ group: 'customers', mode: 'REASSIGN', toUserId: A.managerId }),
        expect.objectContaining({ group: 'beats', mode: 'REASSIGN', toUserId: A.managerId, count: 1 }),
      ]),
    );

    // history: employee, customers, beat
    const eh = (await get(`/admin/employees/${A.userId}/history`).expect(200)).body.data;
    expect(eh[0]).toMatchObject({ type: 'TRANSFER', reason: 'Moved to the state desk' });
    for (const cid of custs) {
      const ch = (await get(`/admin/customers/${cid}/history`).expect(200)).body.data;
      // what the office typed about the person stays in the person's history (P11-C65)
      expect(ch[0]).toMatchObject({ action: 'REASSIGNED', reason: null, systemReason: 'HANDED_OVER' });
      const c360 = (await get(`/admin/customers/${cid}/360`).expect(200)).body.data;
      const users = (c360.assignments as { userId: string | null }[]).map((a) => a.userId);
      expect(users).toEqual(expect.arrayContaining([A.userId, A.managerId]));
    }
    const bd = (await get(`/admin/beats/${beat.id}`).expect(200)).body.data;
    expect(bd.assignees.map((x: { targetId: string }) => x.targetId)).toEqual([A.managerId]);
    expect(bd.history[0]).toMatchObject({ action: 'REASSIGNED', reason: null, systemReason: 'HANDED_OVER' });
    expect((bd.assignmentHistory as { targetId: string }[]).map((x) => x.targetId).sort()).toEqual(
      [A.userId, A.managerId].sort(),
    );

    // past-date read: yesterday is unchanged; today shows the new territory
    const yesterday = (await get(`/admin/employees/${A.userId}/as-of?date=${shift(today, -1)}`).expect(200)).body.data;
    const now = (await get(`/admin/employees/${A.userId}/as-of?date=${today}`).expect(200)).body.data;
    expect(yesterday.territories).toEqual(
      expect.arrayContaining([expect.objectContaining({ nodeId: before.territories[0]?.nodeId ?? T.city })]),
    );
    expect(now.territories.map((t: { nodeId: string }) => t.nodeId)).toEqual([T.state]);

    // the phone: beat and customers leave the field user's data set (tombstones, nothing lost server-side)
    expect((await pull('beats')).find((c) => c.id === beat.id)).toMatchObject({ deleted: true });
    const cs = await pull('customers');
    for (const cid of custs) expect(cs.find((c) => c.id === cid)?.deleted ?? true).toBe(true);
    expect(await h.owner.customer.count({ where: { id: { in: custs }, assignedUserId: A.managerId } })).toBe(2);
  });

  it('M.2 rows for Phase 7 routes: phone tokens refused on admin routes; other organization ids never resolve', async () => {
    const cid = A.customerIds[3]!;
    const beat = (await send('post', '/admin/beats', { name: 'Iso beat', reason: 'x' }).expect(200)).body.data as {
      id: string;
    };
    const adminRoutes = [
      '/admin/customers',
      `/admin/customers/${cid}`,
      '/admin/beats',
      `/admin/beats/${beat.id}`,
      `/admin/users/names?ids=${A.userId}`,
      `/admin/employees/${A.userId}/history`,
      '/admin/org-settings',
      '/admin/teams',
    ];
    for (const p of adminRoutes) {
      const r = await get(p, field);
      expect([p, r.status]).toEqual([p, 403]);
    }
    // tenant B admin: A's ids are not found (RLS + app checks), lists never show A's rows
    for (const p of [
      `/admin/customers/${cid}`,
      `/admin/customers/${cid}/360`,
      `/admin/beats/${beat.id}`,
      `/admin/employees/${A.userId}/history`,
      `/admin/employees/${A.userId}/as-of?date=${today}`,
    ]) {
      const r = await get(p, adminB);
      expect([p, r.status]).toEqual([p, 404]);
    }
    const bl = (await get('/admin/customers?pageSize=200', adminB).expect(200)).body.data as { id: string }[];
    expect(bl.map((c) => c.id)).not.toContain(cid);
    expect((await get(`/admin/users/names?ids=${A.userId}`, adminB).expect(200)).body.data).toEqual([]);
    await send('patch', `/admin/customers/${cid}`, { name: 'Hijack', version: 1, reason: 'x' }, adminB).expect(404);
    await send(
      'post',
      `/admin/beats/${beat.id}/assignments`,
      { kind: 'USER', targetId: B.userId, effectiveFrom: today, version: 1, reason: 'x' },
      adminB,
    ).expect(404);
    expect((await h.owner.customer.findUnique({ where: { id: cid } }))!.name).not.toBe('Hijack');
  });
});
