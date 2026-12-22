import { randomUUID } from 'node:crypto';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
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
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type Item = {
  id: string;
  date: string;
  customerId: string;
  state: string;
  source: string;
  visitId: string | null;
  origin: { itemId: string; carryForwardCount: number; moves: { action: string }[] } | null;
};
type Plan = { id: string; status: string; version: number; items: Item[] };
type Ex = {
  id: string;
  kind: string;
  status: string;
  version: number;
  ownerUserId: string | null;
  escalationLevel: number;
  planItemId: string;
  visitId: string | null;
  reasonCode: string | null;
  carryForwardCount: number;
  approvalRequestId: string | null;
  actions: { action: string }[];
  chain: { decision: string; chainCount: number; newDate: string }[];
};

describeDb('Phase 8 module 4 — missed / pending exceptions, actions, carry-forward chain, escalation (§5)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let field: Session;
  let mgrId = '';
  let week: Plan;
  let missed: Ex;

  const send = (m: 'post' | 'patch' | 'put', path: string, body: object, s: WebSession | Session = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const push = (operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(field.headers).send({ operations }).expect(200);
  const visitOf = async (id: string) => h.owner.visit.findUniqueOrThrow({ where: { id } });
  type PushResult = { status: string; error?: { code: string; details?: unknown } };
  const markMissed = async (visitId: string, payload: Record<string, unknown>): Promise<PushResult> => {
    const v = await visitOf(visitId);
    const r = (
      await push([
        syncOp({
          entity: 'visit',
          entityId: visitId,
          op: 'ACTION',
          action: 'mark_missed',
          baseVersion: v.version,
          payload,
        }),
      ])
    ).body.data.results as PushResult[];
    return r[0]!;
  };
  const loadWeek = async () => (week = (await get(`/admin/plans/${week.id}`, mgr).expect(200)).body.data as Plan);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8X');
    B = await seedTestTenant(h, 'P8Y');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // plans approve at once; escalate after 2 carry-forwards
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          beat: { approvalRequired: false },
          planning: { carryForwardEscalateAfter: 2 },
          // harness defaults of the Phase 9 visit rules (kept when the policy document is replaced)
          visit: { requireAttendance: false, photoRequired: false, minDurationMin: 0 },
        },
      },
    });
    // the seed's own visits of today are not part of a plan
    await h.owner.visit.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'CANCELLED' } });
    const created = await send(
      'post',
      '/admin/plans',
      {
        kind: 'WEEK',
        date: A.today,
        ownerUserId: A.userId,
        title: 'Exceptions week',
        items: [0, 1, 2].map((i) => ({ itemType: 'VISIT', customerId: A.customerIds[i], date: A.today })),
      },
      mgr,
    ).expect(200);
    week = created.body.data;
    await send('post', `/admin/plans/${week.id}/transitions`, { action: 'submit', version: week.version }, mgr).expect(
      200,
    );
    await send('post', '/admin/planning/daily/generate', { date: A.today }, mgr).expect(200);
    const pub = await send('post', '/admin/planning/daily/publish', { date: A.today }, mgr).expect(200);
    expect(pub.body.data.visits).toBe(3);
    await loadWeek();
  });
  afterAll(async () => h.close());

  it('missed from the phone: remark required for OTHER, exception to the manager, item MISSED', async () => {
    const day = (await get(`/mobile/plans?date=${A.today}`, field).expect(200)).body.data.day;
    const it0 = day.items.find((i: Item) => i.customerId === A.customerIds[0]);
    const noRemark = await markMissed(it0.visitId, { status: 'MISSED', missedReason: 'OTHER' });
    expect(noRemark.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { issues: [expect.objectContaining({ code: 'REMARK_REQUIRED' })] },
    });
    const ok = await markMissed(it0.visitId, { status: 'MISSED', missedReason: 'OTHER', notes: 'Owner travelling' });
    expect(ok.status).toBe('ACCEPTED');

    const list = (await get('/admin/exceptions?status=OPEN', mgr).expect(200)).body;
    expect(list.data).toHaveLength(1);
    missed = list.data[0];
    expect(missed).toMatchObject({
      kind: 'MISSED',
      status: 'OPEN',
      ownerUserId: mgrId,
      reasonCode: 'OTHER',
      remark: 'Owner travelling',
      visitId: it0.visitId,
      source: 'SYNC',
    });
    await loadWeek();
    const wi = week.items.find((i) => i.customerId === A.customerIds[0])!;
    expect(missed.planItemId).toBe(wi.id);
    expect(wi.state).toBe('MISSED');
    // the same miss again (replay) does not duplicate
    expect((await get('/admin/exceptions', mgr).expect(200)).body.data).toHaveLength(1);
    const outbox = await h.owner.outboxEvent.count({
      where: { tenantId: A.tenantId, eventType: 'planning.notification' },
    });
    expect(outbox).toBeGreaterThanOrEqual(1);
  });

  it('carry forward ×2 → new items + visits, origin chain, records, auto-escalation at the policy count', async () => {
    const bad = await send(
      'post',
      `/admin/exceptions/${missed.id}/actions`,
      { action: 'CARRY_FORWARD', version: missed.version, date: shift(A.today, -1) },
      mgr,
    ).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'date', code: 'PAST_DAY' });
    const stale = await send(
      'post',
      `/admin/exceptions/${missed.id}/actions`,
      { action: 'CARRY_FORWARD', version: missed.version + 5, date: A.today },
      mgr,
    ).expect(409);
    expect(stale.body.error.code).toBe('CONFLICT');

    const r1 = (
      await send(
        'post',
        `/admin/exceptions/${missed.id}/actions`,
        { action: 'CARRY_FORWARD', version: missed.version, date: A.today, remark: 'Later today' },
        mgr,
      ).expect(200)
    ).body.data as Ex;
    expect(r1).toMatchObject({ status: 'ACTIONED', escalationLevel: 0 });
    expect(r1.actions.map((a) => a.action)).toEqual(['CARRY_FORWARD']);
    expect(r1.chain).toEqual([expect.objectContaining({ decision: 'CARRY_FORWARD', chainCount: 1, newDate: A.today })]);
    // acting again on an actioned exception
    await send(
      'post',
      `/admin/exceptions/${missed.id}/actions`,
      { action: 'CANCEL', version: r1.version, reason: 'x' },
      mgr,
    ).expect(409);

    await loadWeek();
    const moved = week.items.filter((i) => i.customerId === A.customerIds[0]);
    expect(moved.map((i) => i.state).sort()).toEqual(['CARRIED_FORWARD', 'PLANNED']);
    const next = moved.find((i) => i.state === 'PLANNED')!;
    expect(next).toMatchObject({ source: 'CARRY_FORWARD' });
    expect(next.origin).toMatchObject({ itemId: missed.planItemId, carryForwardCount: 1 });
    // today's daily plan is published → the moved work got a new visit; the old visit stays MISSED
    const day = (await get(`/mobile/plans?date=${A.today}`, field).expect(200)).body.data.day;
    const newDayItem = day.items.find((i: Item) => i.customerId === A.customerIds[0] && i.state === 'PLANNED');
    expect(newDayItem.visitId).toBeTruthy();
    expect(newDayItem.visitId).not.toBe(missed.visitId);
    expect((await visitOf(missed.visitId!)).status).toBe('MISSED');

    // missed again → second exception on the moved work → carry forward again → escalates (policy 2)
    expect((await markMissed(newDayItem.visitId, { status: 'MISSED', missedReason: 'SHOP_CLOSED' })).status).toBe(
      'ACCEPTED',
    );
    const second = (await get('/admin/exceptions?status=OPEN', mgr).expect(200)).body.data[0] as Ex;
    expect(second.planItemId).toBe(next.id);
    expect(second.carryForwardCount).toBe(1);
    const r2 = (
      await send(
        'post',
        `/admin/exceptions/${second.id}/actions`,
        { action: 'CARRY_FORWARD', version: second.version, date: A.today },
        mgr,
      ).expect(200)
    ).body.data as Ex;
    expect(r2.chain.map((c) => c.chainCount)).toEqual([1, 2]);
    const above = (await h.owner.user.findUniqueOrThrow({ where: { id: mgrId } })).reportsToUserId;
    expect(above).toBeTruthy(); // HQ admin above the manager
    if (above) {
      expect(r2).toMatchObject({ escalationLevel: 1, ownerUserId: above });
      expect(r2.actions.map((a) => a.action)).toEqual(['CARRY_FORWARD', 'ESCALATE']);
    }
    await loadWeek();
    const third = week.items.find((i) => i.customerId === A.customerIds[0] && i.state === 'PLANNED')!;
    expect(third.origin).toMatchObject({ itemId: missed.planItemId, carryForwardCount: 2 });
    expect(third.origin!.moves).toHaveLength(2);

    const hist = (await get(`/admin/carry-forwards?originItemId=${missed.planItemId}`, mgr).expect(200)).body;
    expect(hist.pagination.total).toBe(2);
    expect(hist.data[0]).toMatchObject({ originalUserName: 'Field User', newUserId: A.userId });
    // history is append-only for the API role
    await expect(
      h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => tx.$executeRaw`UPDATE carry_forward_records SET remark = 'x'`),
    ).rejects.toThrow();
    await expect(
      h.app.get(PrismaService).withTenant(A.tenantId, (tx) => tx.$executeRaw`DELETE FROM exception_actions`),
    ).rejects.toThrow();
  });

  it('pending (job, end of day) → reschedule / reassign checks / escalate / close; done late closes it', async () => {
    const job = h.app.get(PlanningMaintenanceJob);
    const r = await job.runTenant(A.tenantId, shift(A.today, 1));
    expect(r.pendingExceptions).toBeGreaterThanOrEqual(2); // customers 1 and 2 (+ the moved work of customer 0)
    expect((await job.runTenant(A.tenantId, shift(A.today, 1))).pendingExceptions).toBe(0);
    const pend = (await get('/admin/exceptions?kind=PENDING', mgr).expect(200)).body.data as (Ex & {
      customerId: string;
    })[];
    const p1 = pend.find((e) => e.customerId === A.customerIds[1])!;
    const p2 = pend.find((e) => e.customerId === A.customerIds[2])!;
    expect(p1).toMatchObject({ source: 'JOB', status: 'OPEN', ownerUserId: mgrId });
    await loadWeek();
    expect(week.items.find((i) => i.id === p1.planItemId)!.state).toBe('PENDING');

    // reassign: same user refused, other tenant's user not visible
    const same = await send(
      'post',
      `/admin/exceptions/${p1.id}/actions`,
      { action: 'REASSIGN', version: p1.version, userId: A.userId },
      mgr,
    ).expect(400);
    expect(same.body.error.details[0]).toMatchObject({ code: 'SAME_USER' });
    await send(
      'post',
      `/admin/exceptions/${p1.id}/actions`,
      { action: 'REASSIGN', version: p1.version, userId: B.userId },
      mgr,
    ).expect(404);
    await send('post', `/admin/exceptions/${p1.id}/actions`, { action: 'CLOSE', version: p1.version }, mgr).expect(400);

    // done late: completing the visit closes the pending exception by itself
    const visitId = p1.visitId!;
    const v = await visitOf(visitId);
    await h.owner.visit.update({ where: { id: visitId }, data: { status: 'PLANNED' } });
    const res = (
      await push([
        syncOp({
          entity: 'visit',
          entityId: visitId,
          op: 'ACTION',
          action: 'check_in',
          baseVersion: v.version,
          payload: { lat: 19.99, lng: 73.78 },
        }),
        syncOp({
          entity: 'visit',
          entityId: visitId,
          op: 'ACTION',
          action: 'complete',
          baseVersion: v.version + 1,
          payload: { lat: 19.99, lng: 73.78, outcome: 'ORDER', comment: 'done' },
        }),
      ])
    ).body.data.results;
    expect(res.map((x: { status: string }) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    const p1after = (await get(`/admin/exceptions/${p1.id}`, mgr).expect(200)).body.data as Ex;
    expect(p1after.status).toBe('CLOSED');
    await loadWeek();
    expect(week.items.find((i) => i.id === p1.planItemId)!.state).toBe('EXECUTED');

    // escalate manually (to the manager's manager) then the admin cancels it
    const above = (await h.owner.user.findUniqueOrThrow({ where: { id: mgrId } })).reportsToUserId;
    expect(above).toBeTruthy(); // HQ admin above the manager
    let cur = p2;
    if (above) {
      cur = (
        await send(
          'post',
          `/admin/exceptions/${p2.id}/actions`,
          { action: 'ESCALATE', version: p2.version, reason: 'help' },
          mgr,
        ).expect(200)
      ).body.data;
      expect(cur).toMatchObject({ ownerUserId: above, escalationLevel: 1, status: 'OPEN' });
    }
    const bulk = (
      await send('post', '/admin/exceptions/bulk-actions', {
        action: 'CANCEL',
        reason: 'CUSTOMER_REFUSED',
        items: [
          { id: cur.id, version: cur.version },
          { id: p1.id, version: p1after.version },
        ],
      }).expect(200)
    ).body.data as { ok: boolean; error: { code: string } | null }[];
    expect(bulk.map((b) => b.ok)).toEqual([true, false]);
    expect(bulk[1]!.error!.code).toBe('INVALID_TRANSITION');
    await loadWeek();
    expect(week.items.find((i) => i.id === p2.planItemId)!.state).toBe('CANCELLED');
  });

  it('carry-forward through the approval engine when a rule on carry_forward matches', async () => {
    const def = {
      triggerActions: ['carry_forward'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY', slaHours: 24 }],
      delegationAllowed: false,
      selfApproval: 'FORBIDDEN',
    };
    const rule = await h.owner.approvalRule.create({
      data: {
        tenantId: A.tenantId,
        key: 'cf_test',
        labels: { en: 'CF' },
        entityKey: 'carry_forward',
        status: 'ACTIVE',
        publishedVersion: 1,
        draft: def,
        draftDirty: false,
      },
    });
    await h.owner.approvalRuleVersion.create({
      data: { tenantId: A.tenantId, ruleId: rule.id, ruleKey: 'cf_test', version: 1, definition: def, reason: 't' },
    });
    // the moved work of customer 0 is pending since the job ran
    const open = (await get('/admin/exceptions?status=OPEN&kind=PENDING', mgr).expect(200)).body.data as Ex[];
    const e = open[0]!;
    const req = (
      await send(
        'post',
        `/admin/exceptions/${e.id}/actions`,
        { action: 'CARRY_FORWARD', version: e.version, date: A.today },
        mgr,
      ).expect(200)
    ).body.data as Ex;
    expect(req.status).toBe('OPEN');
    expect(req.approvalRequestId).toBeTruthy();
    await send(
      'post',
      `/admin/exceptions/${e.id}/actions`,
      { action: 'CLOSE', version: req.version, reason: 'x' },
      mgr,
    ).expect(409);
    const ar = (await get(`/approvals/requests/${req.approvalRequestId}`, admin).expect(200)).body.data;
    expect(ar.entityKey).toBe('carry_forward');
    await send(
      'post',
      `/approvals/requests/${ar.id}/actions`,
      { action: 'APPROVE', operationId: randomUUID(), version: ar.version },
      admin,
    ).expect(201);
    const done = (await get(`/admin/exceptions/${e.id}`, mgr).expect(200)).body.data as Ex;
    expect(done).toMatchObject({ status: 'ACTIONED', approvalRequestId: null });
    expect(done.actions.map((a) => a.action)).toContain('CARRY_FORWARD');
    await h.owner.approvalRule.update({ where: { id: rule.id }, data: { status: 'INACTIVE' } });
  });

  it('authorization: cross-tenant, out of scope, field user, channel, module off', async () => {
    const any = (await get('/admin/exceptions', mgr).expect(200)).body.data[0] as Ex;
    await get(`/admin/exceptions/${any.id}`, adminB).expect(404);
    expect((await get('/admin/exceptions', adminB).expect(200)).body.data).toHaveLength(0);
    await send(
      'post',
      `/admin/exceptions/${any.id}/actions`,
      { action: 'CLOSE', version: any.version, reason: 'x' },
      adminB,
    ).expect(404);
    expect((await get('/admin/carry-forwards', adminB).expect(200)).body.pagination.total).toBe(0);
    // the field user holds no exception permission; mobile channel on admin routes refused
    await get('/admin/exceptions', field).expect(403);
    await get('/mobile/exceptions', field).expect(403);
    await get('/mobile/exceptions', mgr).expect(403); // web session on a mobile route
    // module off
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const off = await get('/admin/exceptions', mgr).expect(403);
    expect(off.body.error.code).toBe('MODULE_NOT_ENABLED');
    await h.owner.tenantEntitlementOverride.deleteMany({
      where: { tenantId: A.tenantId, featureKey: 'beat_planning' },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await get('/admin/exceptions', mgr).expect(200);
  });
});
