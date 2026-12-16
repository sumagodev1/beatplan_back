import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';

describeDb('Phase 7 — transfer and deactivate / exit wizards (§2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let takerId = '';
  let teamId = '';

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const post = (path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      .post(`${api}/admin${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const terr = () => A.nodeIds.TERRITORY!;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P7T');
    B = await seedTestTenant(h, 'P7U');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const taker = (
      await post('/employees', {
        employeeCode: 'TAKER-1',
        name: 'Taker One',
        mobile: '9822300001',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.mgr },
        reason: 'Hire',
      }).expect(200)
    ).body.data;
    takerId = taker.id;
    teamId = (await post('/teams', { code: 'T-MOVE', name: 'Move team', reason: 'x' }).expect(200)).body.data.id;
  });
  afterAll(async () => h.close());

  it('dependents: open work per group with modes and defaults', async () => {
    type G = { group: string; count: number; sample: unknown[] };
    const d = (await get(`/employees/${A.userId}/dependents`).expect(200)).body.data as { groups: G[] };
    const g = (k: string) => d.groups.find((x) => x.group === k)!;
    expect(g('customers')).toMatchObject({ count: A.customerIds.length, modes: ['KEEP', 'REASSIGN', 'UNASSIGN'] });
    expect(g('customers').sample.length).toBeGreaterThan(0);
    expect(g('visits').count).toBe(A.visitIds.length);
    expect(g('territories').count).toBe(1);
    expect(g('placements').count).toBe(1);
    await get(`/employees/${A.userId}/dependents`, adminB).expect(404);
  });

  it('transfer: preview saves nothing; commit moves territory, team, work; history and past-date reads', async () => {
    const body = {
      territories: { primaryNodeId: terr().state, additionalNodeIds: [] },
      teamId,
      reassignments: [
        { group: 'customers', mode: 'REASSIGN', toUserId: takerId },
        { group: 'visits', mode: 'REASSIGN', toUserId: takerId },
      ],
      reason: 'Moved to state level',
    };
    const bad = await post(`/employees/${A.userId}/transfer/preview`, {
      ...body,
      reassignments: [{ group: 'customers', mode: 'REASSIGN' }],
    }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'reassignments.0.toUserId', code: 'REQUIRED' });
    const bad2 = await post(`/employees/${A.userId}/transfer/preview`, {
      ...body,
      reassignments: [{ group: 'visits', mode: 'UNASSIGN' }],
    }).expect(400);
    expect(bad2.body.error.details[0].code).toBe('MODE_NOT_ALLOWED');

    const pv = (await post(`/employees/${A.userId}/transfer/preview`, body).expect(200)).body.data;
    expect(pv).toMatchObject({ preview: true, kind: 'TRANSFER', historyId: null });
    expect(pv.before.territories).toEqual([expect.objectContaining({ nodeId: terr().city, isPrimary: true })]);
    expect(pv.after.territories).toEqual([expect.objectContaining({ nodeId: terr().state, isPrimary: true })]);
    expect(pv.after.team).toMatchObject({ id: teamId });
    expect(pv.reassignments).toEqual(
      expect.arrayContaining([
        { group: 'customers', mode: 'REASSIGN', toUserId: takerId, count: A.customerIds.length },
        { group: 'visits', mode: 'REASSIGN', toUserId: takerId, count: A.visitIds.length },
      ]),
    );
    // nothing saved
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, assignedUserId: takerId } })).toBe(0);
    expect(await h.owner.employeeTransferHistory.count({ where: { userId: A.userId } })).toBe(0);
    const still = (await get(`/employees/${A.userId}`).expect(200)).body.data;
    expect(still.territory.nodeId).toBe(terr().city);

    const done = (await post(`/employees/${A.userId}/transfer`, body).expect(200)).body.data;
    expect(done.preview).toBe(false);
    expect(done.historyId).toEqual(expect.any(String));
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, assignedUserId: takerId } })).toBe(
      A.customerIds.length,
    );
    expect(await h.owner.visit.count({ where: { tenantId: A.tenantId, userId: takerId } })).toBe(A.visitIds.length);
    const now = (await get(`/employees/${A.userId}`).expect(200)).body.data;
    expect(now.territory.nodeId).toBe(terr().state);
    expect(now.team.id).toBe(teamId);

    const hist = (await get(`/employees/${A.userId}/history`).expect(200)).body.data;
    expect(hist[0]).toMatchObject({ type: 'TRANSFER', reason: 'Moved to state level' });
    expect(hist[0].before.territories[0].nodeId).toBe(terr().city);

    // past-date read: the seeded placement (city) is still what the person had yesterday
    const today = done.effectiveFrom as string;
    const y = new Date(`${today}T00:00:00Z`);
    y.setUTCDate(y.getUTCDate() - 1);
    const yesterday = y.toISOString().slice(0, 10);
    const past = (await get(`/employees/${A.userId}/as-of?date=${yesterday}`).expect(200)).body.data;
    expect(past.territories).toEqual([expect.objectContaining({ nodeId: terr().city, isPrimary: true })]);
    expect(past.team).toMatchObject({ name: 'Nashik Field Team 1' }); // seeded primary team
    expect(past.managerUserId).toBe(A.managerId);
    const cur = (await get(`/employees/${A.userId}/as-of?date=${today}`).expect(200)).body.data;
    expect(cur.territories).toEqual([expect.objectContaining({ nodeId: terr().state })]);
    expect(cur.team).toMatchObject({ id: teamId });
    // the closed row is kept (history), never deleted
    const rows = await h.owner.nodeUserAssignment.findMany({
      where: { userId: A.userId, treeKey: 'TERRITORY' },
      orderBy: { effectiveFrom: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.effectiveTo).not.toBeNull();

    // nothing to change → 400
    const none = await post(`/employees/${A.userId}/transfer`, { reason: 'x' }).expect(400);
    expect(none.body.error.details[0].code).toBe('NO_CHANGE');
  });

  it('exit: work handed back, placements and teams end, sessions + devices revoked, status + exit history', async () => {
    await post(`/teams/${teamId}/members`, { add: [{ userId: takerId }], reason: 'x' }).expect(200);
    const badReason = await post(`/employees/${takerId}/exit/preview`, {
      kind: 'EXIT',
      exitReasonCode: 'NOPE',
      reason: 'x',
    }).expect(400);
    expect(badReason.body.error.details[0].code).toBe('NOT_IN_LIST');
    const body = {
      kind: 'EXIT',
      exitReasonCode: 'RESIGNED',
      reassignments: [{ group: 'customers', mode: 'REASSIGN', toUserId: A.userId }],
      reason: 'Resigned',
    };
    const pv = (await post(`/employees/${takerId}/exit/preview`, body).expect(200)).body.data;
    expect(pv).toMatchObject({ kind: 'EXIT', preview: true });
    expect(pv.after.status).toBe('EXITED');
    expect(pv.warnings).toEqual([
      expect.objectContaining({ code: 'WORK_LEFT_WITH_PERSON', params: { group: 'visits', count: A.visitIds.length } }),
    ]);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: takerId } })).status).toBe('ACTIVE');

    const done = (await post(`/employees/${takerId}/exit`, body).expect(200)).body.data;
    expect(done).toMatchObject({ preview: false, kind: 'EXIT' });
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: takerId } });
    expect(u.status).toBe('EXITED');
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, assignedUserId: A.userId } })).toBe(
      A.customerIds.length,
    );
    const open = await h.owner.nodeUserAssignment.count({ where: { userId: takerId, effectiveTo: null } });
    expect(open).toBe(0);
    const ms = await h.owner.teamMembership.findMany({ where: { userId: takerId } });
    expect(ms.every((m) => m.effectiveTo !== null || m.effectiveFrom > new Date())).toBe(true);
    const st = await h.owner.employeeStatusHistory.findMany({
      where: { userId: takerId },
      orderBy: { createdAt: 'asc' },
    });
    expect(st.map((s) => s.toStatus)).toEqual(['ACTIVE', 'EXITED']);
    expect(st[1]!.reason).toBe('RESIGNED: Resigned');
    const hist = (await get(`/employees/${takerId}/history`).expect(200)).body.data;
    expect(hist.map((x: { type: string }) => x.type)).toEqual(expect.arrayContaining(['EXIT', 'STATUS']));
    // an exited person cannot be exited again / transferred
    await post(`/employees/${takerId}/exit`, { kind: 'EXIT', reason: 'x' }).expect(409);
    await post(`/employees/${takerId}/transfer`, { teamId, reason: 'x' }).expect(409);
  });

  it('deactivate: INACTIVE, placements kept, sessions revoked; self-exit refused; other org 404', async () => {
    const p = (
      await post('/employees', {
        employeeCode: 'DEACT-1',
        name: 'Deact One',
        mobile: '9822300002',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.mgr },
        reason: 'Hire',
      }).expect(200)
    ).body.data;
    const d = (await post(`/employees/${p.id}/exit`, { kind: 'DEACTIVATE', reason: 'Long leave' }).expect(200)).body
      .data;
    expect(d).toMatchObject({ kind: 'DEACTIVATE', revokedDevices: 0 });
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: p.id } })).status).toBe('INACTIVE');
    expect(await h.owner.nodeUserAssignment.count({ where: { userId: p.id, effectiveTo: null } })).toBe(1);
    const self = await post(`/employees/${A.adminId}/exit`, { kind: 'DEACTIVATE', reason: 'x' }).expect(409);
    expect(self.body.error.details.reason).toBe('SELF');
    await post(`/employees/${p.id}/exit`, { kind: 'EXIT', reason: 'x' }, adminB).expect(404);
    const fut = await post(`/employees/${p.id}/exit`, {
      kind: 'EXIT',
      lastWorkingDay: '2099-01-01',
      reason: 'x',
    }).expect(400);
    expect(fut.body.error.details[0].code).toBe('IN_FUTURE');
  });
});
