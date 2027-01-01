import { addDays, addMonths, type IsoDay } from '../../src/common/dates.js';
import { TrackingMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const D = (d: string) => new Date(`${d}T00:00:00.000Z`);

/**
 * Positions, summaries and events go by the organization's own day (P11-B218 (6)): in New York it is still the evening
 * before when somebody starts the job by hand for the new day of the server.
 */
describeDb('Phase 11 — the retention of positions started by hand', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  /** 22:00 or 23:00 of `own` in New York */
  let now: Date;
  let own: IsoDay;

  const position = (d: IsoDay) =>
    h.owner.$executeRaw`
      INSERT INTO location_samples (id, tenant_id, user_id, recorded_at, recorded_on, lat, lng, accuracy_m)
      VALUES (gen_random_uuid(), ${A.tenantId}::uuid, ${A.userId}::uuid, ${new Date(`${d}T17:00:00Z`)}, ${d}::date, 40.7,
              -74, 10)`;
  const summary = (d: IsoDay) =>
    h.owner.$executeRaw`
      INSERT INTO location_daily_summaries (tenant_id, user_id, date, distance_km, samples)
      VALUES (${A.tenantId}::uuid, ${A.userId}::uuid, ${d}::date, 2, 1)`;
  const left = async () => ({
    positions: (
      await h.owner.locationSample.findMany({ where: { tenantId: A.tenantId }, orderBy: { recordedOn: 'asc' } })
    ).map((x) => x.recordedOn.toISOString().slice(0, 10)),
    oldSummaries: (
      await h.owner.locationDailySummary.findMany({
        where: { tenantId: A.tenantId, date: { lt: D(addDays(own, -60)) } },
        orderBy: { date: 'asc' },
      })
    ).map((x) => x.date.toISOString().slice(0, 10)),
  });
  const run = (day: IsoDay) =>
    h.app.get(TrackingMaintenanceJob).runTenant(A.tenantId, { day, now, only: ['retention'] });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'TBH');
    now = new Date(`${A.today}T03:00:00Z`);
    own = addDays(A.today, -1);
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        timezone: 'America/New_York',
        policyDefaults: { gps: { rawRetentionDays: 30, summaryRetentionMonths: 13 } },
        configVersion: { increment: 1 },
      },
    });
  }, 120_000);
  afterAll(() => h?.close());

  it('the day of the server has not begun for the organization: no position, no summary a day too early', async () => {
    const [cut, old] = [addDays(own, -30), addMonths(own, -13)];
    for (const d of [addDays(cut, -1), cut, addDays(cut, 1)]) await position(d);
    for (const d of [addDays(old, -1), old, addDays(old, 1)]) await summary(d);
    expect(await run(A.today)).toMatchObject({ purgedSamples: 1, purgedSummaries: 1 });
    const kept = { positions: [cut, addDays(cut, 1)], oldSummaries: [old, addDays(old, 1)] };
    expect(await left()).toEqual(kept);

    // a day far ahead (a typing mistake) is no reason to delete more, nor to drop partitions of everybody
    expect(await run('2099-01-01')).toMatchObject({ purgedSamples: 0, purgedSummaries: 0 });
    expect(await left()).toEqual(kept);
  });

  it('an earlier day stays that day', async () => {
    const before = await left();
    expect(await run(addDays(own, -5))).toMatchObject({ purgedSamples: 0, purgedSummaries: 0 });
    expect(await left()).toEqual(before);
  });
});
