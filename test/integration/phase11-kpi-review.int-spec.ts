import { randomUUID } from 'node:crypto';
import { addDays, todayIn } from '../../src/common/dates.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { FactsReader, type FactSubject } from '../../src/insights/facts/facts-reader.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import { buildKpiFix, FIX, type KpiFix } from '../fixtures/kpi-fix.js';
import { createHarness, DEMO_PASSWORD, describeDb, type Harness, webLogin } from '../support/harness.js';

/**
 * Review of B3b (4b29d04), PHASE11_CONTRACT v2.2: the figures stay right outside the fixture's own story. Every case
 * failed on 4b29d04 (logs/b3b-review-before.log) — the numbers in the comments are what it answered.
 */
const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

describeDb('Phase 11 B3b review — later changes reach every stored figure (§2.2–2.8 v2.2)', () => {
  let h: Harness;
  let app: PrismaClient;
  let f: KpiFix;
  let n = 0;
  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
  }, 120_000);
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });
  const run = (only: string[], day: string = FIX.today, now: string = FIX.now) =>
    h.app.get(InsightsFactsJob).runTenant(f.tenantId, { day: day, hhmm: '10:00', now: new Date(now), only });
  const fresh = async () => {
    f = await buildKpiFix(
      h,
      `KRV${++n}`,
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, path, body) =>
        h
          .http()
          .post(`/api/v1${path}`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send(body),
    );
    const r = await run(['marks', 'period']);
    expect(r.stepsFailed ?? 0).toBe(0);
  };
  const answer = (s: FactSubject, from: string, to: string, m: string[]) =>
    withTenantTx(app, f.tenantId, (tx) => h.app.get(FactsReader).daily(tx, s, from as never, to as never, m));
  const read = async (s: FactSubject, from: string, to: string, m: string[]) =>
    [...(await answer(s, from, to, m)).rows.values()][0]!;
  const U = (k: 'A' | 'B' | 'C'): FactSubject => ({ kind: 'USER', ids: [f.users[k]] });
  const N = (id: string, treeKey = 'ORG_REPORTING'): FactSubject => ({ kind: 'NODE', treeKey, ids: [id] });
  const submit = (visit: string, data: object, at: string) =>
    h.owner.formSubmission.create({
      data: {
        tenantId: f.tenantId,
        formKey: 'visit_capture',
        formVersion: 1,
        entityKey: 'visit',
        recordId: f.visits[visit]!,
        data,
        submittedBy: f.users.A,
        operationId: randomUUID(),
        createdAt: new Date(at),
      },
    });

  it('1. a definition that brings a new field: key — stored days answer BUILDING, then the value (was 0)', async () => {
    await fresh();
    for (const v of ['A.mon.c1', 'A.tue.c2'])
      await submit(v, { orderValue: 100, netValue: 70 }, '2027-01-09T12:00:00Z');
    await run(['marks']);
    const k = await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId: f.tenantId, code: 'sales_value' } });
    const next = {
      ...(k.definition as Record<string, unknown>),
      formula: { kind: 'SUM', numerator: { 'field:netValue': 1 }, scale: 1 },
    };
    // what a version written past the service looks like (a seed, an import): the job finds the new key itself
    await h.owner.kpiDefinition.update({
      where: { id: k.id },
      data: { definition: next as never, version: k.version + 1 },
    });
    await h.owner.kpiVersion.create({
      data: {
        tenantId: f.tenantId,
        kpiId: k.id,
        version: k.version + 1,
        definition: next as never,
        effectiveFrom: D('2027-01-01'),
        changeNote: 'restate',
      } as never,
    });
    const before = await answer(U('A'), FIX.from, FIX.to, ['field:netValue', 'completed_visits']);
    expect(before.building).toBeDefined();
    expect(before.rows.get(f.users.A)!['field:netValue']).toBeNull(); // 4b29d04: '0'
    expect(before.rows.get(f.users.A)!.completed_visits).toBe('8'); // other measures keep their value
    const r = await run(['marks']);
    expect(r.stepsFailed ?? 0).toBe(0);
    const after = await answer(U('A'), FIX.from, FIX.to, ['field:netValue']);
    expect(after.building).toBeUndefined();
    expect(after.rows.get(f.users.A)!['field:netValue']).toBe('140');
  });

  it('1. the same through PATCH /admin/kpi-definitions with restateFrom: queued in the request, then the value', async () => {
    await fresh();
    const today = todayIn('Asia/Kolkata');
    const list = (await h.http().get('/api/v1/admin/kpi-definitions').set(f.session.headers)).body.data as {
      code: string;
      version: number;
    }[];
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        customerId: f.customers.c1!,
        userId: f.users.A,
        plannedDate: D(addDays(today, -3)),
        ...f.visitDone,
        outcome: 'COLLECTION',
      },
    });
    await run(['marks'], today, new Date().toISOString());
    const res = await h
      .http()
      .patch('/api/v1/admin/kpi-definitions/order_count')
      .set({ ...f.session.headers, 'Idempotency-Key': randomUUID() })
      .send({
        version: list.find((k) => k.code === 'order_count')!.version,
        formula: { kind: 'SUM', numerator: { 'outcome:COLLECTION': 1 } },
        restateFrom: `${today.slice(0, 7)}-01`,
        reason: 'review',
      });
    expect(res.status).toBe(200);
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: f.tenantId, reason: 'definition' } })).toBe(1); // 4b29d04: no marks
    await run(['marks'], today, new Date().toISOString());
    const from = `${today.slice(0, 7)}-01` < addDays(today, -3) ? `${today.slice(0, 7)}-01` : addDays(today, -3);
    expect((await read(U('A'), from, today, ['outcome:COLLECTION']))['outcome:COLLECTION']).toBe('1'); // 4b29d04: 0
  });

  it('2. a back-dated team change reaches the calculated future days too (up to the last stored day)', async () => {
    await fresh();
    const today = todayIn('Asia/Kolkata');
    const [back, ahead] = [addDays(today, -5), addDays(today, 3)];
    await h.owner.planItem.create({
      data: {
        tenantId: f.tenantId,
        planId: f.plans.A,
        userId: f.users.A,
        itemType: 'VISIT',
        state: 'PLANNED',
        customerId: f.customers.c1!,
        date: D(ahead),
      },
    });
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        customerId: f.customers.c1!,
        userId: f.users.A,
        plannedDate: D(back),
        ...f.visitDone,
      },
    });
    await run(['marks'], today, new Date().toISOString());
    const at = async (node: string) =>
      Promise.all(
        [back, ahead].map(
          async (d) =>
            (await h.owner.kpiDailyFact.findFirst({ where: { tenantId: f.tenantId, userId: f.users.A, date: D(d) } }))
              ?.orgNodeId === node,
        ),
      );
    expect(await at(f.nodes.north)).toEqual([true, true]);
    const a = await h.owner.nodeUserAssignment.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, treeKey: 'ORG_REPORTING' },
    });
    await h.owner.nodeUserAssignment.update({ where: { id: a.id }, data: { effectiveTo: D(addDays(today, -7)) } });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: f.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: f.nodes.south,
        userId: f.users.A,
        isPrimary: true,
        effectiveFrom: D(addDays(today, -6)),
      },
    });
    await run(['marks'], today, new Date().toISOString());
    expect(await at(f.nodes.south)).toEqual([true, true]); // 4b29d04: [true, false]
  });

  it('3. work moved twice: deleting the last follow-up gives at once what a full recalculation gives', async () => {
    await fresh();
    const base = {
      tenantId: f.tenantId,
      planId: f.plans.B,
      userId: f.users.B,
      itemType: 'VISIT',
      customerId: f.customers.b4!,
    };
    const i1 = await h.owner.planItem.create({ data: { ...base, date: D('2027-01-04'), state: 'RESCHEDULED' } });
    await h.owner.planItem.create({
      data: { ...base, date: D('2027-01-05'), state: 'RESCHEDULED', originItemId: i1.id },
    });
    const i3 = await h.owner.planItem.create({
      data: { ...base, date: D('2027-01-08'), state: 'PLANNED', originItemId: i1.id },
    });
    await run(['marks']);
    const q = async () =>
      (
        await Promise.all(['2027-01-04', '2027-01-05', '2027-01-08'].map((d) => read(U('B'), d, d, ['planned_visits'])))
      ).map((r) => r.planned_visits);
    await h.owner.planItem.update({ where: { id: i3.id }, data: { deletedAt: new Date() } });
    await run(['marks']);
    const now = await q();
    for (const d of ['2027-01-04', '2027-01-05', '2027-01-08'])
      await h.owner.kpiDirtyMark.create({
        data: { tenantId: f.tenantId, userId: f.users.B, date: D(d), reason: 'test' },
      });
    await run(['marks']);
    expect(now).toEqual(await q()); // 4b29d04: 1,1,0 against 1,2,0
  });

  it('4. a late visit marks the open week and month that contain its day, however old; coverage changes', async () => {
    await fresh();
    await run(['period'], '2027-01-18', '2027-01-18T05:00:00Z');
    const q = async () =>
      (
        await h.owner.kpiPeriodFact.findMany({
          where: { tenantId: f.tenantId, periodId: f.periods.week, userId: f.users.A },
        })
      ).reduce((s, r) => [s[0]! + r.coverageDue, s[1]! + r.coverageVisited], [0, 0]);
    expect(await q()).toEqual([7, 5]);
    await h.owner.planningPeriod.create({
      data: { tenantId: f.tenantId, kind: 'WEEK', startDate: D('2027-01-18'), endDate: D('2027-01-24') },
    });
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        customerId: f.customers.c3!,
        userId: f.users.A,
        plannedDate: D('2027-01-08'),
        ...f.visitDone,
        completedAt: new Date('2027-01-08T08:00:00Z'),
      },
    });
    const r = await run(['marks', 'period'], '2027-01-20', '2027-01-20T05:00:00Z');
    expect(r.stepsFailed ?? 0).toBe(0);
    expect(await q()).toEqual([7, 6]); // 4b29d04: 7,5
    expect(await h.owner.kpiPeriodMark.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('4. a closed week keeps its CLOSED value; its LIVE row is calculated again', async () => {
    await fresh();
    await h.owner.planningPeriod.update({
      where: { id: f.periods.week },
      data: { closedAt: new Date('2027-01-12T00:00:00Z') },
    });
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        customerId: f.customers.c3!,
        userId: f.users.A,
        plannedDate: D('2027-01-08'),
        ...f.visitDone,
      },
    });
    await run(['marks', 'period'], '2027-01-13', '2027-01-13T05:00:00Z');
    const rows = await h.owner.kpiPeriodFact.findMany({
      where: { tenantId: f.tenantId, periodId: f.periods.week, userId: f.users.A, edition: 'LIVE' },
    });
    expect(rows.reduce((s, r) => s + r.coverageVisited, 0)).toBe(6);
    // the CLOSED copy (written by the closure, B4b; here by hand) stays as it was, daily and period rows
    const closedDays = async () =>
      (
        await h.owner.kpiDailyFact.findMany({
          where: { tenantId: f.tenantId, userId: f.users.A, edition: 'CLOSED' },
        })
      ).reduce((n, x) => n + (x.completedVisits ?? 0), 0);
    const closedCover = async () =>
      (
        await h.owner.kpiPeriodFact.findMany({
          where: { tenantId: f.tenantId, periodId: f.periods.week, userId: f.users.A, edition: 'CLOSED' },
        })
      ).reduce((s, r) => [s[0]! + r.coverageDue, s[1]! + r.coverageVisited], [0, 0]);
    const live = await h.owner.kpiDailyFact.findMany({
      where: { tenantId: f.tenantId, userId: f.users.A, edition: 'LIVE', date: { gte: D(FIX.from), lte: D(FIX.to) } },
    });
    await h.owner.kpiDailyFact.createMany({
      data: live.map((x) => ({
        ...x,
        edition: 'CLOSED',
        dyn: x.dyn as never,
        trackingRule: undefined,
        trackingGaps: undefined,
      })),
    });
    await h.owner.kpiPeriodFact.createMany({
      data: rows.map(({ id: _id, ...x }) => ({ ...x, edition: 'CLOSED' })),
    });
    const before = [await closedDays(), await closedCover()];
    expect(before).toEqual([9, [7, 6]]);
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        customerId: f.customers.c7!,
        userId: f.users.A,
        plannedDate: D('2027-01-08'),
        ...f.visitDone,
      },
    });
    await run(['marks', 'period'], '2027-01-14', '2027-01-14T05:00:00Z');
    expect([await closedDays(), await closedCover()]).toEqual(before);
    expect((await read(U('A'), FIX.from, FIX.to, ['completed_visits'])).completed_visits).toBe('10');
    const liveCover = (
      await h.owner.kpiPeriodFact.findMany({
        where: { tenantId: f.tenantId, periodId: f.periods.week, userId: f.users.A, edition: 'LIVE' },
      })
    ).reduce((s, r) => [s[0]! + r.coverageDue, s[1]! + r.coverageVisited], [0, 0]);
    expect(liveCover).toEqual([7, 7]);
  });

  const cov = async (periodId: string) =>
    (
      await h.owner.kpiPeriodFact.findMany({
        where: { tenantId: f.tenantId, periodId, userId: f.users.A, edition: 'LIVE' },
      })
    ).reduce((s, r) => [s[0]! + r.coverageDue, s[1]! + r.coverageVisited], [0, 0]);
  const month = async (start: string) =>
    (
      await h.owner.planningPeriod.findFirstOrThrow({
        where: { tenantId: f.tenantId, kind: 'MONTH', startDate: D(start) },
      })
    ).id;

  it('second check N5: a request that calculates an old day marks its month too', async () => {
    await fresh();
    await h.owner.planningPeriod.create({
      data: { tenantId: f.tenantId, kind: 'MONTH', startDate: D('2027-02-01'), endDate: D('2027-02-28') },
    });
    await run(['marks', 'period'], '2027-02-05', '2027-02-05T05:00:00Z');
    expect(await cov(await month('2026-12-01'))).toEqual([9, 7]);
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: f.tenantId,
        customerId: f.customers.c3!,
        userId: f.users.A,
        plannedDate: D('2026-12-10'),
        ...f.visitDone,
      },
    });
    expect(await h.app.get(FactsService).refresh(f.tenantId, [f.users.A], '2027-02-05')).toEqual({
      fresh: true,
    });
    expect(await h.owner.kpiPeriodMark.count({ where: { tenantId: f.tenantId } })).toBeGreaterThan(0); // 6f9a88c: 0
    await run(['marks', 'period'], '2027-02-05', '2027-02-05T06:00:00Z');
    expect(await cov(await month('2026-12-01'))).toEqual([9, 8]);
  });

  it('second check N2: a field key longer than 63 bytes reads BUILDING, then its value', async () => {
    await fresh();
    const key = 'k'.repeat(64);
    await submit('A.mon.c1', { orderValue: 1200.5, [key]: 70 }, '2027-01-04T12:00:00Z');
    await run(['marks']);
    const k = await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId: f.tenantId, code: 'sales_value' } });
    const next = {
      ...(k.definition as Record<string, unknown>),
      formula: { kind: 'SUM', numerator: { [`field:${key}`]: 1 }, scale: 1 },
    };
    await h.owner.kpiDefinition.update({
      where: { id: k.id },
      data: { definition: next as never, version: k.version + 1 },
    });
    await h.owner.kpiVersion.create({
      data: {
        tenantId: f.tenantId,
        kpiId: k.id,
        version: k.version + 1,
        definition: next as never,
        effectiveFrom: D('2027-01-01'),
        changeNote: 'long key',
      } as never,
    });
    const q = () => answer(U('A'), FIX.from, FIX.to, [`field:${key}`, 'completed_visits']);
    const before = await q();
    expect(before.building).toBeDefined(); // 6f9a88c: none, value undefined
    expect(before.rows.get(f.users.A)).toEqual({ [`field:${key}`]: null, completed_visits: '8' });
    await run(['marks']);
    const after = await q();
    expect(after.building).toBeUndefined();
    expect(after.rows.get(f.users.A)![`field:${key}`]).toBe('70');
  });

  it('second check N1: a time zone change queues the open days, also those before a closed week', async () => {
    await fresh();
    await h.owner.planningPeriod.create({
      data: { tenantId: f.tenantId, kind: 'WEEK', startDate: D('2026-12-28'), endDate: D('2027-01-03') },
    });
    await h.owner.planningPeriod.update({
      where: { id: f.periods.week },
      data: { closedAt: new Date('2027-01-11T00:00:00Z') },
    });
    await h.owner.tenant.update({ where: { id: f.tenantId }, data: { timezone: 'UTC' } });
    const r = await h.owner.kpiRangeMark.findMany({
      where: { tenantId: f.tenantId, reason: 'timezone' },
      orderBy: { fromDay: 'asc' },
    });
    const span = (x: { fromDay: Date; toDay: Date }) =>
      `${x.fromDay.toISOString().slice(0, 10)}..${x.toDay.toISOString().slice(0, 10)}`;
    const first = (
      await h.owner.kpiDailyFact.findFirstOrThrow({
        where: { tenantId: f.tenantId, edition: 'LIVE' },
        orderBy: { date: 'asc' },
      })
    ).date
      .toISOString()
      .slice(0, 10);
    // every stored day but the closed week 4–10 January (6f9a88c: only the days after it)
    expect(r.map(span)).toEqual([`${first}..2027-01-03`, '2027-01-11..2027-01-12']);
    await run(['marks']);
    expect((await read(U('A'), '2027-01-03', '2027-01-03', ['new_customers'])).new_customers).toBe('1');
  });

  it('second check N7: a deleted customer without a creator leaves its old months', async () => {
    await fresh();
    await h.owner.planningPeriod.create({
      data: { tenantId: f.tenantId, kind: 'MONTH', startDate: D('2027-02-01'), endDate: D('2027-02-28') },
    });
    await run(['marks', 'period'], '2027-02-05', '2027-02-05T05:00:00Z');
    expect((await h.owner.customer.findUniqueOrThrow({ where: { id: f.customers.c1! } })).createdBy).toBeNull();
    expect(await cov(await month('2026-12-01'))).toEqual([9, 7]);
    await h.owner.customer.update({ where: { id: f.customers.c1! }, data: { deletedAt: new Date() } });
    await run(['marks', 'period'], '2027-02-05', '2027-02-05T06:00:00Z');
    expect(await cov(await month('2026-12-01'))).toEqual([8, 6]); // 6f9a88c: 9,7
  });

  it('5. the rollover catches up the days it missed (last ran 11 Jan, next 14 Jan: 11 to 14 Jan)', async () => {
    await fresh();
    await h.owner.planItem.update({ where: { id: f.items['A.tue.c3.next']! }, data: { state: 'REASSIGNED' } });
    await run(['rollover', 'marks']);
    const v = async () => read(U('A'), '2027-01-12', '2027-01-12', ['planned_visits', 'planned_to_date']);
    expect((await v()).planned_to_date).toBe('0'); // a future day on the 11th
    const r = await run(['rollover', 'marks'], '2027-01-14', '2027-01-14T04:30:00Z');
    expect(r.stepsFailed ?? 0).toBe(0);
    expect((await v()).planned_to_date).toBe('1'); // 4b29d04: 0
    const st = await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: f.tenantId } });
    expect(st.rolloverDay?.toISOString().slice(0, 10)).toBe('2027-01-14');
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('6. the latest submission of a form counts; an empty field there is no value', async () => {
    await fresh();
    await submit('A.mon.c1', { orderValue: null }, '2027-01-04T12:00:00Z');
    await run(['marks']);
    expect((await read(U('A'), '2027-01-04', '2027-01-04', ['field:orderValue']))['field:orderValue']).toBe('0'); // 4b29d04: 1200.5
    // a later one with a value counts again
    await submit('A.mon.c1', { orderValue: '800' }, '2027-01-04T13:00:00Z');
    await run(['marks']);
    expect((await read(U('A'), '2027-01-04', '2027-01-04', ['field:orderValue']))['field:orderValue']).toBe('800');
  });

  it('7. only the primary place counts for a territory', async () => {
    await fresh();
    await h.owner.nodeUserAssignment.updateMany({
      where: { tenantId: f.tenantId, userId: f.users.C, treeKey: 'TERRITORY' },
      data: { isPrimary: false },
    });
    await run(['marks']);
    expect((await read(N(f.nodes.t2, 'TERRITORY'), FIX.from, FIX.to, ['completed_visits'])).completed_visits).toBe('0'); // 4b29d04: 6
  });

  it('8. the period step waits for the organization lock that the closure holds', async () => {
    await fresh();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const has = new Promise<void>((r) => (locked = r));
    const closure = h.owner.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kpi-facts:${f.tenantId}`}, 0))`;
        locked();
        await held;
      },
      { timeout: 60_000 },
    );
    await has;
    let done = false;
    const step = run(['period']).then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 1500));
    expect(done).toBe(false); // 4b29d04: the step had finished
    release();
    await closure;
    expect((await step).stepsFailed ?? 0).toBe(0);
  });

  it('time zone of the organization changes: the open days are calculated again in the new zone', async () => {
    await fresh();
    await h.owner.tenant.update({ where: { id: f.tenantId }, data: { timezone: 'UTC' } });
    await run(['marks']);
    // customer n1 of A was verified on 3 Jan 18:40 UTC = 4 Jan 00:10 in Kolkata
    const d = async (day: string) => (await read(U('A'), day, day, ['new_customers'])).new_customers;
    expect([await d('2027-01-03'), await d('2027-01-04')]).toEqual(['1', '0']); // 4b29d04: 1, 1
  });

  it('a customer deactivated after the end of a period stays in it (inputs kept at the end)', async () => {
    await fresh();
    await h.owner.customer.update({ where: { id: f.customers.c1! }, data: { status: 'INACTIVE' } });
    await run(['period'], '2027-01-12', '2027-01-12T05:00:00Z');
    const r = (
      await h.owner.kpiPeriodFact.findMany({
        where: { tenantId: f.tenantId, periodId: f.periods.week, userId: f.users.A },
      })
    ).reduce((s, x) => [s[0]! + x.coverageDue, s[1]! + x.coverageVisited], [0, 0]);
    expect(r).toEqual([7, 5]); // 4b29d04: 6,4
  });

  it('a new published version of the visit workflow queues every stored day', async () => {
    await fresh();
    const wf = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: f.tenantId, key: 'visit', isPublished: true },
      orderBy: { version: 'desc' },
    });
    // as the workflow studio publishes: the current version gives way, the new one is inserted published
    await h.owner.$transaction([
      h.owner.workflowDefinition.updateMany({
        where: { tenantId: f.tenantId, key: 'visit', isPublished: true },
        data: { isPublished: false },
      }),
      h.owner.workflowDefinition.create({
        data: {
          tenantId: f.tenantId,
          key: 'visit',
          version: wf.version + 1,
          isPublished: true,
          definition: wf.definition as never,
          labels: wf.labels as never,
        },
      }),
    ]);
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: f.tenantId, reason: 'workflow' } })).toBe(1);
    expect((await run(['marks'])).stepsFailed ?? 0).toBe(0);
    expect(await h.owner.kpiRangeMark.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });
  it('1. a KPI switched on again: the days calculated while it was off answer BUILDING, then the value', async () => {
    await fresh();
    const k = await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId: f.tenantId, code: 'order_count' } });
    await h.owner.kpiDefinition.update({ where: { id: k.id }, data: { active: false } });
    await h.owner.kpiDirtyMark.create({
      data: { tenantId: f.tenantId, userId: f.users.A, date: D('2027-01-04'), reason: 'test' },
    });
    await run(['marks']); // 4 Jan is calculated without outcome:ORDER
    await h.owner.kpiDefinition.update({ where: { id: k.id }, data: { active: true } });
    const before = await answer(U('A'), FIX.from, FIX.to, ['outcome:ORDER']);
    expect(before.building).toEqual({ from: '2027-01-05' });
    expect(before.rows.get(f.users.A)!['outcome:ORDER']).toBeNull();
    await run(['marks']);
    const after = await answer(U('A'), FIX.from, FIX.to, ['outcome:ORDER']);
    expect(after.building).toBeUndefined();
    expect(after.rows.get(f.users.A)!['outcome:ORDER']).toBe('3');
  });

  it('6. the same field in two different forms of one visit is added', async () => {
    await fresh();
    await h.owner.formSubmission.create({
      data: {
        tenantId: f.tenantId,
        formKey: 'order_extra',
        formVersion: 1,
        entityKey: 'visit',
        recordId: f.visits['A.mon.c1']!,
        data: { orderValue: 99.5 },
        submittedBy: f.users.A,
        operationId: randomUUID(),
        createdAt: new Date('2027-01-04T10:00:00Z'),
      },
    });
    await run(['marks']);
    expect(Number((await read(U('A'), '2027-01-04', '2027-01-04', ['field:orderValue']))['field:orderValue'])).toBe(
      1300,
    );
  });

  const coverA = async (period: string) =>
    (
      await h.owner.kpiPeriodFact.findMany({
        where: { tenantId: f.tenantId, periodId: period, userId: f.users.A, edition: 'LIVE' },
      })
    ).reduce((s, r) => [s[0]! + r.coverageDue, s[1]! + r.coverageVisited], [0, 0]);

  it('coverage inputs: a later change of interval or status leaves an ended period; customer_history takes it back', async () => {
    await fresh();
    // kept at the first run after the end (11 Jan): the interval changes afterwards
    await h.owner.customer.update({ where: { id: f.customers.c3! }, data: { visitEveryDays: 60 } });
    await run(['period'], '2027-01-12', '2027-01-12T05:00:00Z');
    expect(await coverA(f.periods.week)).toEqual([7, 5]);
    // not kept yet (as after an upgrade): the change made after the last day is taken back from customer_history
    await h.owner.kpiPeriodInput.deleteMany({ where: { tenantId: f.tenantId } });
    await h.owner.kpiPeriodKept.deleteMany({ where: { tenantId: f.tenantId } });
    await h.owner.customer.update({ where: { id: f.customers.c1! }, data: { status: 'INACTIVE' } });
    const c1 = await h.owner.customer.findUniqueOrThrow({ where: { id: f.customers.c1! } });
    await h.owner.customerHistory.createMany({
      data: [
        {
          tenantId: f.tenantId,
          customerId: f.customers.c3!,
          version: 90,
          action: 'UPDATED',
          changes: [{ field: 'visitEveryDays', from: 7, to: 60 }],
          source: 'WEB',
          createdAt: new Date('2027-01-11T06:00:00Z'),
        },
        {
          tenantId: f.tenantId,
          customerId: c1.id,
          version: c1.version + 1,
          action: 'DEACTIVATED',
          changes: [{ field: 'status', from: 'ACTIVE', to: 'INACTIVE' }],
          source: 'WEB',
          createdAt: new Date('2027-01-12T06:00:00Z'),
        },
      ],
    });
    await run(['period'], '2027-01-13', '2027-01-13T05:00:00Z');
    expect(await coverA(f.periods.week)).toEqual([7, 5]); // without the history: 6,4 (c1 out), c3 not due
  });

  it('coverage inputs: in the running period a change of the interval counts', async () => {
    await fresh();
    const before = await coverA(f.periods.nextWeek);
    // c1 was last visited on Saturday 9 Jan: every 7 → due on 16 Jan in the running week; every 30 → not due
    await h.owner.customer.update({ where: { id: f.customers.c1! }, data: { visitEveryDays: 30 } });
    await run(['period'], '2027-01-12', '2027-01-12T05:00:00Z');
    expect((await coverA(f.periods.nextWeek))[0]).toBe(before[0]! - 1);
  });

  it('time zone change: days of closed weeks stay; open days are queued', async () => {
    await fresh();
    await h.owner.planningPeriod.update({
      where: { id: f.periods.week },
      data: { closedAt: new Date('2027-01-11T00:00:00Z') },
    });
    await h.owner.tenant.update({ where: { id: f.tenantId }, data: { timezone: 'UTC' } });
    const r = await h.owner.kpiRangeMark.findMany({ where: { tenantId: f.tenantId, reason: 'timezone' } });
    // the open days before and after the closed week 4–10 January, never the days inside it
    expect(r.map((x) => x.toDay.toISOString().slice(0, 10)).sort()).toEqual(['2027-01-03', '2027-01-12']);
    expect(r.map((x) => x.fromDay.toISOString().slice(0, 10)).sort()[1]).toBe('2027-01-11');
    const stored = await h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, date: D('2027-01-04') },
    });
    await run(['marks']);
    const again = await h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: f.tenantId, userId: f.users.A, date: D('2027-01-04') },
    });
    expect(again.computedAt).toEqual(stored.computedAt);
  });
});
