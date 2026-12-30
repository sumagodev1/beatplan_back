import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixTargets, addFixViewer, FIX } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  type WebSession,
  webLogin,
} from '../support/harness.js';

type Item = { typeCode: string; target: number; actual: number | null; achievementPct: number | null };

/**
 * Which target a person or node has, the value of a form field, and what a closed week keeps (PHASE11_CONTRACT §2.4, §2.7,
 * §2.8a, P11-C61), each through the figures AND the older routes: both must say the same. KPI-FIX, person A; typed numbers.
 */
describeDb('Phase 11 B4a — targets, form values and one state per answer', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let types: Awaited<ReturnType<typeof addFixTargets>>;
  let coverage: string;
  let A: string;

  const tx = <T>(fn: Parameters<PrismaService['withTenant']>[1]) =>
    h.app.get(PrismaService).withTenant(o.tenantId, fn) as Promise<T>;
  const facts = () =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
  /** [target, actual, achievement] of the figures; the target alone where there is none */
  const figure = async (targetType: string, subject: object = { kind: 'USER', id: A }) => {
    const r = await o.values(admin, { codes: ['target_achievement_pct'], targetType, subject });
    const v = r.items[0]!;
    return [v.denominator, v.numerator, v.value ?? v.reason];
  };
  const route = async (owner = `userId=${A}`) => {
    const r = await h
      .http()
      .get(`/api/v1/admin/targets/achievement?periodId=${o.f.periods.week}&periodKind=WEEK&${owner}`)
      .set(admin.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.items as Item[];
  };
  const item = async (code: string, owner?: string) =>
    (await route(owner)).filter((i) => i.typeCode === code).map((i) => [i.target, i.actual, i.achievementPct]);

  const target = async (
    node: string,
    typeCode: string,
    value: number,
    shares: { userId?: string; nodeId?: string; value: number }[],
    set: object = {},
  ) => {
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, key: 'target', isPublished: true },
    });
    const common = { tenantId: o.tenantId, periodId: o.f.periods.week, workflowVersion: w.version };
    const t = await h.owner.target.create({
      data: { ...common, nodeId: node, typeCode, value, status: 'PUBLISHED', publishedAt: D('2027-01-02'), ...set },
    });
    for (const x of shares)
      await h.owner.targetAllocation.create({ data: { tenantId: o.tenantId, targetId: t.id, ...x } });
    return t.id;
  };
  const form = (visit: string, formKey: string, data: object, createdAt: string) =>
    h.owner.formSubmission.create({
      data: {
        tenantId: o.tenantId,
        formKey,
        formVersion: 1,
        entityKey: 'visit',
        recordId: o.f.visits[visit]!,
        data,
        submittedBy: A,
        operationId: randomUUID(),
        createdAt: new Date(createdAt),
      },
    });

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KFT');
    types = await addFixTargets(h, o.f);
    A = o.f.users.A;
    const all = await h.owner.masterValue.findMany({ where: { tenantId: o.tenantId, list: { key: 'target_type' } } });
    coverage = all.find((x) => (x.metadata as { aggregation?: string }).aggregation === 'AVG')!.code;
    admin = await o.start();
    const night = { rolloverDay: D(FIX.today) };
    await h.owner.kpiFactState.upsert({
      where: { tenantId: o.tenantId },
      create: { tenantId: o.tenantId, ...night },
      update: night,
    });
  }, 240_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('a form field: the latest submission of each form, an empty one is no value, two forms are added', async () => {
    // 1 200.50 + 750 + 450.25
    expect(await figure(types.sales)).toEqual(['3200.00', '2400.75', '75.02']);
    expect(await item(types.sales)).toEqual([[3200, 2400.75, 75.02]]);
    // the order of Monday is emptied in a correction, and a second form of the same visit has 500
    await form('A.mon.c1', 'visit_capture', { orderValue: '' }, '2027-01-04T12:00:00Z');
    await facts();
    expect(await figure(types.sales)).toEqual(['3200.00', '1200.25', '37.51']);
    expect(await item(types.sales)).toEqual([[3200, 1200.25, 37.51]]);
    await form('A.mon.c1', 'second_form', { orderValue: 500 }, '2027-01-04T11:00:00Z');
    await facts();
    expect(await figure(types.sales)).toEqual(['3200.00', '1700.25', '53.13']);
    expect(await item(types.sales)).toEqual([[3200, 1700.25, 53.13]]);
  });

  it('shares are added, of an average the nearest counts, a draft counts nowhere; one row per type', async () => {
    const { root, north, south } = o.f.nodes;
    // 8 from the team, 5 from the region
    await target(root, types.visits, 100, [
      { userId: A, value: 5 },
      { nodeId: north, value: 50 },
      { nodeId: south, value: 7 },
    ]);
    expect((await figure(types.visits))[0]).toBe('13.00');
    expect((await item(types.visits)).map((x) => x[0])).toEqual([13]);
    // a node: its own target before its share, a share where it has none
    expect((await figure(types.visits, { kind: 'NODE', id: north }))[0]).toBe('13.00');
    expect((await item(types.visits, `nodeId=${north}`)).map((x) => x[0])).toEqual([13]);
    expect((await figure(types.visits, { kind: 'NODE', id: south }))[0]).toBe('7.00');
    expect((await item(types.visits, `nodeId=${south}`)).map((x) => x[0])).toEqual([7]);

    // 85 % from the region, 80 % from the team: 80, not 165
    await target(root, coverage, 85, [{ userId: A, value: 85 }], { publishedAt: D('2027-01-05') });
    await target(north, coverage, 80, [{ userId: A, value: 80 }]);
    expect((await figure(coverage))[0]).toBe('80.00');
    expect((await item(coverage)).map((x) => x[0])).toEqual([80]);
    // the same depth: the one published last
    const late = await target(south, coverage, 70, [{ userId: A, value: 70 }], { publishedAt: D('2027-01-04') });
    expect((await figure(coverage))[0]).toBe('70.00');
    await h.owner.target.update({ where: { id: late }, data: { deletedAt: new Date() } });
    // an average has no total over rows
    const parts = await o.parts(admin, {
      by: 'PEOPLE',
      codes: ['target_achievement_pct'],
      targetType: coverage,
      subject: { kind: 'NODE', id: north },
    });
    expect(parts.totals[0]).toMatchObject({ value: null, reason: 'NO_BASE' });

    // drafts beside a target in force, and alone
    await target(root, types.customers, 9, [{ userId: A, value: 9 }], { status: 'DRAFT' });
    expect((await figure(types.customers))[0]).toBe('1.00');
    expect((await item(types.customers)).map((x) => x[0])).toEqual([1]);
    await target(south, types.customers, 9, [], { status: 'DRAFT' });
    expect(await item(types.customers, `nodeId=${south}`)).toEqual([]);
    expect((await figure(types.customers, { kind: 'NODE', id: south }))[2]).toBe('NO_BASE');

    // the job writes the same targets
    await tx((t) => h.app.get(TargetsService).recomputeIn(t, FIX.to));
    const rows = await h.owner.kpiSnapshot.findMany({
      where: { tenantId: o.tenantId, periodId: o.f.periods.week, subjectId: { in: [A, north, south] } },
    });
    const kept = (id: string, code: string) =>
      Number(rows.find((r) => r.subjectId === id && r.kpiCode === code)?.targetValue);
    expect([kept(A, 'completed_visits'), kept(A, 'coverage_pct'), kept(A, 'new_customers')]).toEqual([13, 80, 1]);
    expect([kept(north, 'completed_visits'), kept(south, 'completed_visits')]).toEqual([13, 7]);
  });

  describe('one answer comes from one state of the database', () => {
    const ask = { codes: ['completed_visits'], subject: { kind: 'ORG' } };
    const routes = {
      values: async () => {
        const r = await o.values(admin, ask);
        return { value: r.items[0]!.value, r };
      },
      breakdown: async () => {
        const r = await o.parts(admin, { ...ask, by: 'CHILD_NODES' });
        return { value: r.totals[0]!.value, r };
      },
    };
    const TUE = '2027-01-05';
    const marked = '2027-01-11T04:05:00.000Z';

    it.each(['values', 'breakdown'] as const)('%s: the job finishes while the answer is put together', async (name) => {
      // 201 people with open marks: more than a request calculates itself
      await h.owner.$executeRaw`
        INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, created_at, updated_at)
        SELECT gen_random_uuid(), ${o.tenantId}::uuid, ${name} || g, 'Q ' || g,
               ${name === 'values' ? '8' : '7'} || lpad(g::text, 9, '0'), '2026-01-01', now() FROM generate_series(1, 201) g`;
      for (let i = 0; i < 3; i++) await facts();
      const before = Number((await routes[name]()).value);
      const v = await h.owner.visit.findFirstOrThrow({ where: { id: o.f.visits['A.tue.c2']! } });
      const sequence = name === 'values' ? 90 : 91;
      await h.owner.visit.create({
        data: { ...v, id: randomUUID(), sequence, syncXid: undefined } as Parameters<
          typeof h.owner.visit.create
        >[0]['data'],
      });
      await h.owner.$executeRaw`
        INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason, marked_at)
        SELECT tenant_id, id, ${TUE}::date, 'visits', ${marked}::timestamptz FROM users
         WHERE tenant_id = ${o.tenantId}::uuid AND employee_code LIKE ${`${name}%`}`;
      await h.owner.$executeRaw`
        UPDATE kpi_dirty_marks SET marked_at = ${marked}::timestamptz WHERE tenant_id = ${o.tenantId}::uuid`;

      const f = h.app.get(FiguresService);
      const head = f.head.bind(f);
      let reached!: () => void;
      let go!: () => void;
      const at = new Promise<void>((r) => (reached = r));
      const wait = new Promise<void>((r) => (go = r));
      vi.spyOn(f, 'head').mockImplementationOnce(async (...a: Parameters<typeof head>) => {
        reached();
        await wait;
        return head(...a);
      });
      const answer = routes[name]();
      await at;
      for (let i = 0; i < 3; i++) await facts();
      go();
      const during = await answer;
      expect([Number(during.value), during.r.asOf]).toEqual([before, marked]);
      const after = await routes[name]();
      expect([Number(after.value), after.r.asOf]).toEqual([before + 1, after.r.generatedAt]);
    });

    it.each(['values', 'breakdown'] as const)(
      '%s: the week is closed between the plan and the figures',
      async (name) => {
        const f = h.app.get(FiguresService);
        const set = (status: string, closedAt: Date | null) =>
          h.owner.planningPeriod.update({ where: { id: o.f.periods.week }, data: { status, closedAt } });
        const open = await h.owner.planningPeriod.findUniqueOrThrow({ where: { id: o.f.periods.week } });
        const refresh = (f as unknown as { refresh: (p: unknown) => Promise<void> }).refresh.bind(f);
        vi.spyOn(f as unknown as { refresh: typeof refresh }, 'refresh').mockImplementationOnce(async (p) => {
          await refresh(p);
          await set('CLOSED', new Date(FIX.now));
        });
        const { r } = await routes[name]();
        await set(open.status, null);
        expect(r.period).toMatchObject({ kind: 'WEEK', closed: true });
      },
    );
  });

  it('a closed week keeps the achievement of every type; two types on one KPI keep their own targets', async () => {
    const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId: o.tenantId, key: 'target_type' } });
    await h.owner.masterValue.create({
      data: {
        tenantId: o.tenantId,
        listId: list.id,
        code: 'VISITS2',
        labels: { en: 'More visits' },
        metadata: { kpiKey: 'completed_visits', unit: 'COUNT', aggregation: 'SUM' },
      },
    });
    const visits2 = await target(o.f.nodes.north, 'VISITS2', 20, [{ userId: A, value: 20 }]);
    const all = [types.sales, coverage, types.visits, 'VISITS2'];
    const now = async () => ({
      figures: Object.fromEntries(await Promise.all(all.map(async (t) => [t, await figure(t)] as const))),
      route: Object.fromEntries(await Promise.all(all.map(async (t) => [t, await item(t)] as const))),
    });
    // B4b (P11-B93): a node target on tasks; A closes a task shortly before the closure, its mark still open. The
    // closure calculates the open marks of the week in full before it freezes the node targets
    await h.owner.masterValue.create({
      data: {
        tenantId: o.tenantId,
        listId: list.id,
        code: 'TASKS_DONE',
        labels: { en: 'Tasks done' },
        metadata: { kpiKey: 'task_completion_pct', unit: 'PERCENT', aggregation: 'AVG' },
      },
    });
    await target(o.f.nodes.north, 'TASKS_DONE', 80, []);
    const tasksOfNorth = async () =>
      (await o.values(admin, { codes: ['task_completion_pct'], subject: { kind: 'NODE', id: o.f.nodes.north } }))
        .items[0]!.value;
    const before = await tasksOfNorth();
    const open = await h.owner.task.findFirstOrThrow({
      where: { tenantId: o.tenantId, assigneeUserId: A, dueAt: { gte: D('2027-01-07'), lt: D('2027-01-08') } },
    });
    const done = await h.owner.task.findFirstOrThrow({
      where: { tenantId: o.tenantId, assigneeUserId: A, closedAt: { not: null } },
    });
    await h.owner.task.update({
      where: { id: open.id },
      data: { status: done.status, closedAt: new Date('2027-01-10T10:00:00Z') },
    });
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: o.tenantId, userId: A } })).toBeGreaterThan(0);

    // B4b (P11-C61, a race): a target created or unpublished while the closure runs waits for it, then is refused. The
    // closure is held after the people's targets were frozen (step 4) and before the period is closed (step 6)
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let worked!: () => void;
    const inside = new Promise<void>((r) => (worked = r));
    const closure = h.app.get(WeekClosureService);
    const step5 = Reflect.get(closure, 'completePlans') as (...a: unknown[]) => Promise<unknown>;
    Reflect.set(closure, 'completePlans', async (...a: unknown[]) => {
      worked();
      await gate;
      return step5.apply(closure, a);
    });
    const closing = tx((t) => closure.closeIn(t, o.tenantId, o.f.periods.week, null, FIX.today));
    await inside;
    const create = h
      .http()
      .post('/api/v1/admin/targets')
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ periodKind: 'WEEK', periodId: o.f.periods.week, nodeId: o.f.nodes.north, typeCode: 'VISITS2', value: 5 })
      .then((r) => r);
    const v2 = (await h.owner.target.findUniqueOrThrow({ where: { id: visits2 } })).version;
    const unpublished = h
      .http()
      .post(`/api/v1/admin/targets/${visits2}/transitions`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ version: v2, action: 'unpublish' })
      .then((r) => r);
    const first = await Promise.race([
      Promise.race([create, unpublished]).then(() => 'answered'),
      new Promise((r) => setTimeout(() => r('waits'), 1_500)),
    ]);
    expect(first).toBe('waits');
    release();
    await closing;
    Reflect.deleteProperty(closure, 'completePlans'); // the method of the class again
    for (const raced of [await create, await unpublished])
      expect([raced.status, raced.body.error?.details?.reason], JSON.stringify(raced.body)).toEqual([
        409,
        'PERIOD_CLOSED',
      ]);
    expect((await h.owner.target.findUniqueOrThrow({ where: { id: visits2 } })).status).toBe('PUBLISHED');
    // the node target on tasks froze the value with the task closed, the one the figure shows now
    const frozen = await h.owner.kpiSnapshot.findFirstOrThrow({
      where: {
        periodId: o.f.periods.week,
        subjectKind: 'NODE',
        subjectId: o.f.nodes.north,
        kpiCode: 'task_completion_pct',
      },
    });
    const tasksNow = await tasksOfNorth();
    expect(tasksNow).not.toBe(before);
    expect(frozen.actualValue?.toFixed(2)).toBe(tasksNow);
    expect(await h.owner.target.count({ where: { periodId: o.f.periods.week, typeCode: 'VISITS2' } })).toBe(1);
    await facts();
    const closed = await now();
    expect(closed.figures[types.sales]).toEqual(['3200.00', '1700.25', '53.13']);
    expect(closed.figures[coverage]![0]).toBe('80.00');
    const visits = closed.figures[types.visits]!;
    expect([visits[0], closed.figures.VISITS2![0]]).toEqual(['13.00', '20.00']);
    expect(closed.figures.VISITS2![1]).toBe(visits[1]);
    for (const t of all) expect(closed.figures[t]!.map(Number), t).toEqual(closed.route[t]![0]!.map((x) => Number(x)));

    // late: the order grows by 1 000, one more visit is done
    await form('A.thu.c4', 'visit_capture', { orderValue: 1450.25 }, '2027-01-11T04:00:00Z');
    const v = await h.owner.visit.findFirstOrThrow({ where: { id: o.f.visits['A.tue.c2']! } });
    await h.owner.visit.create({
      data: { ...v, id: randomUUID(), sequence: 95, syncXid: undefined } as Parameters<
        typeof h.owner.visit.create
      >[0]['data'],
    });
    await facts();
    const live = await o.values(admin, { codes: ['sales_value'], subject: { kind: 'USER', id: A } });
    expect(live.items[0]!.current ?? live.items[0]!.value).toBe('2700.25');
    expect(await now()).toEqual(closed);

    // B4b (security review): a frozen value of a person needs the scope of every key of the KPI, as the live value;
    // visit.record.view OWN does not open A's visits, sales and coverage, attendance with ORG does
    await addFixViewer(h, o.f, {
      name: 'Own visits',
      mobile: '9100000992',
      places: [['ORG_REPORTING', o.f.nodes.root]],
      grants: [
        { scope: 'ORG', keys: ['portal.org.access', 'target.record.view', 'att.record.view'] },
        { scope: 'OWN', keys: ['visit.record.view'] },
      ],
    });
    const own = await webLogin(h, o.f.T.code, '9100000992', DEMO_PASSWORD);
    const kpisOf = async (s: WebSession) => {
      const r = await h
        .http()
        .get(`/api/v1/admin/targets/achievement?periodId=${o.f.periods.week}&periodKind=WEEK&userId=${A}`)
        .set(s.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data.frozen).toBe(true);
      const list = r.body.data.kpis as { code: string; value: number | null }[];
      return Object.fromEntries(list.map((k) => [k.code, k.value]));
    };
    const [mine, every] = [await kpisOf(own), await kpisOf(admin)];
    for (const code of ['completed_visits', 'sales_value', 'coverage_pct']) {
      expect(every[code], code).not.toBeNull();
      expect(mine[code] ?? null, code).toBeNull();
    }
    expect(mine.attendance_pct).toBe(every.attendance_pct);

    // B4b (P11-C61): the target in force of a closed period cannot change — value, publish, unpublish; notes can
    const send = (m: 'patch' | 'post', path: string, body: object) =>
      h
        .http()
        [m](`/api/v1/admin/targets/${visits2}${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const version = async () => (await h.owner.target.findUniqueOrThrow({ where: { id: visits2 } })).version;
    const value = await send('patch', '', { version: await version(), value: 25, reason: 'late' });
    expect([value.status, value.body.error?.details?.reason]).toEqual([409, 'PERIOD_CLOSED']);
    const unpublish = await send('post', '/transitions', { version: await version(), action: 'unpublish' });
    expect([unpublish.status, unpublish.body.error?.details?.reason]).toEqual([409, 'PERIOD_CLOSED']);
    const notes = await send('patch', '', { version: await version(), notes: 'closed with 20', reason: 'note' });
    expect(notes.status, JSON.stringify(notes.body)).toBe(200);
    expect(notes.body.data).toMatchObject({ value: 20, notes: 'closed with 20', status: 'PUBLISHED' });
    await h.owner.target.update({ where: { id: visits2 }, data: { status: 'DRAFT', publishedAt: null } });
    const publish = await send('post', '/transitions', { version: await version(), action: 'publish' });
    expect([publish.status, publish.body.error?.details?.reason]).toEqual([409, 'PERIOD_CLOSED']);

    // an approval decided after the closure does not publish the target; its history says why
    const req = randomUUID();
    await h.owner.target.update({
      where: { id: visits2 },
      data: { status: 'PENDING_APPROVAL', approvalRequestId: req },
    });
    const decided = Reflect.get(h.app.get(TargetsService), 'approvalDecided') as (...a: unknown[]) => Promise<void>;
    await tx((t) =>
      decided.call(h.app.get(TargetsService), t, { id: req, recordId: visits2 }, 'APPROVED', null, 'late yes'),
    );
    const after = await h.owner.target.findUniqueOrThrow({ where: { id: visits2 } });
    expect([after.status, after.approvalRequestId, after.publishedAt]).toEqual(['DRAFT', null, null]);
    // (the request clock of this spec is fixed: rows are found by their action, not by time)
    const last = await h.owner.targetHistory.findFirstOrThrow({
      where: { targetId: visits2, action: { in: ['PUBLISH_REJECTED', 'PUBLISHED'] } },
    });
    expect(last).toMatchObject({ action: 'PUBLISH_REJECTED' });
    expect(last.after).toMatchObject({ outcome: 'APPROVED', blocked: 'PERIOD_CLOSED' });
  });
  it('a write answers with the saved target, also to somebody who may edit targets but not see their figures', async () => {
    await addFixViewer(h, o.f, {
      name: 'Target editor',
      mobile: '9100000991',
      places: [['ORG_REPORTING', o.f.nodes.root]],
      grants: [{ scope: 'ORG', keys: ['portal.org.access', 'target.record.edit'] }],
    });
    const editor = await webLogin(h, o.f.T.code, '9100000991', DEMO_PASSWORD);
    const r = await h
      .http()
      .post('/api/v1/admin/targets')
      .set({ ...editor.headers, 'Idempotency-Key': randomUUID() })
      .send({ periodKind: 'MONTH', date: '2027-01-20', nodeId: o.f.nodes.south, typeCode: types.visits, value: 40 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ value: 40, typeCode: types.visits });
    expect(r.body.data.achievement).toMatchObject({
      target: 40,
      actual: null,
      achievementPct: null,
      reason: 'NOT_OPEN',
    });
    expect(await h.owner.target.count({ where: { id: r.body.data.id } })).toBe(1);
  });
  it('a target whose figures are not open: NOT_OPEN beside the target (P11-C81), never SCOPE', async () => {
    // target.record.view without any visit key (PERMISSION), and with visit.record.view OWN only (the scope of the
    // key does not open the node); attendance with ORG opens its own KPI
    await addFixViewer(h, o.f, {
      name: 'Targets only',
      mobile: '9100000989',
      places: [['ORG_REPORTING', o.f.nodes.root]],
      grants: [{ scope: 'ORG', keys: ['portal.org.access', 'target.record.view'] }],
    });
    await addFixViewer(h, o.f, {
      name: 'Targets, own visits',
      mobile: '9100000988',
      places: [['ORG_REPORTING', o.f.nodes.root]],
      grants: [
        { scope: 'ORG', keys: ['portal.org.access', 'target.record.view'] },
        { scope: 'OWN', keys: ['visit.record.view'] },
      ],
    });
    // the month target of South that the test before saved, now in force
    const month = await h.owner.target.findFirstOrThrow({
      where: { tenantId: o.tenantId, nodeId: o.f.nodes.south, typeCode: types.visits, value: 40 },
    });
    await h.owner.target.update({
      where: { id: month.id },
      data: { status: 'PUBLISHED', publishedAt: D('2027-01-02') },
    });
    const item = async (mobile: string | null) => {
      const s = mobile ? (await webLogin(h, o.f.T.code, mobile, DEMO_PASSWORD)).headers : admin.headers;
      const r = await h
        .http()
        .get(`/api/v1/admin/targets/achievement?periodId=${month.periodId}&periodKind=MONTH&nodeId=${o.f.nodes.south}`)
        .set(s);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const items = r.body.data.items as { typeCode: string; target: number | null; reason?: string }[];
      return items.find((i) => i.typeCode === types.visits)!;
    };
    const all = await item(null);
    expect(all.target).toBe(40);
    expect(all.reason).not.toBe('NOT_OPEN'); // the admin sees the figures of the KPI
    for (const mobile of ['9100000989', '9100000988'])
      expect(await item(mobile), mobile).toMatchObject({
        target: 40,
        actual: null,
        gap: null,
        achievementPct: null,
        reason: 'NOT_OPEN',
      });
  });
});
