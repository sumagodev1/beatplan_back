import { randomUUID } from 'node:crypto';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { FACTS, FactsService } from '../../src/insights/facts/facts.service.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Technical review of B3b (03f5a89): five must-fixes, each proved by a case here that failed before (P11-B42 … B46).
 */
describeDb('Phase 11 B3b technical review — period marks, inputs, oldest marks, customer trigger', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;
  let f: FactsService;
  let p: PrismaService;

  const step = (only: string[], hhmm = '10:00') => job.runTenant(T, { day: A.today, hhmm, only });
  const week = async (end: IsoDay) =>
    (
      await h.owner.planningPeriod.create({
        data: { tenantId: T, kind: 'WEEK', startDate: D(addDays(end, -6)), endDate: D(end) },
      })
    ).id;
  const visit = (day: IsoDay, customerId = A.customerIds[0]!) =>
    h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        customerId,
        userId: A.userId,
        plannedDate: D(day),
        status: 'COMPLETED',
        workflowVersion: 1,
      },
    });
  const cover = async (periodId: string) => {
    const [r] = await h.owner.$queryRaw<{ due: number; visited: number }[]>`
      SELECT COALESCE(sum(coverage_due), 0)::int AS due, COALESCE(sum(coverage_visited), 0)::int AS visited
        FROM kpi_period_facts WHERE period_id = ${periodId}::uuid AND edition = 'LIVE'`;
    return r!;
  };
  const pmarks = (periodId?: string) =>
    h.owner.kpiPeriodMark.count({ where: { tenantId: T, ...(periodId ? { periodId } : {}) } });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RV3');
    T = A.tenantId;
    job = h.app.get(InsightsFactsJob);
    f = h.app.get(FactsService);
    p = h.app.get(PrismaService);
    await h.owner.visit.updateMany({ where: { tenantId: T }, data: { deletedAt: new Date() } });
    await h.owner.customer.updateMany({
      where: { id: { in: A.customerIds } },
      data: { visitEveryDays: 7, assignedUserId: A.userId, createdAt: D('2026-01-01') },
    });
    await step(['rollover', 'marks', 'period'], '00:10');
  }, 120_000);
  afterAll(async () => h?.close());

  it('must 1: a customer created after the end of a period, and one whose status "then" is unknown, never stop the period step', async () => {
    const id = await week(addDays(A.today, -2));
    const history = (customerId: string) =>
      h.owner.customerHistory.create({
        data: {
          tenantId: T,
          customerId,
          version: 2,
          action: 'UPDATED',
          source: 'WEB',
          changes: [{ field: 'status', from: null, to: 'ACTIVE' }],
        },
      });
    // created today, after the end of the period: no history row holds its status at the end
    const late = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        name: 'Late shop',
        status: 'ACTIVE',
        visitEveryDays: 7,
        assignedUserId: A.userId,
      },
    });
    // created long before, but a change after the end says its status was null "then"
    const unknown = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId: T,
        name: 'Unknown then',
        status: 'ACTIVE',
        visitEveryDays: 7,
        createdAt: D('2026-01-01'),
      },
    });
    try {
      await history(late.id);
      await history(unknown.id);
      const r = await step(['marks', 'period']);
      expect(r.stepsFailed ?? 0).toBe(0);
      expect(await h.owner.kpiPeriodKept.count({ where: { periodId: id } })).toBe(1);
      const inputs = await h.owner.kpiPeriodInput.findMany({
        where: { periodId: id, customerId: { in: [late.id, unknown.id] } },
      });
      expect(inputs.map((i) => [i.customerId === unknown.id ? 'unknown' : 'late', i.active])).toEqual([
        ['unknown', false],
      ]);
    } finally {
      await h.owner.customer.updateMany({
        where: { id: { in: [late.id, unknown.id] } },
        data: { deletedAt: new Date() },
      });
    }
  });

  it('must 3a: the process stops inside an old period — its mark stays and the next run calculates it', async () => {
    const id = await week(addDays(A.today, -60));
    await step(['marks', 'period']);
    await visit(addDays(A.today, -63));
    await step(['marks']);
    expect(await pmarks(id)).toBeGreaterThan(0);
    const svc = h.app.get(PeriodFactsService);
    const real = svc.writeBlock.bind(svc);
    const spy = vi
      .spyOn(svc, 'writeBlock')
      .mockImplementation((tx, t, per, ...rest) =>
        per.id === id ? Promise.reject(new Error('process killed')) : real(tx, t, per, ...rest),
      );
    // the block of customers without a person is written by writeNobody since the review should (slices)
    const realNobody = svc.writeNobody.bind(svc);
    const spy2 = vi
      .spyOn(svc, 'writeNobody')
      .mockImplementation((inTx, t, per, ...rest) =>
        per.id === id ? Promise.reject(new Error('process killed')) : realNobody(inTx, t, per, ...rest),
      );
    expect((await step(['period'])).stepsFailed).toBe(1);
    spy.mockRestore();
    spy2.mockRestore();
    expect(await pmarks(id)).toBeGreaterThan(0);
    expect((await step(['period'])).stepsFailed ?? 0).toBe(0);
    expect((await cover(id)).visited).toBe(1);
    expect(await pmarks(id)).toBe(0);
  });

  it('must 3b: a customer deletion that commits while its period is being calculated is not lost', async () => {
    const id = await week(addDays(A.today, -80));
    await p.withTenant(T, (tx) => f.markPeriods(tx, T, A.today, [addDays(A.today, -83)]));
    await step(['period']);
    const before = await cover(id);
    expect(before.due).toBeGreaterThan(0);
    // a mark of the period exists and is being worked off while the deletion is open
    await p.withTenant(T, (tx) => f.markPeriods(tx, T, A.today, [addDays(A.today, -83)]));
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const del = p.withTenant(
      T,
      async (tx) => {
        await tx.customer.updateMany({ where: { id: { in: A.customerIds } }, data: { deletedAt: new Date() } });
        await gate;
      },
      { timeoutMs: 60_000 },
    );
    await sleep(300);
    await step(['period']); // does not see the open deletion
    go();
    await del;
    await step(['period']);
    expect((await cover(id)).due).toBe(0);
    await h.owner.customer.updateMany({ where: { id: { in: A.customerIds } }, data: { deletedAt: null } });
    await step(['marks', 'period']);
    expect(await cover(id)).toEqual(before);
  });

  it('must 4: a chunk takes the oldest fresh marks through the index, before range marks; ranges wait while many are open', async () => {
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    // an older backlog of range expansions, then a fresh change
    await h.owner.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${T}::uuid, ${A.userId}::uuid, ${A.today}::date - d, 'range:1' FROM generate_series(1, 300) d`;
    await h.owner.kpiDirtyMark.create({
      data: { tenantId: T, userId: A.managerId, date: D(A.today), reason: 'visits' },
    });
    await p.withTenant(T, (tx) => f.chunkOnce(tx, T, A.today, 5));
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T, reason: 'visits' } })).toBe(0);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T, reason: 'range:1' } })).toBe(296);
    // the plan reads the index, never the whole backlog. Under RLS the planner may not use the statistics of `reason`
    // for NOT LIKE (not leakproof), so it estimates nearly every row as fresh and chooses by the sizes of the indexes:
    // on a table of 300 rows with an index not yet vacuumed after the deletes above, the primary key and the partial
    // index cost the same within 0.05. With the sizes autovacuum keeps (as in production, where the partial index is a
    // small part of the primary key) the partial index is the cheaper one. As in production the table also holds the
    // marks of other organizations (the tenant equality is leakproof, so its statistics count): without them the
    // choice on 300 rows stayed a coin flip under load (B3c round).
    const other = await seedTestTenant(h, 'RV4');
    await h.owner.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${other.tenantId}::uuid, ${other.userId}::uuid, ${A.today}::date - (d % 400), 'range:1'
        FROM generate_series(1, 20000) d`;
    await h.owner.$executeRawUnsafe('VACUUM (ANALYZE) kpi_dirty_marks');
    const plan = await p.withTenant(
      T,
      (tx) =>
        tx.$queryRaw<{ 'QUERY PLAN': string }[]>`EXPLAIN SELECT user_id, date FROM kpi_dirty_marks
        WHERE tenant_id = ${T}::uuid AND reason NOT LIKE 'range:%' ORDER BY id LIMIT 5`,
    );
    expect(plan.map((x) => x['QUERY PLAN']).join('\n')).toContain('kpi_dirty_marks_fresh_idx');
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: other.tenantId } });
    // a range mark is not expanded while FACTS.rangeBacklog marks of expansions are open
    await h.owner.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${T}::uuid, ${A.userId}::uuid, ${A.today}::date - (d % 400), 'range:1'
        FROM generate_series(1, ${FACTS.rangeBacklog}) d`;
    const rm = await h.owner.kpiRangeMark.create({
      data: {
        tenantId: T,
        userId: null,
        fromDay: D(addDays(A.today, -30)),
        toDay: D(A.today),
        onlyStored: false,
        reason: 'test',
      },
    });
    await f.runRanges((fn) => p.withTenant(T, fn), T);
    expect(await h.owner.kpiRangeMark.findUnique({ where: { id: rm.id } })).not.toBeNull();
    await h.owner.kpiRangeMark.delete({ where: { id: rm.id } });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
  });

  it('must 5: soft-deleting many customers marks each period once, through one row per organization', async () => {
    for (let w = 2; w < 60; w++) await week(addDays(A.today, -7 * w - 100)).catch(() => 0);
    await h.owner.$executeRaw`
      INSERT INTO customers (id, tenant_id, code, name, status, source, created_at, updated_at)
      SELECT gen_random_uuid(), ${T}::uuid, 'BULK-' || g, 'Bulk ' || g, 'ACTIVE', 'SYSTEM', timestamptz '2024-01-01' + g * interval '1 minute', now()
        FROM generate_series(1, 20000) g`;
    await h.owner.kpiPeriodMark.deleteMany({ where: { tenantId: T } });
    // the time of the trigger itself, as EXPLAIN ANALYZE reports it (the update and its other triggers vary with load)
    const plan = await p.withTenant(
      T,
      async (tx) => {
        // a slow trigger fails here instead of running on after the test
        await tx.$executeRaw`SELECT set_config('statement_timeout', '60s', true)`;
        return tx.$queryRaw<
          { 'QUERY PLAN': string }[]
        >`EXPLAIN (ANALYZE) UPDATE customers SET deleted_at = now() WHERE code LIKE 'BULK-%'`;
      },
      { timeoutMs: 120_000 },
    );
    const line = plan.map((x) => x['QUERY PLAN']).find((x) => x.startsWith('Trigger kpi_mark_customer_periods_upd'));
    const ms = Number(/time=([\d.]+)/.exec(line ?? '')?.[1] ?? NaN);
    const periods = await h.owner.planningPeriod.count({
      where: { tenantId: T, kind: { in: ['WEEK', 'MONTH'] }, startDate: { lte: D(A.today) } },
    });
    expect(await pmarks()).toBe(periods);
    expect(ms).toBeLessThan(300);
  }, 120_000);
});
