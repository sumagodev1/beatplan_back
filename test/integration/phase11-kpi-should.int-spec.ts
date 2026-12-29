import { addDays } from '../../src/common/dates.js';
import { logger } from '../../src/common/logging/logger.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

/** Technical review of B3b, the shoulds (P11-B47 …): each case failed on 6bb6db4. */
describeDb('Phase 11 B3b review — shoulds', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let T: string;
  let job: InsightsFactsJob;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'RVS');
    T = A.tenantId;
    job = h.app.get(InsightsFactsJob);
    await job.runTenant(T, { day: A.today, hhmm: '00:10', only: ['partitions', 'rollover', 'marks'] });
  }, 120_000);
  afterAll(async () => h?.close());

  it('S1: one person-day that cannot be written is set aside and logged; the organization goes on; the rollover tries it again', async () => {
    const users = (await h.owner.user.findMany({ where: { tenantId: T }, select: { id: true } })).map((u) => u.id);
    const bad = { userId: A.userId, date: addDays(A.today, -1) };
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: T } });
    await h.owner.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${T}::uuid, u, ${A.today}::date - d, 'visits' FROM unnest(${users}::uuid[]) u CROSS JOIN generate_series(0, 2) d`;
    await h.owner.$executeRawUnsafe(`
      CREATE FUNCTION zz_rvs_bad() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = '${bad.userId}'::uuid AND NEW.date = DATE '${bad.date}' THEN RAISE EXCEPTION 'bad row'; END IF;
        RETURN NEW;
      END $$`);
    await h.owner.$executeRawUnsafe(
      'CREATE TRIGGER zz_rvs_bad BEFORE INSERT OR UPDATE ON kpi_daily_facts FOR EACH ROW EXECUTE FUNCTION zz_rvs_bad()',
    );
    const errors = vi.spyOn(logger, 'error');
    const t0 = new Date();
    try {
      const r = await job.runTenant(T, { day: A.today, hhmm: '10:00', only: ['marks'] });
      expect(r.stepsFailed ?? 0).toBe(0);
      expect(r.setAside).toBe(1);
      const left = await h.owner.kpiDirtyMark.findMany({ where: { tenantId: T } });
      expect(left.map((m) => [m.userId, m.date.toISOString().slice(0, 10), m.reason])).toEqual([
        [bad.userId, bad.date, 'failed:visits'],
      ]);
      // every other person-day is written
      expect(
        await h.owner.kpiDailyFact.count({
          where: {
            tenantId: T,
            edition: 'LIVE',
            userId: { in: users },
            date: { gte: D(addDays(A.today, -2)) },
            computedAt: { gte: t0 },
          },
        }),
      ).toBe(users.length * 3 - 1);
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: T, userId: bad.userId, date: bad.date }),
        'insights.facts a person-day could not be written: set aside',
      );
      // the next run leaves it aside (no endless retries)
      expect((await job.runTenant(T, { day: A.today, hhmm: '10:05', only: ['marks'] })).stepsFailed ?? 0).toBe(0);
    } finally {
      errors.mockRestore();
      await h.owner.$executeRawUnsafe('DROP TRIGGER zz_rvs_bad ON kpi_daily_facts');
      await h.owner.$executeRawUnsafe('DROP FUNCTION zz_rvs_bad()');
    }
    // the rollover of the next day gives it back; a request does not take it, and does not say fresh while it waits
    // (B3c security audit S3: the stored value with asOf)
    expect(await h.app.get(FactsService).refresh(T, [bad.userId], A.today)).toMatchObject({
      fresh: false,
      asOf: expect.any(Date),
    });
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T, reason: 'failed:visits' } })).toBe(1);
    await job.runTenant(T, { day: addDays(A.today, 1), hhmm: '00:10', only: ['rollover', 'marks'] });
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: T, reason: { startsWith: 'failed:' } } })).toBe(0);
    expect(
      await h.owner.kpiDailyFact.count({
        where: { tenantId: T, edition: 'LIVE', userId: bad.userId, date: D(bad.date), computedAt: { gte: t0 } },
      }),
    ).toBe(1);
  });
});
