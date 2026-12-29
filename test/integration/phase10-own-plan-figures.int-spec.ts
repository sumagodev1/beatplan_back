import { randomUUID } from 'node:crypto';
import { KpiEngine, type Measures } from '../../src/planning/kpi-engine.js';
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

/**
 * PHASE10_CONTRACT §11.9.7 "Pending, closure, KPI (SEC10-2 M2)": visits of published own daily plans count in the week
 * summary (live and frozen) and in the KPI base, exactly once, also next to a weekly plan and its daily copies.
 * The organization needs no approval here, so own plans and weekly plans go into force at submit.
 */
const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
type S = { headers: Record<string, string> };
type Item = { id: string; customerId: string; date: string; state: string; visitId: string | null };
type Plan = { id: string; status: string; version: number; items: Item[] };
type Ex = { id: string; version: number; status: string; customerId: string; date: string; planItemId: string };
type Figures = Record<
  'employees' | 'planned' | 'completed' | 'missed' | 'pending' | 'carriedForward' | 'rescheduled' | 'unplanned',
  number
> & { adherencePct: number | null };

describeDb('Phase 10 — own daily plans in the week closure, the week summary and the KPI base', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let monday = '';
  const day = (week: number, dow: number) => shift(monday, week * 7 + dow);

  const post = (path: string, body: object, s: S) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const own = async (date: string, customers: string[], submit = true): Promise<Plan> => {
    const r = await post(
      '/mobile/plans/day',
      { date, submit, items: customers.map((customerId) => ({ customerId })) },
      field,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Plan;
  };
  const summary = async (date: string, s: S = mgr) =>
    (await get(`/admin/planning/weeks/summary?date=${date}`, s).expect(200)).body.data as {
      frozen: boolean;
      periodId: string;
      totals: Figures;
      employees: ({ userId: string } & Figures)[];
    };
  /** The KPI base of the field user and of the whole reporting tree for Monday..Sunday of a test week. */
  const kpi = async (week: number): Promise<Measures> => {
    const engine = h.app.get(KpiEngine);
    return h.app
      .get(PrismaService)
      .withTenant(A.tenantId, async (tx) =>
        engine.measures(tx, { kind: 'USER', id: A.userId }, day(week, 0), day(week, 6), await engine.definitions(tx)),
      );
  };
  const job = (d: string, now = '00:30') => h.app.get(PlanningMaintenanceJob).runTenant(A.tenantId, d, now);
  const visit = async (visitId: string, action: 'complete' | 'mark_missed') => {
    const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
    const op = (a: string, n: number, payload: object) =>
      syncOp({ entity: 'visit', entityId: v.id, op: 'ACTION', action: a, baseVersion: v.version + n, payload });
    const operations =
      action === 'complete'
        ? [op('check_in', 0, { lat: 20, lng: 73.8 }), op('complete', 1, { lat: 20, lng: 73.8, outcome: 'ORDER' })]
        : [op('mark_missed', 0, { missedReason: 'SHOP_CLOSED' })];
    const r = await h.http().post(`${api}/mobile/sync/push`).set(field.headers).send({ operations }).expect(200);
    const res = r.body.data.results as { status: string }[];
    expect(
      res.map((x) => x.status),
      JSON.stringify(res),
    ).toEqual(operations.map(() => 'ACCEPTED'));
  };
  const visitOf = async (date: string, customerId: string) =>
    (
      await h.owner.visit.findFirstOrThrow({
        where: { userId: A.userId, customerId, plannedDate: utc(date), deletedAt: null },
      })
    ).id;
  /** A weekly plan of the field user, approved (at submit), its days generated and published by the manager. */
  const week = async (items: { customerId: string; date: string }[], publish: string[]): Promise<Plan> => {
    const w = await post('/admin/plans', { kind: 'WEEK', date: items[0]!.date, ownerUserId: A.userId, items }, mgr);
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    const p = w.body.data as Plan;
    const s = await post(`/admin/plans/${p.id}/transitions`, { action: 'submit', version: p.version }, mgr);
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    expect(await h.owner.plan.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({
      approvedAt: expect.any(Date),
    });
    for (const date of publish) {
      await post('/admin/planning/daily/generate', { date }, mgr).expect(200);
      await post('/admin/planning/daily/publish', { date }, mgr).expect(200);
    }
    return s.body.data as Plan;
  };
  /** The exception of undone work: MISSED from the phone, or PENDING. */
  const exceptionOf = async (customerId: string, date: string): Promise<Ex> => {
    const rows = (await get('/admin/exceptions?status=OPEN&pageSize=100', mgr).expect(200)).body.data as Ex[];
    const e = rows.find((x) => x.customerId === customerId && x.date === date);
    expect(e, `open exception of ${customerId} on ${date}`).toBeTruthy();
    return e!;
  };
  const move = async (e: Ex, action: 'CARRY_FORWARD' | 'RESCHEDULE', date: string) => {
    const r = await post(
      `/admin/exceptions/${e.id}/actions`,
      { action, version: e.version, date, reason: 'CUSTOMER_REQUEST', remark: 'moved' },
      mgr,
    );
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  };

  /** Items of a customer on a day, with the plan they are in. */
  const itemsOn = (customerId: string, date: string) =>
    h.owner.$queryRaw<
      { kind: string; origin: string | null; source_item_id: string | null; visit_id: string | null }[]
    >`
      SELECT p.kind, p.origin, i.source_item_id::text, i.visit_id::text FROM plan_items i JOIN plans p ON p.id = i.plan_id
       WHERE i.customer_id = ${customerId}::uuid AND i.date = ${date}::date AND i.deleted_at IS NULL
         AND p.owner_user_id = ${A.userId}::uuid AND p.deleted_at IS NULL AND p.live`;
  const ownPlansOf = (week_: number) =>
    h.owner.$queryRaw<{ id: string; status: string; published: boolean; date: string }[]>`
      SELECT p.id::text, p.status, p.published_at IS NOT NULL AS published, pp.start_date::text AS date
        FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
       WHERE p.owner_user_id = ${A.userId}::uuid AND p.origin = 'OWN'
         AND pp.start_date BETWEEN ${day(week_, 0)}::date AND ${day(week_, 6)}::date ORDER BY pp.start_date`;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10F');
    B = await seedTestTenant(h, 'P10G');
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'SELF_PLANNER_T',
        name: 'Self planner',
        permissionKeys: ['plan.own.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: A.userId, roleId: role.id } });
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
    field = await login(h, A.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    monday = shift(A.today, 21 - ((utc(A.today).getUTCDay() + 6) % 7));
  });
  afterAll(async () => h?.close());

  // The weeks run in time order: work carried by a closure waits for a later week's generation.

  describe('own daily plans next to a weekly plan', () => {
    const W = 0;
    const c = () => A.customerIds;
    it('own visits + weekly visits, the daily copies of the week are not counted again', async () => {
      await own(day(W, 0), [c()[0]!]);
      await own(day(W, 3), [c()[1]!]);
      await week(
        [
          { customerId: c()[2]!, date: day(W, 1) },
          { customerId: c()[3]!, date: day(W, 2) },
        ],
        [day(W, 1), day(W, 2)],
      );
      // the copies exist (the check would be empty otherwise)
      expect(
        await h.owner.planItem.count({
          where: {
            tenantId: A.tenantId,
            sourceItemId: { not: null },
            date: { gte: utc(day(W, 1)), lte: utc(day(W, 2)) },
          },
        }),
      ).toBe(2);
      expect((await summary(day(W, 0))).totals).toMatchObject({ employees: 1, planned: 4, completed: 0 });
      expect(await kpi(W)).toMatchObject({ planned_visits: 4, customers_planned: 4 });
      await visit(await visitOf(day(W, 1), c()[2]!), 'mark_missed');
      await visit(await visitOf(day(W, 0), c()[0]!), 'complete');
      expect((await summary(day(W, 0))).totals).toMatchObject({ planned: 4, completed: 1, missed: 1 });
      expect(await kpi(W)).toMatchObject({ planned_visits: 4, completed_visits: 1, missed_visits: 1 });
    });

    it('setup: the missed weekly visit is rescheduled to the day of a published own plan (a copy lands there)', async () => {
      await move(await exceptionOf(c()[2]!, day(W, 1)), 'RESCHEDULE', day(W, 3));
      const copies = (await itemsOn(c()[2]!, day(W, 3))).filter((i) => i.origin === 'OWN');
      expect(copies).toEqual([
        expect.objectContaining({ source_item_id: expect.any(String), visit_id: expect.any(String) }),
      ]);
    });
    it('… the KPI base counts the moved visit once', async () => {
      expect((await kpi(W)).planned_visits).toBe(4);
    });
    // Was product bug P10-T1 (fixed): `freeze` counted the daily copy in the own plan; the summary, the KPI base and the
    // pending step now share one definition (kpi-engine.ts countedItemSql / plannedOnceSql).
    it('P10-T1 … the week summary counts the moved visit once', async () => {
      expect((await summary(day(W, 0))).totals.planned).toBe(4);
    });
  });

  describe('a missed own visit carried forward inside the same week', () => {
    const W = 2;
    const c = () => A.customerIds;
    it('setup: own plan Monday (missed), weekly plan with a visit on Tuesday, carried to Thursday', async () => {
      await own(day(W, 0), [c()[0]!]);
      await week([{ customerId: c()[1]!, date: day(W, 1) }], [day(W, 1)]);
      await visit(await visitOf(day(W, 0), c()[0]!), 'mark_missed');
      expect((await summary(day(W, 0))).totals.planned).toBe(2);
      await move(await exceptionOf(c()[0]!, day(W, 0)), 'CARRY_FORWARD', day(W, 3));
      expect((await itemsOn(c()[0]!, day(W, 3))).map((i) => i.kind)).toEqual(['WEEK']);
    });
    // Was product bug P10-T2 (fixed): a moved item no longer counts when its follow-up is in the same plan OR in the
    // worker's weekly plan of the item's week (one plannedOnceSql for summary and KPI).
    it('P10-T2 the week summary counts that work once (as a move inside a weekly plan)', async () => {
      expect((await summary(day(W, 0))).totals.planned).toBe(2);
    });
    it('P10-T2 the KPI base counts that work once', async () => {
      expect((await kpi(W)).planned_visits).toBe(2);
    });
    // Code review 3 E (P10-BF66): the follow-up only takes over the count when its weekly plan is in force. With the
    // weekly plan a draft, waiting for approval or rejected, its items are not counted — the moved own work still is.
    it.each(['DRAFT', 'SUBMITTED', 'REJECTED'])(
      'review 3 E: weekly plan %s → the moved own visit still counts once (summary and KPI base)',
      async (status) => {
        const [ref] = await h.owner.$queryRaw<{ id: string }[]>`
          SELECT p.id::text FROM plans p JOIN plan_items i ON i.plan_id = p.id
           WHERE p.owner_user_id = ${A.userId}::uuid AND p.kind = 'WEEK' AND p.deleted_at IS NULL
             AND i.date = ${day(W, 3)}::date AND i.deleted_at IS NULL LIMIT 1`;
        const wk = await h.owner.plan.findUniqueOrThrow({ where: { id: ref!.id } });
        await h.owner.plan.update({ where: { id: wk.id }, data: { status } });
        try {
          expect((await summary(day(W, 0))).totals.planned).toBe(1);
          expect((await kpi(W)).planned_visits).toBe(1);
        } finally {
          await h.owner.plan.update({ where: { id: wk.id }, data: { status: wk.status } });
        }
        expect((await summary(day(W, 0))).totals.planned).toBe(2);
      },
    );
  });

  describe('a week with only own daily plans', () => {
    const W = 4;
    const c = () => A.customerIds;
    it('done, missed and planned visits count once; a draft and an own plan not in force do not', async () => {
      const mon = await own(day(W, 0), [c()[0]!, c()[1]!]);
      expect(mon.status).toBe('IN_PROGRESS');
      await own(day(W, 1), [c()[2]!]);
      await own(day(W, 2), [c()[3]!, c()[0]!], false); // draft: never in force
      await visit(await visitOf(day(W, 0), c()[0]!), 'complete');
      await visit(await visitOf(day(W, 0), c()[1]!), 'mark_missed');

      const s = await summary(day(W, 0));
      expect(s.frozen).toBe(false);
      expect(s.employees.map((e) => e.userId)).toEqual([A.userId]);
      expect(s.totals).toMatchObject({ employees: 1, planned: 3, completed: 1, missed: 1, pending: 0, unplanned: 0 });
      // Phase 11 §2.9: Adherence % of an open week by planned work TO DATE, like the KPI — this week lies ahead, so
      // nothing is planned to date yet and there is no percentage (it was 1 / 3 under the old rule)
      expect(s.totals.adherencePct).toBeNull();
      expect(await kpi(W)).toMatchObject({
        planned_visits: 3,
        completed_visits: 1,
        completed_planned_visits: 1,
        unplanned_visits: 0,
        missed_visits: 1,
        pending_visits: 0,
        customers_planned: 3,
      });
      // the employee's own week on the phone: the same figures
      const mine = (await get(`/mobile/plans/week-summary?date=${day(W, 0)}`, field).expect(200)).body.data;
      expect(mine.totals).toMatchObject({ planned: 3, completed: 1, missed: 1 });
    });

    it('a customer left out of the plan (item CANCELLED) is not planned work', async () => {
      const p = (await ownPlansOf(W)).find((x) => x.date === day(W, 1))!;
      const extra = await h.owner.planItem.create({
        data: {
          tenantId: A.tenantId,
          planId: p.id,
          itemType: 'VISIT',
          userId: A.userId,
          customerId: c()[3]!,
          date: utc(day(W, 1)),
          sequence: 9,
          state: 'CANCELLED',
          source: 'MANUAL',
        },
      });
      try {
        expect((await summary(day(W, 0))).totals.planned).toBe(3);
        expect(await kpi(W)).toMatchObject({ planned_visits: 3, customers_planned: 3 });
      } finally {
        await h.owner.planItem.delete({ where: { id: extra.id } });
      }
    });

    it('the undone visit turns PENDING once the day is over, still planned once', async () => {
      expect((await job(day(W, 2))).stepsFailed ?? 0).toBe(0);
      expect((await summary(day(W, 0))).totals).toMatchObject({ planned: 3, completed: 1, missed: 1, pending: 1 });
      expect(await kpi(W)).toMatchObject({ planned_visits: 3, missed_visits: 1, pending_visits: 1 });
      await exceptionOf(c()[2]!, day(W, 1));
    });

    it('another organization sees none of it', async () => {
      expect((await summary(day(W, 0), adminB)).totals).toMatchObject({ employees: 0, planned: 0, pending: 0 });
      const p = (await summary(day(W, 0))).periodId;
      await get(`/admin/planning/weeks/summary?periodId=${p}`, adminB).expect(404);
    });

    it('closing the week freezes the same figures, writes the KPI snapshots and carries the open work', async () => {
      const { periodId } = await summary(day(W, 0));
      const done = await h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) =>
          h.app.get(WeekClosureService).closeIn(tx, A.tenantId, periodId, null, day(W + 1, 0)),
        );
      expect(done).toMatchObject({ status: 'DONE', employees: 1, carriedForward: 2 });
      const s = await summary(day(W, 0));
      expect(s.frozen).toBe(true);
      expect(s.totals).toMatchObject({ planned: 3, completed: 1, missed: 1, pending: 1, carriedForward: 2 });
      const snaps = await h.owner.kpiSnapshot.findMany({
        where: { tenantId: A.tenantId, periodId, subjectKind: 'USER', subjectId: A.userId },
      });
      expect(Object.fromEntries(snaps.map((x) => [x.kpiCode, Number(x.actualValue)]))).toMatchObject({
        planned_visits: 3,
        completed_visits: 1,
        missed_visits: 1,
        pending_visits: 1,
      });
      const rec = await h.owner.carryForwardRecord.findMany({
        where: { tenantId: A.tenantId, originalDate: { gte: utc(day(W, 0)), lte: utc(day(W, 6)) } },
      });
      expect(rec.map((r) => r.customerId).sort()).toEqual([c()[1]!, c()[2]!].sort());
      // in force → done; the draft is not completed by the closure
      const plans = await ownPlansOf(W);
      expect(plans.map((p) => [p.published, p.status])).toEqual([
        [true, 'COMPLETED'],
        [true, 'COMPLETED'],
        [false, 'DRAFT'],
      ]);
    });
  });

  describe('automatic closure', () => {
    const W = 6;
    it('setup: a week with only an own plan in force, its visit not done; the job flags it on the closing evening', async () => {
      const p = await own(day(W, 0), [A.customerIds[0]!]);
      expect(p.status).toBe('IN_PROGRESS');
      const r = await job(day(W, 6), '23:30');
      expect(r.stepsFailed ?? 0).toBe(0);
      // not lost: flagged, then carried forward by the closure of that week (P10-T3)
      expect(
        await h.owner.exceptionEvent.count({
          where: { tenantId: A.tenantId, userId: A.userId, customerId: A.customerIds[0]!, date: utc(day(W, 0)) },
        }),
      ).toBe(1);
      expect(
        await h.owner.carryForwardRecord.count({
          where: { tenantId: A.tenantId, customerId: A.customerIds[0]!, originalDate: utc(day(W, 0)) },
        }),
      ).toBe(1);
    });
    // Was product bug P10-T3 (fixed): `dueClosures` closed only periods holding a WEEKLY plan; a week where people only
    // planned their own days (in force) is now closed too. A week without any plan still gets no closure.
    it('P10-T3 the job closes that week too, so its open work is carried forward', async () => {
      const list = (await get('/admin/planning/week-closures', admin).expect(200)).body.data as {
        periodStart: string;
      }[];
      expect(list.map((x) => x.periodStart)).toContain(day(W, 0));
    });
    it('P10-T3 a week without any plan (not even a draft-only own plan) gets no closure', async () => {
      await own(day(W + 1, 1), [A.customerIds[1]!], false); // a draft only: never in force
      expect((await job(day(W + 1, 6), '23:30')).stepsFailed ?? 0).toBe(0);
      const list = (await get('/admin/planning/week-closures', admin).expect(200)).body.data as {
        periodStart: string;
      }[];
      expect(list.map((x) => x.periodStart)).not.toContain(day(W + 1, 0));
    });
  });
});
