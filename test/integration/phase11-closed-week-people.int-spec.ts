import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg, type Value } from '../fixtures/figure-org.js';
import { addFixTargets, FIX } from '../fixtures/kpi-fix.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';

/**
 * Who keeps a value when a week closes: everybody with a target in force in that week, for the KPI of every target type,
 * as the nodes do (§2.7, P11-C61) — also a person without any plan (Tina), somebody who came in the middle of the week
 * (Uma), and a person with a plan whose target is on a KPI the week summary does not have (A, tasks). KPI-FIX.
 */
describeDb('Phase 11 — a closed week keeps the people with a target, planned or not', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let types: Awaited<ReturnType<typeof addFixTargets>>;
  let week: string;
  let north: string;
  const TASKS = 'TASKS_DONE';
  const who = {} as Record<'A' | 'B' | 'Tina' | 'Uma' | 'Vic' | 'Wes', string>;

  const tx = <T>(fn: Parameters<PrismaService['withTenant']>[1]) =>
    h.app.get(PrismaService).withTenant(o.tenantId, fn) as Promise<T>;
  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
  const ok = (r: { status: number; body: { data: unknown } }) => {
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as never;
  };
  const short = (v: Value) => [
    v.denominator ?? null,
    v.numerator ?? null,
    v.value ?? v.reason,
    ...(v.closedValueAvailable === false ? ['not kept'] : []),
  ];
  const ask = { codes: ['target_achievement_pct'] };
  const figure = async (targetType: string, kind: 'USER' | 'NODE', id: string) =>
    short((await o.values(admin, { ...ask, targetType, subject: { kind, id } })).items[0]!);
  /** [frozen, [target, actual, achievement, mark]] of the achievement route */
  const route = async (type: string, id: string) => {
    const url = `/api/v1/admin/targets/achievement?periodId=${week}&periodKind=WEEK&userId=${id}`;
    type Item = {
      typeCode: string;
      target: number;
      actual: number;
      achievementPct: number;
      closedValueAvailable?: false;
    };
    const r: { frozen: boolean; items: Item[] } = ok(await h.http().get(url).set(admin.headers));
    const i = r.items.find((x) => x.typeCode === type)!;
    return [
      r.frozen,
      [i.target, i.actual, i.achievementPct, ...(i.closedValueAvailable === false ? ['not kept'] : [])],
    ];
  };
  const report = async (type: string, id: string) => {
    const body = { filters: { period: { from: FIX.from, to: FIX.to }, target_type: [type] }, pageSize: 100 };
    const r: { rows: { key: string; cells: Record<string, unknown> }[] } = ok(
      await h.http().post('/api/v1/reports/RPT-23/run').set(admin.headers).send(body),
    );
    const { cells } = r.rows.find((x) => x.key === `USER:${id}:${type}`)!;
    return [cells.frozen, Number(cells.target), Number(cells.actual)];
  };
  /** The people of North and their total */
  const people = async (targetType: string) => {
    const r = await o.parts(admin, { ...ask, targetType, by: 'PEOPLE', subject: { kind: 'NODE', id: north } });
    return { rows: r.rows.map((x) => [x.key.id, ...short(x.values[0]!)]), total: short(r.totals[0]!) };
  };
  const all = async () => ({
    visits: await Promise.all([who.A, who.B, who.Tina].map((id) => figure(types.visits, 'USER', id))),
    tasks: await Promise.all([who.A, who.Uma].map((id) => figure(TASKS, 'USER', id))),
    sales: await figure(types.sales, 'USER', who.Tina),
    route: [await route(types.visits, who.Tina), await route(TASKS, who.A)],
    report: [await report(types.visits, who.Tina), await report(types.visits, who.A), await report(TASKS, who.A)],
    people: await people(types.visits),
    north: await figure(types.visits, 'NODE', north),
  });
  const kept = async (kpiCode: string) =>
    h.owner.kpiSnapshot.findMany({ where: { tenantId: o.tenantId, periodId: week, frozen: true, kpiCode } });

  const share = async (typeCode: string, userId: string, value: number) => {
    const where = { tenantId: o.tenantId, periodId: week, nodeId: north, typeCode, deletedAt: null };
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, key: 'target', isPublished: true },
    });
    const t =
      (await h.owner.target.findFirst({ where })) ??
      (await h.owner.target.create({
        data: {
          tenantId: o.tenantId,
          periodId: week,
          nodeId: north,
          typeCode,
          value: 80,
          status: 'PUBLISHED',
          workflowVersion: w.version,
        },
      }));
    await h.owner.targetAllocation.create({ data: { tenantId: o.tenantId, targetId: t.id, userId, value } });
  };
  /** Visits that nobody planned, with an order */
  const visits = async (day: string, n: number, order: number, userId = who.Tina) => {
    const { syncXid: _, ...v } = await h.owner.visit.findFirstOrThrow({ where: { id: o.f.visits['A.tue.c2']! } });
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      const own = {
        id,
        userId,
        plannedDate: D(day),
        completedAt: new Date(`${day}T08:00:00Z`),
        planItemId: null,
      };
      await h.owner.visit.create({
        data: { ...v, ...own, sequence: 50 + i } as Parameters<typeof h.owner.visit.create>[0]['data'],
      });
      await h.owner.formSubmission.create({
        data: {
          ...{ tenantId: o.tenantId, formKey: 'visit_capture', formVersion: 1, entityKey: 'visit', recordId: id },
          ...{ data: { orderValue: order }, submittedBy: userId, operationId: randomUUID() },
          createdAt: new Date(`${day}T09:00:00Z`),
        },
      });
    }
  };
  const task = async (assigneeUserId: string, due: string, closedAt: string) => {
    const done = await h.owner.task.findFirstOrThrow({ where: { tenantId: o.tenantId, closedAt: { not: null } } });
    const { syncXid: _, ...t } = done as typeof done & { syncXid?: unknown };
    const own = { id: randomUUID(), assigneeUserId, dueAt: new Date(`${due}T11:30:00Z`), closedAt: new Date(closedAt) };
    await h.owner.task.create({ data: { ...t, ...own } as Parameters<typeof h.owner.task.create>[0]['data'] });
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KCW');
    types = await addFixTargets(h, o.f);
    week = o.f.periods.week;
    north = o.f.nodes.north;
    o.n.North = north;
    await o.person('Tina', 'North');
    await o.person('Uma', 'North');
    // both are suspended and have a target: Vic made a visit, Wes did nothing
    await o.person('Vic', 'North', { left: true });
    await o.person('Wes', 'North', { left: true });
    const { Tina, Uma, Vic, Wes } = o.p;
    Object.assign(who, { A: o.f.users.A, B: o.f.users.B, Tina, Uma, Vic, Wes });
    // Uma came on Wednesday
    await h.owner.user.update({ where: { id: who.Uma }, data: { createdAt: new Date('2027-01-06T04:00:00Z') } });
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: who.Uma },
      data: { effectiveFrom: D('2027-01-06') },
    });
    const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId: o.tenantId, key: 'target_type' } });
    await h.owner.masterValue.create({
      data: {
        ...{ tenantId: o.tenantId, listId: list.id, code: TASKS, labels: { en: 'Tasks done' } },
        metadata: { kpiKey: 'task_completion_pct', unit: 'PERCENT', aggregation: 'AVG' },
      },
    });
    await share(types.visits, who.Tina, 4);
    await share(types.sales, who.Tina, 1000);
    for (const p of [who.A, who.Uma]) await share(TASKS, p, 80);
    for (const p of [who.Vic, who.Wes]) await share(types.visits, p, 10);
    await visits('2027-01-05', 2, 150.25);
    await visits('2027-01-05', 1, 10, who.Vic);
    await task(who.Uma, '2027-01-07', '2027-01-07T10:00:00Z');
    admin = await o.start();
    const night = { rolloverDay: D(FIX.today) };
    await h.owner.kpiFactState.upsert({
      where: { tenantId: o.tenantId },
      create: { tenantId: o.tenantId, ...night },
      update: night,
    });
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('the closure keeps the value of everybody with a target; late work moves nobody, and the people are the node', async () => {
    const open = await all();
    expect(open.visits[2]).toEqual(['4.00', '2.00', '50.00']);
    expect(open.sales).toEqual(['1000.00', '300.50', '30.05']);
    expect(open.tasks[1]).toEqual(['80.00', '100.00', '125.00']);
    expect(open.route[0]).toEqual([false, [4, 2, 50]]);

    await tx((t) => h.app.get(WeekClosureService).closeIn(t, o.tenantId, week, null, FIX.today));
    // only the KPIs of their targets; the summary of the week stays the people with a plan
    const rows = await h.owner.kpiSnapshot.findMany({
      where: { periodId: week, frozen: true, subjectId: { in: [who.Tina, who.Uma] } },
      orderBy: [{ subjectId: 'asc' }, { kpiCode: 'asc' }],
    });
    const said = rows.map((r) => [
      r.subjectId === who.Tina ? 'Tina' : 'Uma',
      r.kpiCode,
      ...[r.targetValue, r.actualValue, r.gap, r.achievementPct].map(Number),
    ]);
    expect(said.sort()).toEqual([
      ['Tina', 'completed_visits', 4, 2, 2, 50],
      ['Tina', 'sales_value', 1000, 300.5, 699.5, 30.05],
      ['Uma', 'task_completion_pct', 80, 100, -20, 125],
    ]);
    expect(await h.owner.weekSummary.count({ where: { periodId: week, userId: { in: [who.Tina, who.Uma] } } })).toBe(0);
    // the people of the node are its frozen value: A 8, B 3, Tina 2, and the 3 visits that C, who has no target of visits,
    // did there before moving to South on Thursday. Vic's visit is in both
    const visitsKept = await kept('completed_visits');
    const of = (id: string) => Number(visitsKept.find((r) => r.subjectId === id)!.actualValue);
    expect([of(who.A), of(who.B), of(who.Tina), of(who.Vic), of(north)]).toEqual([8, 3, 2, 1, 8 + 3 + 2 + 1 + 3]);

    await facts();
    const closed = await all();
    expect([closed.visits[2], closed.sales, closed.tasks[1]]).toEqual([open.visits[2], open.sales, open.tasks[1]]);
    expect(closed.route[0]).toEqual([true, [4, 2, 50]]);
    expect(closed.report[0]).toEqual([true, 4, 2]);
    expect(closed.report.map((r) => r[0])).toEqual([true, true, true]);
    // suspended: a row only with work of the week as it was closed
    const ids = closed.people.rows.map((r) => r[0]);
    expect([ids.includes(who.Vic), ids.includes(who.Wes)]).toEqual([true, false]);
    expect(Number(closed.people.total[1])).toBe(of(north) - 3);

    // late: five more visits of Tina with orders, visits of the two suspended people, tasks of A and Uma
    await visits('2027-01-06', 5, 100);
    for (const p of [who.Vic, who.Wes]) await visits('2027-01-06', 2, 10, p);
    await task(who.A, '2027-01-07', '2027-01-07T10:00:00Z');
    await task(who.Uma, '2027-01-08', '2027-01-11T03:00:00Z');
    await facts();
    const live = await o.values(admin, { codes: ['completed_visits'], subject: { kind: 'USER', id: who.Tina } });
    expect(live.items[0]).toMatchObject({ value: '2.00', current: '7.00', changedSinceClosure: true });
    expect(await all()).toEqual(closed);
  });

  it('a week that an older version closed answers with the present value and says so; nothing is added to it', async () => {
    // such a closure kept the KPIs of the week summary of the people with a plan, and the nodes
    await h.owner.$executeRaw`
      DELETE FROM kpi_snapshots WHERE period_id = ${week}::uuid AND subject_kind = 'USER'
         AND (kpi_code = 'task_completion_pct' OR subject_id = ANY(${[who.Tina, who.Uma]}::uuid[]))`;
    const before = await kept('completed_visits');
    const now = await all();
    expect(now.visits[2]).toEqual(['4.00', '7.00', '175.00', 'not kept']);
    expect(now.sales).toEqual(['1000.00', '800.50', '80.05', 'not kept']);
    expect(now.tasks.map((t) => t[3])).toEqual(['not kept', 'not kept']);
    expect(now.route[0]).toEqual([false, [4, 7, 175, 'not kept']]);
    expect(now.report[0]).toEqual([false, 4, 7]);
    // A is kept, but not for tasks: each row says it for itself
    expect(now.report.map((r) => r[0])).toEqual([false, true, false]);
    expect(now.people.total[3]).toBe('not kept');
    // whoever was kept says nothing of the kind
    expect([now.visits[0]!.length, now.visits[1]!.length, now.north.length]).toEqual([3, 3, 3]);
    await tx((t) => h.app.get(TargetsService).recomputeIn(t, FIX.to));
    expect(await kept('completed_visits')).toEqual(before);
    expect(await all()).toEqual(now);
  });
});
