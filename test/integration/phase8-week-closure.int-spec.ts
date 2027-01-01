import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inject, vi } from 'vitest';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { PlanningMaintenanceJob } from '../../src/planning/planning-job.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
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
import { weeklyOffAfter } from '../support/weekly-off.js';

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
  origin: { itemId: string; carryForwardCount: number } | null;
};
type Plan = { id: string; status: string; version: number; items: Item[]; periodId: string };
type Figures = {
  employees: number;
  planned: number;
  completed: number;
  missed: number;
  pending: number;
  carriedForward: number;
  adherencePct: number | null;
  productivePct: number | null;
  coveragePct: number | null;
  target: number | null;
  achievementPct: number | null;
  gap: number | null;
};

describeDb('Phase 8 module 6 — week closure: pending, summary frozen, carry to next week, plans done (§6)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let mgr: WebSession;
  let adminB: WebSession;
  let field: Session;
  let week: Plan;
  let next: Plan;
  let weekEnd = '';
  let nextDay = '';

  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession | Session = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const push = (operations: unknown[]) =>
    h.http().post(`${api}/mobile/sync/push`).set(field.headers).send({ operations }).expect(200);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P8W');
    // the visits are on today and carried to the same weekday of next week: a working day on every weekday the suite runs
    await weeklyOffAfter(h, A.tenantId, A.today);
    B = await seedTestTenant(h, 'P8V');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    await h.owner.approvalRule.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'INACTIVE' } });
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: {
          beat: { approvalRequired: false },
          visit: { requireAttendance: false, photoRequired: false, minDurationMin: 0 },
        },
      },
    });
    await h.owner.visit.updateMany({ where: { tenantId: A.tenantId }, data: { status: 'CANCELLED' } });
    week = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: A.today,
          ownerUserId: A.userId,
          items: [0, 1, 2].map((i) => ({ itemType: 'VISIT', customerId: A.customerIds[i], date: A.today })),
        },
        mgr,
      ).expect(200)
    ).body.data;
    await send('post', `/admin/plans/${week.id}/transitions`, { action: 'submit', version: week.version }, mgr).expect(
      200,
    );
    await send('post', '/admin/planning/daily/generate', { date: A.today }, mgr).expect(200);
    await send('post', '/admin/planning/daily/publish', { date: A.today }, mgr).expect(200);
    const period = await h.owner.planningPeriod.findUniqueOrThrow({ where: { id: week.periodId } });
    weekEnd = period.endDate.toISOString().slice(0, 10);
    nextDay = shift(A.today, 7);
    // next week's plan already exists (draft): the carried work is added to it at closure
    next = (
      await send(
        'post',
        '/admin/plans',
        {
          kind: 'WEEK',
          date: nextDay,
          ownerUserId: A.userId,
          items: [{ itemType: 'VISIT', customerId: A.customerIds[3], date: nextDay }],
        },
        mgr,
      ).expect(200)
    ).body.data;
    // the phone: customer 0 done (productive outcome), customer 1 missed, customer 2 left planned
    const day = (await get(`/mobile/plans?date=${A.today}`, field).expect(200)).body.data.day;
    const vOf = (i: number) => day.items.find((x: Item) => x.customerId === A.customerIds[i]).visitId as string;
    const v0 = await h.owner.visit.findUniqueOrThrow({ where: { id: vOf(0) } });
    const r = (
      await push([
        syncOp({
          entity: 'visit',
          entityId: v0.id,
          op: 'ACTION',
          action: 'check_in',
          baseVersion: v0.version,
          payload: { lat: 20, lng: 73.8 },
        }),
        syncOp({
          entity: 'visit',
          entityId: v0.id,
          op: 'ACTION',
          action: 'complete',
          baseVersion: v0.version + 1,
          payload: { lat: 20, lng: 73.8, outcome: 'ORDER', comment: 'ok' },
        }),
        syncOp({
          entity: 'visit',
          entityId: vOf(1),
          op: 'ACTION',
          action: 'mark_missed',
          baseVersion: 1,
          payload: { missedReason: 'SHOP_CLOSED' },
        }),
      ])
    ).body.data.results as { status: string }[];
    expect(r.map((x) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
  });
  afterAll(async () => h.close());

  it('live preview before closure; closing a running week refused (NOT_ENDED); field user / web channel rules', async () => {
    const live = (await get(`/admin/planning/weeks/summary?date=${A.today}`, mgr).expect(200)).body.data;
    expect(live.frozen).toBe(false);
    expect(live.totals).toMatchObject({ employees: 1, planned: 3, completed: 1, missed: 1, pending: 0 });
    const bad = await send('post', '/admin/planning/weeks/close', { date: A.today }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ code: 'NOT_ENDED' });
    await send('post', '/admin/planning/weeks/close', { date: A.today }, mgr).expect(403); // managers lack period.close
    const mine = (await get(`/mobile/plans/week-summary?date=${A.today}`, field).expect(200)).body.data;
    expect(mine.employees).toHaveLength(1);
    expect(mine.employees[0]).toMatchObject({ planned: 3, completed: 1 });
  });

  it('an error inside the live preview comes out as itself, not as 25P02 of the aborted transaction', async () => {
    const log = () => readFileSync(inject('errorLog'), 'utf8').split('\n').filter(Boolean);
    const seen = log().length;
    const spy = vi
      .spyOn(PeriodFactsService.prototype, 'blockInto')
      .mockImplementationOnce(async (tx) => tx.$executeRaw`SELECT 1 / 0`);
    try {
      await get(`/admin/planning/weeks/summary?date=${A.today}`, mgr).expect(500);
    } finally {
      spy.mockRestore();
    }
    // what the server logged (the test's own name is left out: it names 25P02)
    const mine = log()
      .slice(seen)
      .map((l) => {
        const { message, code, cause } = JSON.parse(l) as { message: string; code?: string; cause?: object };
        return JSON.stringify({ message, code, cause });
      });
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.join()).toContain('division by zero');
    expect(mine.join()).not.toContain('25P02');
    expect(mine.join()).not.toContain('current transaction is aborted');
    // and the next preview works again
    await get(`/admin/planning/weeks/summary?date=${A.today}`, mgr).expect(200);
  });

  it('closure (job at weekCloseTime on the last day): pending → summary frozen → carry to next week → plans done', async () => {
    const job = h.app.get(PlanningMaintenanceJob);
    const before = await job.runTenant(A.tenantId, weekEnd, '22:00');
    expect(before.weeksClosed ?? 0).toBe(0); // before 23:00 on the last day
    const r = await job.runTenant(A.tenantId, weekEnd, '23:30');
    expect(r.weeksClosed).toBe(1);
    expect((await job.runTenant(A.tenantId, weekEnd, '23:45')).weeksClosed).toBe(0);

    const list = (await get('/admin/planning/week-closures').expect(200)).body.data;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'DONE', employees: 1, carriedForward: 2, closedBy: null });
    // customer 2 became pending either in the daily job step or at closure
    expect(list[0].pendingFlagged + (before.pendingExceptions ?? 0) + (r.pendingExceptions ?? 0)).toBe(1);
    expect(list[0].totals).toMatchObject({ planned: 3, completed: 1, missed: 1, pending: 1, carried_forward: 2 });

    const s = (await get(`/admin/planning/weeks/summary?periodId=${week.periodId}`, mgr).expect(200)).body.data;
    expect(s.frozen).toBe(true);
    const t = s.totals as Figures;
    expect(t).toMatchObject({ planned: 3, completed: 1, missed: 1, pending: 1, carriedForward: 2 });
    expect(t.adherencePct).toBeCloseTo(33.33, 1);
    expect(t.productivePct).toBe(100);
    expect(s.nodes.length).toBeGreaterThanOrEqual(1);
    // frozen rows + KPI snapshots
    const snaps = await h.owner.kpiSnapshot.findMany({
      where: { tenantId: A.tenantId, periodId: week.periodId, subjectKind: 'USER', subjectId: A.userId },
    });
    expect(Object.fromEntries(snaps.map((x) => [x.kpiCode, Number(x.actualValue)]))).toMatchObject({
      planned_visits: 3,
      completed_visits: 1,
      missed_visits: 1,
      pending_visits: 1,
      carry_forward_count: 2,
    });
    await expect(
      h.app.get(PrismaService).withTenant(A.tenantId, (tx) => tx.$executeRaw`UPDATE week_summaries SET planned = 99`),
    ).rejects.toThrow();

    // next week: the two open items arrived with their origin, same weekday
    const n = (await get(`/admin/plans/${next.id}`, mgr).expect(200)).body.data as Plan;
    const carried = n.items.filter((i) => i.source === 'CARRY_FORWARD');
    expect(carried.map((i) => i.customerId).sort()).toEqual([A.customerIds[1], A.customerIds[2]].sort());
    expect(carried.every((i) => i.date === nextDay && i.origin?.carryForwardCount === 1)).toBe(true);
    const recs = (await get(`/admin/carry-forwards?userId=${A.userId}`, mgr).expect(200)).body.data as {
      toItemId: string | null;
      remark: string;
    }[];
    expect(recs.filter((x) => x.remark === 'Week closure').every((x) => x.toItemId)).toBe(true);
    // the exceptions are actioned (auto); this week's plans are done; the period is closed
    const ex = (await get('/admin/exceptions?status=OPEN', mgr).expect(200)).body.data;
    expect(ex).toHaveLength(0);
    const w = (await get(`/admin/plans/${week.id}`, mgr).expect(200)).body.data as Plan;
    expect(w.status).toBe('COMPLETED');
    const period = await h.owner.planningPeriod.findUniqueOrThrow({ where: { id: week.periodId } });
    expect(period.status).toBe('CLOSED');
    // closing again: 409
    const again = await h.app
      .get(PrismaService)
      .withTenant(A.tenantId, (tx) =>
        h.app.get(WeekClosureService).closeIn(tx, A.tenantId, week.periodId, null, shift(weekEnd, 1)),
      )
      .catch((e: { code?: string; details?: { reason?: string } }) => e);
    expect((again as { details?: { reason?: string } }).details?.reason).toBe('ALREADY_CLOSED');
  });

  it('a deadlock with somebody at work: the job step and closing by hand start again at once (review K-c)', async () => {
    const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const job = h.app.get(PlanningMaintenanceJob);
    let losses = 1;
    let runs = 0;
    job.addStep({
      key: 'testDeadlock',
      order: 5,
      run: () => {
        runs++;
        return losses-- > 0 ? Promise.reject(deadlock()) : Promise.resolve({ testDone: 1 });
      },
    });
    const once = await job.runTenant(A.tenantId, A.today, '00:05');
    expect([once.testDone, once.stepsFailed, runs]).toEqual([1, undefined, 2]);
    // not for ever: after the third loss it is a failed step, the next run of the job takes it up
    losses = 9;
    runs = 0;
    const never = await job.runTenant(A.tenantId, A.today, '00:05');
    expect([never.testDone, never.stepsFailed, runs]).toEqual([undefined, 1, 3]);
    losses = 0;

    const closing = vi.spyOn(h.app.get(WeekClosureService), 'closeIn').mockRejectedValueOnce(deadlock());
    const r = await send('post', '/admin/planning/weeks/close', { date: shift(A.today, -7) });
    expect(closing).toHaveBeenCalledTimes(2);
    expect(r.body.error?.message ?? '').not.toContain('concurrent change');
    closing.mockRestore();
  });

  it('authorization: cross-tenant, field user, module off', async () => {
    expect((await get('/admin/planning/week-closures', adminB).expect(200)).body.data).toHaveLength(0);
    await get(`/admin/planning/weeks/summary?periodId=${week.periodId}`, adminB).expect(404);
    await get('/admin/planning/week-closures', field).expect(403);
    await get('/mobile/plans/week-summary', mgr).expect(403);
    const ent = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'beat_planning', enabled: false },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    try {
      expect((await get('/admin/planning/week-closures').expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
      await get('/mobile/plans/week-summary', field).expect(403);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: ent.id } });
      await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    }
  });
});
