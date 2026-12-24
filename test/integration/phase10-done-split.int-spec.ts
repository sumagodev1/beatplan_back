import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { KpiEngine } from '../../src/planning/kpi-engine.js';
import {
  createHarness,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * PHASE10_CONTRACT §11.11 "done of planned" (simulator part 2 low item "Visits done 8 of 13"): every place that gives
 * planned + done also gives plannedDone + unplannedDone (done = plannedDone + unplannedDone), from one definition
 * (`visitPlannedSql`) shared with the KPI base — a visit is planned when a live plan item points at it (own daily plans
 * included, counted once). Existing fields keep their meaning.
 */
const api = '/api/v1';
type S = { headers: Record<string, string> };
type Split = { plannedDone: number; unplannedDone: number };

describeDb('Phase 10 — done of planned: one definition everywhere, equal to the KPI', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let mgrWeb: WebSession;
  let ownVisit = '';
  let dayId = '';

  const req = (method: 'get' | 'post', path: string, s: S, body?: object) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  const push = async (ops: Record<string, unknown>[]) => {
    const r = await h.http().post(`${api}/mobile/sync/push`).set(field.headers).send({ operations: ops }).expect(200);
    return r.body.data.results as { status: string; serverRecord?: { id?: string } }[];
  };
  const complete = async (visitId: string) => {
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
    const op = (a: string, n: number, payload: object) =>
      syncOp({ entity: 'visit', entityId: v.id, op: 'ACTION', action: a, baseVersion: v.version + n, payload });
    const res = await push([
      op('check_in', 0, { lat: 20, lng: 73.8 }),
      op('complete', 1, { lat: 20, lng: 73.8, outcome: 'ORDER' }),
    ]);
    expect(
      res.map((x) => x.status),
      JSON.stringify(res),
    ).toEqual(['ACCEPTED', 'ACCEPTED']);
  };
  const split = (x: Split & Record<string, unknown>) => ({
    plannedDone: x.plannedDone,
    unplannedDone: x.unplannedDone,
  });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'SPD');
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'SELF_PLANNER_SPD',
        name: 'Self planner',
        permissionKeys: ['plan.own.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: role.id } });
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgrWeb = await webLogin(h, A.code, '9876543211');
  });
  afterAll(async () => h?.close());

  it('setup: an own daily plan for today in force (a planned visit), done; a visit without a plan item, done', async () => {
    // the five seeded visits of today have no plan item: by the KPI definition they are not planned
    const customer = A.customerIds.at(-1)!;
    const os = await h.owner.orgSettings.findUniqueOrThrow({ where: { tenantId: A.tenantId } });
    await h.owner.orgSettings.update({
      where: { tenantId: A.tenantId },
      data: {
        planning: { ...((os.planning ?? {}) as Record<string, unknown>), lockTime: '23:59' },
      },
    });
    try {
      const made = await req('post', '/mobile/plans/day', field, {
        date: A.today,
        submit: true,
        items: [{ customerId: customer }],
      });
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      const plan = made.body.data as { id: string; approvalRequestId: string };
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: plan.approvalRequestId } });
      const ok = await req('post', `/approvals/requests/${rq.id}/actions`, mgrPhone, {
        action: 'APPROVE',
        operationId: randomUUID(),
        version: rq.version,
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    } finally {
      await h.owner.orgSettings.update({
        where: { tenantId: A.tenantId },
        data: { planning: os.planning as Prisma.InputJsonValue },
      });
    }
    const item = await h.owner.planItem.findFirstOrThrow({
      where: { tenantId: A.tenantId, customerId: customer, visitId: { not: null }, deletedAt: null },
    });
    ownVisit = item.visitId!;
    // attendance day (for the day detail)
    const ci = await push([
      syncOp({
        entity: 'attendance',
        op: 'CREATE',
        payload: { date: A.today, checkInLat: 19.9976, checkInLng: 73.7899 },
      }),
    ]);
    expect(ci[0]!.status, JSON.stringify(ci)).toBe('ACCEPTED');
    dayId = (await h.owner.attendanceDay.findFirstOrThrow({ where: { userId: A.userId, deletedAt: null } })).id;
    await complete(ownVisit);
    await complete(A.visitIds[0]!);
  });

  it('every figure: done = plannedDone + unplannedDone = 1 + 1; existing fields unchanged in meaning', async () => {
    const want = { plannedDone: 1, unplannedDone: 1 };
    // GET /mobile/team/summary (manager's phone)
    const sum = (await req('get', '/mobile/team/summary', mgrPhone).expect(200)).body.data.visits;
    expect(sum).toMatchObject({ done: 2, ...want });
    // team live tree (web + phone)
    for (const [path, s] of [
      ['/admin/team/live', mgrWeb],
      ['/mobile/team/live', mgrPhone],
    ] as const) {
      const tree = (await req('get', path, s).expect(200)).body.data as {
        people: { userId: string; visits: (Split & { done: number }) | null }[];
      };
      expect(tree.people.find((p) => p.userId === A.userId)?.visits, path).toMatchObject({ done: 2, ...want });
    }
    // GET /admin/visits/summary (totals and per person)
    const vs = (await req('get', `/admin/visits/summary?date=${A.today}`, mgrWeb).expect(200)).body.data;
    expect(vs).toMatchObject({ completed: 2, ...want });
    expect(vs.byUser.find((u: { userId: string }) => u.userId === A.userId)).toMatchObject({ completed: 2, ...want });
    // live positions (web + phone)
    for (const [path, s] of [
      ['/admin/tracking/live', mgrWeb],
      ['/mobile/tracking/live', mgrPhone],
    ] as const) {
      const rows = (await req('get', path, s).expect(200)).body.data as { userId: string; visits: Split }[];
      expect(rows.find((r) => r.userId === A.userId)?.visits, path).toMatchObject({ done: 2, ...want });
    }
    // my day on the phone; the attendance day detail on the web
    const mine = (await req('get', `/mobile/attendance/day-summary?date=${A.today}`, field).expect(200)).body.data
      .visits;
    expect(mine).toMatchObject({ completed: 2, ...want });
    const det = (await req('get', `/admin/attendance/days/${dayId}`, mgrWeb).expect(200)).body.data.visits;
    expect(det).toMatchObject({ completed: 2, ...want });
    expect(split(det)).toEqual(want);
  });

  it('equal to the KPI base of the same day (completed_planned_visits / unplanned_visits)', async () => {
    const engine = h.app.get(KpiEngine);
    const m = await h.app
      .get(PrismaService)
      .withTenant(A.tenantId, async (tx) =>
        engine.measures(tx, { kind: 'USER', id: A.userId }, A.today, A.today, await engine.definitions(tx)),
      );
    const vs = (await req('get', `/admin/visits/summary?date=${A.today}`, mgrWeb).expect(200)).body.data;
    const me = vs.byUser.find((u: { userId: string }) => u.userId === A.userId);
    expect({ planned: m.completed_planned_visits, unplanned: m.unplanned_visits, all: m.completed_visits }).toEqual({
      planned: me.plannedDone,
      unplanned: me.unplannedDone,
      all: me.completed,
    });
  });
});
