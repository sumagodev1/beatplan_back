import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { FactsRetention } from '../../src/insights/facts/retention.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { D, figureOrg, type FigureOrg, show } from '../fixtures/figure-org.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';

const [KM, DONE] = ['distance_travelled', 'completed_visits'];
const OCT = { from: '2026-10-01', to: '2026-10-31' };
const NOV = { from: '2026-11-01', to: '2026-11-30' };
const PEOPLE = ['Ann', 'Bob', 'Cid', 'Dee', 'Eve'];

/**
 * The retention that deletes (PHASE11_CONTRACT §2.6, §12.2, P11-C62), from the source to the answer: daily summaries →
 * facts → node months → emptied days → `/kpis/values`. Five people on Below (under Team) travel 2 km a day: 310 km in
 * October, 300 km in November. The requests are made on 2027-01-11; the nights name their own day, which the database
 * does not let lie ahead of its clock.
 */
describeDb('Phase 11 — retention that deletes', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let retention: FactsRetention;
  const byDefault = () => h.app.get(FactsRetention).limits.deletes;

  const keep = (gps: number, facts = 30) =>
    h.owner.tenant.update({
      where: { id: o.tenantId },
      data: {
        policyDefaults: { gps: { summaryRetentionMonths: gps }, insights: { factsRetentionMonths: facts } },
        configVersion: { increment: 1 },
      },
    });
  const night = (day: string, only = ['marks', 'retention']) =>
    h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day, hhmm: '02:30', now: new Date(`${day}T02:30:00+05:30`), only });
  const deleting = async <T>(on: boolean, run: () => Promise<T>) => {
    const was = byDefault();
    retention.limits.deletes = on;
    try {
      return await run();
    } finally {
      retention.limits.deletes = was;
    }
  };
  /** a late correction at its source: the trigger of the summaries marks the day, the job calculates it again */
  const travelled = (name: string, day: string, km: number) =>
    h.owner.locationDailySummary.updateMany({
      where: { tenantId: o.tenantId, userId: o.p[name], date: D(day) },
      data: { distanceKm: km },
    });
  const month = async (name: string) => {
    const r = await h.owner.kpiNodeMonth.findFirst({
      where: { tenantId: o.tenantId, nodeId: o.n[name], month: D(OCT.from) },
    });
    return r && Number(r.distanceKm);
  };
  const fact = (name: string, day: string) =>
    h.owner.kpiDailyFact
      .findFirstOrThrow({ where: { tenantId: o.tenantId, userId: o.p[name], date: D(day), edition: 'LIVE' } })
      .then((r) => r.distanceKm && Number(r.distanceKm));
  /** location figures of persons before `day`, in the facts and in the snapshots of ended periods */
  const before = async (day: string) => {
    const [r] = await h.owner.$queryRaw<{ facts: number; snapshots: number }[]>`
      SELECT (SELECT count(*) FROM kpi_daily_facts f WHERE f.tenant_id = ${o.tenantId}::uuid AND f.date < ${day}::date
                 AND (f.distance_km IS NOT NULL OR f.expected_minutes IS NOT NULL OR f.tracked_minutes IS NOT NULL
                      OR f.tracking_rule IS NOT NULL OR f.tracking_gaps IS NOT NULL))::int AS facts,
             (SELECT count(*) FROM kpi_snapshots s JOIN planning_periods p ON p.id = s.period_id
               WHERE s.tenant_id = ${o.tenantId}::uuid AND p.end_date < ${day}::date AND s.kpi_code = ${KM}
                 AND (s.actual_value IS NOT NULL OR s.gap IS NOT NULL OR s.achievement_pct IS NOT NULL))::int AS snapshots`;
    return r!;
  };
  const ask = async (body: object) =>
    (
      await o.values(admin, { codes: [KM, DONE], subject: { kind: 'NODE', id: o.n.Team }, period: OCT, ...body })
    ).items.map(show);
  const state = () => h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: o.tenantId } });

  beforeAll(async () => {
    h = await createHarness();
    retention = h.app.get(FactsRetention);
    o = await figureOrg(h, 'RON');
    await o.node('Team', 'Root');
    await o.node('Below', 'Team');
    for (const x of PEOPLE) await o.person(x, 'Below');
    const since = { tenantId: o.tenantId, validFrom: D(NOV.from) };
    await h.owner.hierarchyClosureHistory.updateMany({ where: since, data: { validFrom: D('2026-09-01') } });
    await h.owner.nodeUserAssignment.updateMany({
      where: { tenantId: o.tenantId, userId: { in: PEOPLE.map((x) => o.p[x]!) } },
      data: { effectiveFrom: D('2026-09-01') },
    });
    await h.owner.tenant.update({
      where: { id: o.tenantId },
      data: { createdAt: new Date('2024-01-01T06:00:00Z') },
    });
    await keep(2);
    await h.owner.$executeRaw`
      INSERT INTO location_daily_summaries (tenant_id, user_id, date, distance_km, samples)
      SELECT ${o.tenantId}::uuid, u::uuid, d::date, 2, 1
        FROM unnest(${PEOPLE.map((x) => o.p[x]!)}::text[]) u,
             generate_series(${OCT.from}::date, ${NOV.to}::date, INTERVAL '1 day') d`;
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
    const week = { tenantId: o.tenantId, kind: 'WEEK', startDate: D('2026-10-11') };
    const { id } =
      (await h.owner.planningPeriod.findFirst({ where: week })) ??
      (await h.owner.planningPeriod.create({ data: { ...week, endDate: D('2026-10-17'), status: 'CLOSED' } }));
    for (const [kind, subject, code] of [
      ['USER', o.p.Ann, KM],
      ['NODE', o.n.Team, KM],
      ['USER', o.p.Ann, DONE],
    ])
      await h.owner.$executeRaw`
        INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, target_value,
                                   planned_value, actual_value, gap, achievement_pct, frozen)
        VALUES (${randomUUID()}::uuid, ${o.tenantId}::uuid, ${id}::uuid, ${kind}, ${subject}::uuid, ${code}, 100, 90,
                80, -20, 80, true)`;
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('a correction after a month was written reaches its sums in the first night that deletes', async () => {
    // the builds before: the month is written when the cut enters it, and nothing is deleted
    await deleting(false, () => night('2026-12-02'));
    expect([await month('Team'), await month('Below')]).toEqual([310, 310]);
    await travelled('Ann', '2026-10-20', 12);
    await deleting(false, () => night('2026-12-03'));
    expect([await fact('Ann', '2026-10-20'), await month('Team')]).toEqual([12, 310]);

    await travelled('Bob', '2026-10-21', 5);
    // one that is still waiting to be calculated holds the night back: nothing is emptied
    expect(await deleting(true, () => night('2026-12-04', ['retention']))).toEqual({ nodeMonthsWaiting: 1 });
    expect([await fact('Ann', '2026-10-01'), await month('Team')]).toEqual([2, 310]);
    expect(await deleting(true, () => night('2026-12-04'))).toMatchObject({ nodeMonths: 2, gpsDaysEmptied: 15 });
    expect([await month('Team'), await month('Below')]).toEqual([323, 323]);
    expect([await fact('Ann', '2026-10-03'), await fact('Ann', '2026-10-04')]).toEqual([null, 2]);
    expect((await state()).gpsEmptiedBefore).toEqual(D('2026-10-04'));
  });

  it('a month that has lost days keeps the sums of that night, also after a later correction', async () => {
    const at = () =>
      h.owner.kpiNodeMonth
        .findFirstOrThrow({ where: { tenantId: o.tenantId, nodeId: o.n.Team, month: D(OCT.from) } })
        .then((r) => r.computedAt);
    const written = await at();
    await travelled('Cid', '2026-10-25', 9);
    const r = await deleting(true, () => night('2026-12-05'));
    expect(r.nodeMonths).toBeUndefined();
    expect([await fact('Cid', '2026-10-25'), await month('Team'), await at()]).toEqual([9, 323, written]);
  });

  it('a shorter setting: after one night no location figure of a person is older, and the trend of the node still answers', async () => {
    expect(await before('2026-11-06')).toEqual({ facts: expect.any(Number), snapshots: 2 });
    await keep(1);
    expect(await deleting(true, () => night('2026-12-06'))).toMatchObject({ nodeMonths: 2, snapshotsEmptied: 2 });
    expect(await before('2026-11-06')).toEqual({ facts: 0, snapshots: 0 });
    expect(await fact('Ann', '2026-11-06')).toBe(2);
    await deleting(true, () => night('2027-01-01'));
    expect(await before('2026-12-01')).toEqual({ facts: 0, snapshots: 0 });
    // a figure without positions stays
    const done = await h.owner.kpiSnapshot.findFirstOrThrow({ where: { tenantId: o.tenantId, kpiCode: DONE } });
    expect(Number(done.actualValue)).toBe(80);

    const period = { from: OCT.from, to: NOV.to };
    const { items } = await o.values(admin, {
      ...{ codes: [KM], subject: { kind: 'NODE', id: o.n.Team }, period, bucket: 'MONTH' },
    });
    expect([show(items[0]!), ...items[0]!.trend!.map(show as never)]).toEqual(['623.00', '323.00', '300.00']);
    expect((await ask({ subject: { kind: 'USER', id: o.p.Ann } }))[0]).toBe('RETENTION');
  });

  it('a longer time for location data set later: the sums of the node still answer, the emptied days stay unknown', async () => {
    await keep(6);
    expect((await ask({}))[0]).toBe('323.00');
    expect((await ask({ subject: { kind: 'USER', id: o.p.Ann } }))[0]).toBe('RETENTION');
  });

  it('a longer time for the facts set later: a deleted day stays unknown, it is never 0', async () => {
    // the purge functions read the database's own day
    const [{ now, old }] = await h.owner.$queryRaw<[{ now: string; old: string }]>`
      SELECT d::text AS now, (d - INTERVAL '15 months')::date::text AS old
        FROM (SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS d) x`;
    await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions(date_trunc('month', ${old}::date)::date, 1)`;
    // before a person's first day 0 is right
    await h.owner.user.update({ where: { id: o.p.Ann }, data: { createdAt: new Date('2024-02-01T06:00:00Z') } });
    await o.fact('Ann', 'Below', old, { completedVisits: 3 });
    const done = async () => (await ask({ subject: { kind: 'USER', id: o.p.Ann }, period: { from: old, to: old } }))[1];
    await keep(6, 60);
    expect(await done()).toBe('3.00');
    await keep(6, 13);
    await h.owner.kpiFactState.update({ where: { tenantId: o.tenantId }, data: { retentionDay: null } });
    expect(await deleting(true, () => night(now, ['retention']))).toMatchObject({ factDaysPurged: 1 });
    await keep(6, 60);
    expect(await done()).toBe('RETENTION');
  });
});
