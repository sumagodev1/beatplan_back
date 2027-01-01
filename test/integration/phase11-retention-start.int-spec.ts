import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { D, figureOrg, type FigureOrg, show } from '../fixtures/figure-org.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';

const IST = '+05:30';
const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;

/**
 * Review of the retention that deletes (P11-C62, P11-B218): an emptied day never gets a location figure again, whatever
 * is corrected and however long the organization keeps them since; the first night only notes its day; a run by hand
 * never works on a day that has not begun for the organization. Ann travels 2 km a day from 1 October to 30 November.
 */
describeDb('Phase 11 — retention: safe start, corrections of emptied days, runs by hand', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;

  const keep = (gps: object) =>
    h.owner.tenant.update({
      where: { id: o.tenantId },
      data: { policyDefaults: { gps, insights: { factsRetentionMonths: 30 } }, configVersion: { increment: 1 } },
    });
  const at = (d: string, hhmm: string, only = ['retention']) =>
    h.app.get(InsightsFactsJob).runTenant(o.tenantId, { day: d, hhmm, now: new Date(`${d}T${hhmm}:00${IST}`), only });
  const state = async () => {
    const s = await h.owner.kpiFactState.findUnique({ where: { tenantId: o.tenantId } });
    return { night: day(s?.retentionDay), emptied: day(s?.gpsEmptiedBefore), cut: day(s?.gpsCut) };
  };
  const fact = async (d: string) => {
    const f = await h.owner.kpiDailyFact.findFirstOrThrow({
      where: { tenantId: o.tenantId, userId: o.p.Ann, date: D(d), edition: 'LIVE' },
    });
    const km = f.distanceKm && Number(f.distanceKm);
    return [km, f.expectedMinutes, f.trackedMinutes, f.trackingRule, f.trackingGaps];
  };
  const NONE = [null, null, null, null, null];
  const km = async (d: string) => (await fact(d))[0];
  /** the days as before any night: figures of every day, nothing emptied, `night` done */
  const fresh = async (night: string | null, gps: object = { summaryRetentionMonths: 1 }) => {
    await keep({ summaryRetentionMonths: 13 });
    await h.owner.kpiFactState.update({
      where: { tenantId: o.tenantId },
      data: { retentionDay: null, gpsEmptiedBefore: null, gpsCut: null, nodeMonthsThrough: null, nodeMonthsDay: null },
    });
    await h.owner.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${o.tenantId}::uuid, ${o.p.Ann}::uuid, d::date, 'test'
        FROM generate_series('2026-10-01'::date, '2026-11-30'::date, INTERVAL '1 day') d`;
    await at('2026-12-01', '01:00', ['marks']);
    await h.owner.kpiFactState.update({
      where: { tenantId: o.tenantId },
      data: { retentionDay: night === null ? null : D(night) },
    });
    await keep(gps);
    expect([await km('2026-10-10'), await km('2026-11-14')]).toEqual([2, 2]);
  };
  const correct = async (d: string, reason: string) =>
    h.owner.kpiDirtyMark.create({ data: { tenantId: o.tenantId, userId: o.p.Ann!, date: D(d), reason } });
  const answers = async (d: string) =>
    (
      await o.values(admin, {
        codes: ['distance_travelled', 'tracking_compliance_pct', 'completed_visits'],
        ...{ subject: { kind: 'USER', id: o.p.Ann }, period: { from: d, to: d } },
      })
    ).items.map(show);

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'RST');
    await o.node('Team', 'Root');
    await o.person('Ann', 'Team');
    await h.owner.tenant.update({
      where: { id: o.tenantId },
      data: { createdAt: new Date('2024-01-01T06:00:00Z') },
    });
    await h.owner.$executeRaw`
      INSERT INTO location_daily_summaries (tenant_id, user_id, date, distance_km, samples)
      SELECT ${o.tenantId}::uuid, ${o.p.Ann}::uuid, d::date, 2, 1
        FROM generate_series('2026-10-01'::date, '2026-11-30'::date, INTERVAL '1 day') d`;
    const filled = {
      ...{ backfillFrom: D('2024-01-01'), backfillUntil: D('2024-01-01') },
      ...{ backfillDoneAt: new Date(), productiveDoneAt: new Date() },
    };
    await h.owner.kpiFactState.upsert({
      where: { tenantId: o.tenantId },
      create: { tenantId: o.tenantId, ...filled },
      update: filled,
    });
    admin = await o.start();
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('shorter, night, longer, correction: the emptied day keeps no location figure and answers RETENTION', async () => {
    await fresh('2026-12-14');
    expect(await at('2026-12-15', '02:30')).toMatchObject({ gpsDaysEmptied: expect.any(Number) });
    expect((await state()).emptied).toBe('2026-11-15');
    await keep({ summaryRetentionMonths: 6, rawRetentionDays: 90 });
    // one day still has its summary (a correction of it), one has none any more, one is marked by an old week's closure
    await h.owner.locationDailySummary.updateMany({
      where: { tenantId: o.tenantId, date: D('2026-11-05') },
      data: { distanceKm: 12 },
    });
    await h.owner.locationDailySummary.deleteMany({ where: { tenantId: o.tenantId, date: D('2026-10-30') } });
    await correct('2026-10-30', 'attendance_days');
    await correct('2026-10-12', 'closure');
    // a day that was not emptied is corrected as always
    await h.owner.locationDailySummary.updateMany({
      where: { tenantId: o.tenantId, date: D('2026-11-15') },
      data: { distanceKm: 7 },
    });
    await at('2026-12-15', '03:00', ['marks']);
    for (const d of ['2026-11-05', '2026-10-30', '2026-10-12']) {
      expect(await fact(d), d).toEqual(NONE);
      expect(await answers(d), d).toEqual(['RETENTION', 'RETENTION', '0.00']);
    }
    expect(await km('2026-11-15')).toBe(7);
    await at('2026-12-16', '02:30');
    expect(await answers('2026-11-05')).toEqual(['RETENTION', 'RETENTION', '0.00']);
  });

  it('the same setting, positions kept longer: no 0 minutes until the next night', async () => {
    await fresh('2026-12-14', { summaryRetentionMonths: 1, rawRetentionDays: 90 });
    await at('2026-12-15', '02:30');
    // the nightly job of the positions has deleted the day's summary too: the same setting rules both
    await h.owner.locationDailySummary.deleteMany({ where: { tenantId: o.tenantId, date: D('2026-11-06') } });
    await correct('2026-11-06', 'attendance_days');
    await at('2026-12-15', '03:00', ['marks']);
    expect(await fact('2026-11-06')).toEqual(NONE);
    expect(await answers('2026-11-06')).toEqual(['RETENTION', 'RETENTION', '0.00']);
  });

  it('by hand, for a day that has not begun for the organization: its own today counts', async () => {
    await fresh('2026-12-28');
    await h.owner.tenant.update({ where: { id: o.tenantId }, data: { timezone: 'America/New_York' } });
    try {
      // 29 December, 22:00 in New York
      const now = new Date('2026-12-30T03:00:00Z');
      await h.app
        .get(InsightsFactsJob)
        .runTenant(o.tenantId, { day: '2026-12-30', hhmm: '22:00', now, only: ['retention'] });
      expect([await km('2026-11-28'), await km('2026-11-29')]).toEqual([null, 2]);
      expect(await state()).toEqual({ night: '2026-12-29', emptied: '2026-11-29', cut: '2026-11-29' });
    } finally {
      await h.owner.tenant.update({ where: { id: o.tenantId }, data: { timezone: 'Asia/Kolkata' } });
    }
  });

  it('an update in the daytime: nothing goes that day; the next night from 02:00 deletes', async () => {
    await fresh(null);
    for (const t of ['14:00', '14:05', '23:55']) expect(await at('2026-12-15', t), t).toEqual({});
    expect(await state()).toEqual({ night: '2026-12-15', emptied: null, cut: null });
    for (const t of ['00:05', '01:55']) expect(await at('2026-12-16', t), t).toEqual({});
    expect(await km('2026-10-10')).toBe(2);
    expect(await at('2026-12-16', '02:00')).toMatchObject({ gpsDaysEmptied: expect.any(Number) });
    expect(await km('2026-10-10')).toBeNull();
  });

  it('an update just before midnight and one just after: never before 02:00 of the next day', async () => {
    await fresh(null);
    expect(await at('2026-12-15', '23:58')).toEqual({});
    expect(await at('2026-12-16', '00:03')).toEqual({});
    expect(await km('2026-10-10')).toBe(2);
    expect(await at('2026-12-16', '02:03')).toMatchObject({ gpsDaysEmptied: expect.any(Number) });

    await fresh(null);
    expect(await at('2026-12-16', '00:03')).toEqual({});
    expect((await state()).night).toBeNull();
    // 02:00 of the same day is its first night: it notes the day
    expect(await at('2026-12-16', '02:03')).toEqual({});
    expect([(await state()).night, await km('2026-10-10')]).toEqual(['2026-12-16', 2]);
    expect(await at('2026-12-17', '02:03')).toMatchObject({ gpsDaysEmptied: expect.any(Number) });
  });

  it('the first run by hand for an earlier day notes the real today, so the job does not delete minutes later', async () => {
    await fresh(null);
    const now = new Date(`2026-12-15T14:00:00${IST}`);
    await h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: '2026-12-10', hhmm: '14:00', now, only: ['retention'] });
    expect((await state()).night).toBe('2026-12-15');
    expect(await at('2026-12-15', '14:05')).toEqual({});
    expect(await km('2026-10-10')).toBe(2);
  });

  it('an organization without a state row (created later): the same', async () => {
    await h.owner.kpiFactState.delete({ where: { tenantId: o.tenantId } });
    expect(await at('2026-12-15', '02:30')).toEqual({});
    expect(await state()).toEqual({ night: '2026-12-15', emptied: null, cut: null });
  });
});
