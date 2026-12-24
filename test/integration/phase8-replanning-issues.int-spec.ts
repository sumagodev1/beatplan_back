import { randomUUID } from 'node:crypto';
import { IssuesService } from '../../src/planning/issues.service.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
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
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
type Item = { id: string; date: string; customerId: string; state: string; userId: string; source: string };
type Plan = { id: string; version: number; items: Item[] };
type Ex = { id: string; kind: string; status: string; version: number; customerId: string; planItemId: string };
type Issue = {
  id: string;
  title: string;
  status: string;
  statusCategory: string;
  version: number;
  owner: { id: string; name: string } | null;
  raisedBy: { id: string; name: string } | null;
  escalationLevel: number;
  commentCount: number;
  actions: { action: string }[];
  comments: { kind: string; body: string; author: { id: string } | null }[];
};

describeDb('Phase 8 module 5 — absence replanning, present-no-visit, issues + SLA (§5.4 / §5.5)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let field: Session;
  let mgrId = '';
  let mateId = '';
  let day1 = '';

  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession | Session = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8R');
    B = await seedTestTenant(h, 'P8S');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: { beat: { approvalRequired: false }, planning: { maxVisitsPerDay: 3, issueSlaHours: 4 } },
      },
    });
    // a teammate under the same manager
    mateId = (
      await send('post', '/admin/employees', {
        employeeCode: 'MATE-1',
        name: 'Team Mate',
        mobile: '9822300071',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: A.nodeIds.ORG_REPORTING!.team },
        reason: 'Hire',
      }).expect(200)
    ).body.data.id;
    // field user: 3 visits on day1 (tomorrow) in a weekly plan; teammate: 1 visit that day
    day1 = shift(A.today, 1);
    const mk = async (owner: string, visits: [number, string][]) => {
      const p = (
        await send(
          'post',
          '/admin/plans',
          {
            kind: 'WEEK',
            date: visits[0]![1],
            ownerUserId: owner,
            items: visits.map(([i, date]) => ({ itemType: 'VISIT', customerId: A.customerIds[i], date })),
          },
          mgr,
        ).expect(200)
      ).body.data as Plan;
      await send('post', `/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr).expect(200);
      return p;
    };
    const dow = new Date(`${A.today}T00:00:00Z`).getUTCDay() || 7;
    const sameWeek = dow < 7;
    // the teammate may plan any customer of the field user (customer scope of the manager)
    await mk(A.userId, [
      [0, day1],
      [1, day1],
      [2, day1],
    ]);
    await h.owner.customer.updateMany({
      where: { id: A.customerIds[5] },
      data: { assignedUserId: mateId },
    });
    // teammate: one visit today (present-no-visit) and one on day1 (availability)
    if (sameWeek)
      await mk(mateId, [
        [5, A.today],
        [5, day1],
      ]);
    else {
      await mk(mateId, [[5, A.today]]);
      await mk(mateId, [[5, day1]]);
    }
  });
  afterAll(async () => h.close());

  it('absence → ABSENCE exceptions, availability, suggestions, bulk reassign, generation skips the days', async () => {
    const bad = await send(
      'post',
      '/admin/replanning-events',
      { userId: A.userId, fromDate: day1, toDate: A.today },
      mgr,
    ).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'toDate', code: 'BEFORE_START' });
    await send('post', '/admin/replanning-events', { userId: B.userId, fromDate: day1, toDate: day1 }, mgr).expect(404);
    const ev = (
      await send(
        'post',
        '/admin/replanning-events',
        { userId: A.userId, fromDate: day1, toDate: day1, reason: 'Sick', remark: 'Fever' },
        mgr,
      ).expect(200)
    ).body.data;
    expect(ev).toMatchObject({ status: 'OPEN', affectedCount: 3, openCount: 3, trigger: 'MANUAL', ownerUserId: mgrId });
    expect(ev.affected.map((e: Ex) => e.kind)).toEqual(['ABSENCE', 'ABSENCE', 'ABSENCE']);
    const mate = ev.availability.find((a: { userId: string }) => a.userId === mateId);
    expect(mate.days.find((d: { date: string }) => d.date === day1)).toMatchObject({
      planned: 1,
      capacity: 3,
      free: 2,
      available: true,
    });
    expect(ev.suggestions.length).toBeGreaterThanOrEqual(1);
    expect(ev.suggestions[0]).toMatchObject({ userId: mateId, date: day1 });
    // Phase 10 (simulator M5): each suggestion names the outlet of its exception
    for (const sg of ev.suggestions as {
      exceptionId: string;
      customerName: string | null;
      customerId: string | null;
    }[]) {
      const ex = (ev.affected as { id: string; customerId: string | null; customerName: string | null }[]).find(
        (a) => a.id === sg.exceptionId,
      )!;
      expect(sg).toMatchObject({ customerId: ex.customerId, customerName: ex.customerName });
      expect(sg.customerName).toEqual(expect.any(String));
    }
    await send('post', '/admin/replanning-events', { userId: A.userId, fromDate: day1, toDate: day1 }, mgr).expect(409);
    // the absent employee was told
    expect(
      await h.owner.outboxEvent.count({
        where: {
          tenantId: A.tenantId,
          eventType: 'planning.notification',
          payload: { path: ['template'], equals: 'planning.absence_replanning' },
        },
      }),
    ).toBe(1);

    // bulk reassign two to the teammate: capacity 3 → the second fails (CAPACITY_EXCEEDED), others go on
    const items = (ev.affected as Ex[]).map((e) => ({ id: e.id, version: e.version }));
    const bulk = (
      await send(
        'post',
        '/admin/exceptions/bulk-actions',
        { action: 'REASSIGN', userId: mateId, date: day1, items },
        mgr,
      ).expect(200)
    ).body.data as { ok: boolean; error: { code: string; details: unknown } | null }[];
    expect(bulk.map((b) => b.ok)).toEqual([true, true, false]);
    expect(JSON.stringify(bulk[2]!.error)).toContain('CAPACITY_EXCEEDED');
    const plans = (await get(`/admin/plans?kind=WEEK&ownerUserId=${mateId}`, mgr).expect(200)).body.data as {
      id: string;
    }[];
    const matePlan = (await get(`/admin/plans/${plans[0]!.id}`, mgr).expect(200)).body.data as Plan;
    expect(matePlan.items.filter((i) => i.source === 'REASSIGNED')).toHaveLength(2);
    // the third goes to another day of the absent employee
    const third = ev.affected[2] as Ex;
    const after = (await get(`/admin/replanning-events/${ev.id}`, mgr).expect(200)).body.data;
    expect(after.openCount).toBe(1);
    const t3 = after.affected.find((e: Ex) => e.id === third.id);
    await send(
      'post',
      `/admin/exceptions/${third.id}/actions`,
      { action: 'RESCHEDULE', version: t3.version, date: shift(day1, 7) },
      mgr,
    ).expect(200);
    const closed = (
      await send(
        'post',
        `/admin/replanning-events/${ev.id}/transitions`,
        { action: 'close', version: after.version },
        mgr,
      ).expect(200)
    ).body.data;
    expect(closed).toMatchObject({ status: 'DONE', openCount: 0 });

    // generation calendar: the absent day is not a working day for the employee (ABSENCE), still for the teammate
    const gen = h.app.get(PlanGenerationService);
    const prisma = h.app.get(PrismaService);
    const cal = await prisma.withTenant(A.tenantId, (tx) => gen.calendarOf(tx, A.tenantId, A.userId, day1, day1));
    expect(cal.nonWorking).toEqual([{ date: day1, reason: 'ABSENCE' }]);
    const mateCal = await prisma.withTenant(A.tenantId, (tx) => gen.calendarOf(tx, A.tenantId, mateId, day1, day1));
    expect(mateCal.nonWorking.some((n) => n.reason === 'ABSENCE')).toBe(false);
  });

  it('present-no-visit: checked in, published day, no visit by the cut-off → one exception', async () => {
    const pns = h.app.get(PlanningMaintenanceJob);
    // today: the teammate's daily plan is published with one planned visit; attendance in, no visit started
    await send('post', '/admin/planning/daily/generate', { date: A.today, ownerUserIds: [mateId] }, mgr).expect(200);
    await send('post', '/admin/planning/daily/publish', { date: A.today, ownerUserIds: [mateId] }, mgr).expect(200);
    await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: A.tenantId,
        userId: mateId,
        date: new Date(`${A.today}T00:00:00Z`),
        checkInAt: new Date(),
      },
    });
    expect((await pns.runTenant(A.tenantId, A.today, '09:00')).presentNoVisit).toBe(0); // before 14:00
    expect((await pns.runTenant(A.tenantId, A.today, '14:30')).presentNoVisit).toBe(1);
    expect((await pns.runTenant(A.tenantId, A.today, '15:00')).presentNoVisit).toBe(0);
    const list = (await get(`/admin/exceptions?kind=PRESENT_NO_VISIT&userId=${mateId}`, mgr).expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'OPEN', ownerUserId: mgrId, source: 'JOB', planItemId: null });
  });

  it('issues: field user raises on the phone → manager replies / resolves → field closes; thread append-only', async () => {
    const created = (
      await send(
        'post',
        '/mobile/issues',
        {
          title: 'Outlet asks for credit',
          description: 'Needs approval',
          typeCode: 'CUSTOMER_ISSUE',
          operationId: randomUUID(),
          customerId: A.customerIds[0],
        },
        field,
      ).expect(200)
    ).body.data as Issue;
    expect(created).toMatchObject({
      status: 'OPEN',
      statusCategory: 'OPEN',
      owner: { id: mgrId },
      raisedBy: { id: A.userId },
    });
    expect(created.actions).toEqual([]); // the field user cannot start / resolve
    await send('post', '/mobile/issues', { title: 'x', typeCode: 'NOPE' }, field).expect(400);
    // replay of the same Idempotency-Key does not create a second issue
    const key = randomUUID();
    const once = await h
      .http()
      .post(`${api}/mobile/issues`)
      .set({ ...field.headers, 'Idempotency-Key': key })
      .send({ title: 'Twice' });
    const twice = await h
      .http()
      .post(`${api}/mobile/issues`)
      .set({ ...field.headers, 'Idempotency-Key': key })
      .send({ title: 'Twice' });
    expect(twice.body.data.id).toBe(once.body.data.id);

    const mine = (await get('/mobile/issues', field).expect(200)).body.data as Issue[];
    expect(mine.map((i) => i.title)).toEqual(expect.arrayContaining(['Outlet asks for credit', 'Twice']));
    const inbox = (await get('/admin/issues?mine=owned&open=true', mgr).expect(200)).body.data as Issue[];
    expect(inbox.map((i) => i.id)).toContain(created.id);

    await send('post', `/admin/issues/${created.id}/comments`, { body: 'Checking with accounts' }, mgr).expect(200);
    let d = (await get(`/admin/issues/${created.id}`, mgr).expect(200)).body.data as Issue;
    expect(d.actions.map((a) => a.action).sort()).toEqual(['resolve', 'start']);
    await send(
      'post',
      `/admin/issues/${created.id}/transitions`,
      { action: 'resolve', version: d.version },
      mgr,
    ).expect(400);
    d = (
      await send(
        'post',
        `/admin/issues/${created.id}/transitions`,
        { action: 'resolve', version: d.version, comment: 'Approved 7 days credit' },
        mgr,
      ).expect(200)
    ).body.data;
    expect(d).toMatchObject({ status: 'RESOLVED', statusCategory: 'DONE' });
    const fd = (await get(`/mobile/issues/${created.id}`, field).expect(200)).body.data as Issue;
    expect(fd.comments.map((c) => c.kind)).toEqual(['COMMENT', 'TRANSITION']);
    expect(fd.comments[1]!.body).toBe('Approved 7 days credit');
    expect(fd.actions.map((a) => a.action).sort()).toEqual(['close', 'reopen']);
    await send(
      'post',
      `/mobile/issues/${created.id}/comments`,
      { body: 'Thanks', operationId: randomUUID() },
      field,
    ).expect(200);
    const closed = (
      await send(
        'post',
        `/mobile/issues/${created.id}/transitions`,
        { action: 'close', version: fd.version + 1 },
        field,
      ).expect(200)
    ).body.data as Issue;
    expect(closed.status).toBe('CLOSED');
    await expect(
      h.app.get(PrismaService).withTenant(A.tenantId, (tx) => tx.$executeRaw`UPDATE issue_comments SET body = 'x'`),
    ).rejects.toThrow();
  });

  it('issue SLA: reminder at half time, escalation one level up when overdue; manual escalate', async () => {
    const svc = h.app.get(IssuesService);
    const i = (await send('post', '/mobile/issues', { title: 'Route blocked' }, field).expect(200)).body.data as Issue;
    const row = await h.owner.issue.findUniqueOrThrow({ where: { id: i.id } });
    const due = row.slaDueAt!.getTime();
    const prisma = h.app.get(PrismaService);
    const at = (ms: number) => prisma.withTenant(A.tenantId, (tx) => svc.slaSweep(tx, A.tenantId, new Date(ms)));
    expect(await at(due - 3 * 3_600_000)).toMatchObject({ issueReminders: 0, issueEscalations: 0 });
    expect((await at(due - 1 * 3_600_000)).issueReminders).toBeGreaterThanOrEqual(1);
    expect((await at(due - 1 * 3_600_000)).issueReminders).toBe(0);
    await h.owner.issue.update({ where: { id: i.id }, data: { slaDueAt: new Date(Date.now() - 1000) } });
    expect((await at(Date.now())).issueEscalations).toBeGreaterThanOrEqual(1);
    const up = (await get(`/admin/issues/${i.id}`, admin).expect(200)).body.data as Issue;
    const above = (await h.owner.user.findUniqueOrThrow({ where: { id: mgrId } })).reportsToUserId;
    expect(up).toMatchObject({ escalationLevel: 1, owner: { id: above } });
    expect(up.comments.map((c) => c.kind)).toEqual(['REMINDER', 'ESCALATION']);
    // at the top: manual escalation refused
    const top = await send('post', `/admin/issues/${i.id}/escalate`, { version: up.version }, admin);
    expect([409]).toContain(top.status);
  });

  it('authorization: cross-tenant, scope, channel, module off', async () => {
    const any = (await get('/admin/issues', mgr).expect(200)).body.data[0] as Issue;
    await get(`/admin/issues/${any.id}`, adminB).expect(404);
    await send('post', `/admin/issues/${any.id}/comments`, { body: 'x' }, adminB).expect(404);
    expect((await get('/admin/issues', adminB).expect(200)).body.data).toHaveLength(0);
    expect((await get('/admin/replanning-events', adminB).expect(200)).body.data).toHaveLength(0);
    const ev = (await get('/admin/replanning-events', mgr).expect(200)).body.data[0];
    await get(`/admin/replanning-events/${ev.id}`, adminB).expect(404);
    // the field user: no replanning; web routes refused on the phone channel; phone routes refused on the web
    await get('/admin/replanning-events', field).expect(403);
    await get('/admin/issues', field).expect(403);
    await get('/mobile/issues', mgr).expect(403);
    await send('post', '/admin/replanning-events', { userId: mateId, fromDate: day1, toDate: day1 }, field).expect(403);
    // an issue of someone else (manager → teammate) is not visible to the field user
    const other = (await send('post', '/admin/issues', { title: 'For mate', toUserId: mateId }, mgr).expect(200)).body
      .data as Issue;
    expect(other.owner!.id).toBe(mateId);
    await get(`/mobile/issues/${other.id}`, field).expect(404);
    await send('post', '/admin/issues', { title: 'Wrong', toUserId: B.userId }, mgr).expect(404);
    // module off
    const ent = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    try {
      expect((await get('/admin/issues', mgr).expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
      await get('/mobile/issues', field).expect(403);
      await get('/admin/replanning-events', mgr).expect(403);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    }
  });
});
