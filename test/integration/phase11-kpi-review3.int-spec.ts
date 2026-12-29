import { randomUUID } from 'node:crypto';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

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
  // helpers of the cases that follow in the next commits of this review
  afterAll(() => void [f, p, visit, cover, pmarks]);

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
});
