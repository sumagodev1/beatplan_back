import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import {
  countEach,
  countedItemsCte,
  countedVisitsCte,
  itemMeasures,
  visitMeasures,
} from '../../src/insights/facts/counted-sql.js';
import { FactsReader, type FactSubject } from '../../src/insights/facts/facts-reader.js';
import { FactsService } from '../../src/insights/facts/facts.service.js';
import { PeriodFactsService } from '../../src/insights/facts/period-facts.service.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { KpiEngine, livePlanKeys, type Subject } from '../../src/planning/kpi-engine.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  addKpiFixB3c,
  buildKpiFix,
  buildKpiFixP,
  FIX,
  type KpiFix,
  type KpiFixP,
  lateVisitOfB,
} from '../fixtures/kpi-fix.js';
import { expectSameCoverage } from '../support/coverage.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * KPI-FIX (PHASE11_CONTRACT §2.10), the parts of B3b: daily facts of plans, visits, forms and customers, and the period
 * facts (coverage), for persons, reporting nodes (team of the day) and territory nodes. Every expected number is
 * typed from §2.10, never calculated here. The source records are written by the fixture; the facts come from the
 * marks their triggers wrote and the job steps `marks` and `period` (today = Monday 2027-01-11).
 */
const DAILY = [
  'planned_visits',
  'completed_planned_visits',
  'missed_visits',
  'pending_visits',
  'carry_forward_count',
  'unplanned_visits',
  'completed_visits',
  'productive_visits',
  'new_customers',
  'planned_activities',
  'activities_done',
  'planned_to_date',
  'field:orderValue',
  'field:collectionAmount',
  'outcome:ORDER',
] as const;
const PERIOD = ['coverage_due', 'coverage_visited', 'coverage_planned', 'visited_not_due', 'no_frequency'] as const;

/** planned, done planned, missed, pending, carried, unplanned, completed, productive (§2.10 "Visits") */
const visitRow = (r: Record<string, string | null>) =>
  [
    'planned_visits',
    'completed_planned_visits',
    'missed_visits',
    'pending_visits',
    'carry_forward_count',
    'unplanned_visits',
    'completed_visits',
    'productive_visits',
  ].map((k) => Number(r[k]));

/**
 * Every single stored day of A, B and C (B3b review: not only the week), the non-zero measures of each person-day.
 * Typed from §2.10 and checked against the coordinator's independent calculation (found.txt: 26 person-days, 0
 * differences); step 2a changes only B on 7 January.
 */
const DAYS: Record<string, Record<string, number>> = {
  'A|2026-12-09': { completed_visits: 1, unplanned_visits: 1 },
  'A|2026-12-20': { completed_visits: 1, unplanned_visits: 1 },
  'A|2026-12-21': { completed_visits: 1, unplanned_visits: 1 },
  'A|2026-12-24': { completed_visits: 1, unplanned_visits: 1 },
  'A|2026-12-28': { completed_visits: 2, unplanned_visits: 2, new_customers: 1 },
  'A|2026-12-31': { completed_visits: 1, unplanned_visits: 1 },
  'A|2027-01-03': { completed_visits: 1, unplanned_visits: 1 },
  'A|2027-01-04': {
    planned_visits: 1,
    planned_to_date: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
    'outcome:ORDER': 1,
    'field:orderValue': 1200.5,
    new_customers: 1,
  },
  'A|2027-01-05': {
    planned_visits: 2,
    planned_to_date: 2,
    missed_visits: 1,
    carry_forward_count: 1,
    planned_activities: 1,
    activities_done: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
    'outcome:ORDER': 1,
    'field:orderValue': 750,
  },
  'A|2027-01-06': { rescheduled_visits: 1, completed_visits: 1, unplanned_visits: 1, new_customers: 1 },
  'A|2027-01-07': {
    planned_visits: 3,
    planned_to_date: 3,
    missed_visits: 1,
    completed_visits: 2,
    completed_planned_visits: 2,
    productive_visits: 2,
    'outcome:ORDER': 1,
    'field:orderValue': 450.25,
    'field:collectionAmount': 2000,
  },
  'A|2027-01-08': { planned_activities: 1, completed_visits: 1, unplanned_visits: 1 },
  'A|2027-01-09': {
    planned_visits: 3,
    planned_to_date: 3,
    pending_visits: 1,
    completed_visits: 2,
    completed_planned_visits: 2,
    productive_visits: 1,
  },
  'A|2027-01-11': { new_customers: 1 },
  'A|2027-01-12': { planned_visits: 1 },
  'B|2027-01-04': {
    planned_visits: 1,
    planned_to_date: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
    'outcome:ORDER': 1,
    'field:orderValue': 1000,
  },
  'B|2027-01-05': { planned_visits: 1, planned_to_date: 1, completed_visits: 1, completed_planned_visits: 1 },
  'B|2027-01-06': {
    planned_visits: 2,
    planned_to_date: 2,
    missed_visits: 2,
    planned_activities: 1,
    activities_done: 1,
  },
  'B|2027-01-07': { planned_visits: 1, planned_to_date: 1, pending_visits: 1 },
  'B|2027-01-09': { planned_visits: 1, planned_to_date: 1, completed_visits: 1, completed_planned_visits: 1 },
  'C|2027-01-04': { planned_visits: 1, planned_to_date: 1, completed_visits: 1, completed_planned_visits: 1 },
  'C|2027-01-05': {
    planned_visits: 1,
    planned_to_date: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
  },
  'C|2027-01-06': {
    planned_visits: 2,
    planned_to_date: 2,
    missed_visits: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
    'outcome:ORDER': 1,
    'field:orderValue': 500,
    'field:collectionAmount': 1500,
  },
  'C|2027-01-07': {
    planned_visits: 2,
    planned_to_date: 2,
    carry_forward_count: 1,
    completed_visits: 2,
    completed_planned_visits: 1,
    unplanned_visits: 1,
    new_customers: 1,
  },
  'C|2027-01-09': {
    planned_visits: 2,
    planned_to_date: 2,
    pending_visits: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
    'outcome:ORDER': 1,
    'field:orderValue': 300,
  },
  'C|2027-01-12': { planned_visits: 1 },
};
const DAYS_2A: Record<string, Record<string, number>> = {
  ...DAYS,
  'B|2027-01-07': {
    planned_visits: 1,
    planned_to_date: 1,
    completed_visits: 1,
    completed_planned_visits: 1,
    productive_visits: 1,
  },
};
const FACT_COLUMNS = [
  'plannedVisits',
  'plannedToDate',
  'completedVisits',
  'completedPlannedVisits',
  'unplannedVisits',
  'productiveVisits',
  'missedVisits',
  'pendingVisits',
  'carryForwardCount',
  'rescheduledVisits',
  'reassignedVisits',
  'plannedActivities',
  'activitiesDone',
  'newCustomers',
] as const;

const ROW = [
  'planned_visits',
  'completed_planned_visits',
  'missed_visits',
  'pending_visits',
  'completed_visits',
  'productive_visits',
  'field:orderValue',
  'outcome:ORDER',
  'field:collectionAmount',
  'new_customers',
];
/** The same figures of the week from {@link KpiEngine} (source records, no facts), by the id of the subject. */
async function engineRows(h: Harness, app: PrismaClient, tenantId: string, subjects: Subject[]) {
  const m = await withTenantTx(app, tenantId, async (tx) => {
    const engine = h.app.get(KpiEngine);
    const defs = await engine.definitions(tx);
    return engine.measuresMany(tx, subjects, FIX.from, FIX.to, defs, FIX.today);
  });
  return (id: string) => {
    const s = subjects.find((x) => x.id === id)!;
    const r = m.get(`${s.kind}:${id}`)!;
    return ROW.map((k) => r[k] ?? 0);
  };
}

/**
 * The rows that reports show (§4.2a: counted items and visits of a period, read without the facts) added up by person
 * and day, and the stored facts of the same days: both without the days where all is 0.
 */
async function listedAndStored(app: PrismaClient, tenantId: string) {
  const [from, to] = ['2026-12-01', '2027-01-31'];
  const items = itemMeasures(FIX.today);
  const names = [...Object.keys(items), ...Object.keys(visitMeasures)].sort();
  const key = (x: { user_id: string; date: string }) => `${x.user_id}|${x.date}`;
  type Counted = { user_id: string; date: string } & Record<string, number>;
  return withTenantTx(app, tenantId, async (tx) => {
    const planned = await tx.$queryRaw<Counted[]>`
      WITH ${countedItemsCte(await livePlanKeys(tx), Prisma.sql`plan_items i`, Prisma.sql`AND i.date BETWEEN ${from}::date AND ${to}::date AND i.user_id IS NOT NULL`)}
      SELECT user_id::text, date::text, ${countEach(items)} FROM ii GROUP BY 1, 2`;
    const done = await tx.$queryRaw<Counted[]>`
      WITH ${countedVisitsCte(Prisma.sql`visits v`, Prisma.sql`AND v.planned_date BETWEEN ${from}::date AND ${to}::date`)}
      SELECT user_id::text, date::text, ${countEach(visitMeasures)} FROM vv GROUP BY 1, 2`;
    const listed: Record<string, Record<string, number>> = {};
    for (const x of [...planned, ...done])
      for (const m of names) if (x[m]) listed[key(x)] = { ...listed[key(x)], [m]: x[m] };
    const facts = await tx.$queryRaw<Counted[]>`
      SELECT user_id::text, date::text, ${Prisma.raw(names.map((m) => `${m}::int`).join(', '))} FROM kpi_daily_facts
       WHERE edition = 'LIVE' AND date BETWEEN ${from}::date AND ${to}::date`;
    const stored: Record<string, Record<string, number>> = {};
    for (const x of facts) for (const m of names) if (x[m]) stored[key(x)] = { ...stored[key(x)], [m]: x[m] };
    return { listed, stored };
  });
}

describeDb('Phase 11 B3b — KPI-FIX daily and period facts (§2.10)', () => {
  let h: Harness;
  let app: PrismaClient;
  let f: KpiFix;
  const http = async (s: WebSession, _m: 'post', path: string, body: object) =>
    h
      .http()
      .post(`/api/v1${path}`)
      .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
      .send(body);

  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    f = await buildKpiFix(h, 'KFX', (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD), http);
    await addKpiFixB3c(h, f);
  }, 120_000);
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const job = () => h.app.get(InsightsFactsJob);
  const runSteps = (only: string[]) =>
    job().runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only });
  const read = (s: FactSubject, from: string = FIX.from, to: string = FIX.to) =>
    withTenantTx(app, f.tenantId, (tx) => h.app.get(FactsReader).daily(tx, s, from as never, to as never, [...DAILY]));
  const one = async (s: FactSubject, from?: string, to?: string) => {
    const r = await read(s, from, to);
    expect(r.building).toBeUndefined();
    return [...r.rows.values()][0]!;
  };
  const cover = async (s: FactSubject) => {
    const r = await withTenantTx(app, f.tenantId, (tx) =>
      h.app.get(FactsReader).period(tx, s, f.periods.week, FIX.to, [...PERIOD]),
    );
    const x = [...r.rows.values()][0]!;
    return [Number(x.coverage_due), Number(x.coverage_visited), Number(x.coverage_planned)];
  };
  const USER = (id: string): FactSubject => ({ kind: 'USER', ids: [id] });
  const NODE = (tree: string, id: string): FactSubject => ({ kind: 'NODE', treeKey: tree, ids: [id] });

  it('the source writes left marks for every person and day they touch; the job turns them into facts and leaves none', async () => {
    const marks = await h.owner.kpiDirtyMark.findMany({
      where: { tenantId: f.tenantId, userId: { in: Object.values(f.users) } },
      select: { userId: true, date: true },
    });
    const days = new Set(marks.map((m) => `${m.userId}|${m.date.toISOString().slice(0, 10)}`));
    for (const [who, d] of [
      ['A', '2027-01-04'],
      ['A', '2027-01-09'],
      ['B', '2027-01-07'],
      ['C', '2027-01-07'],
      ['C', '2027-01-05'], // n6 created by C on the 5th (organization day)
      ['A', '2027-01-04'], // n1 verified 18:40 UTC on the 3rd = 4 January in Kolkata
    ] as const)
      expect(days.has(`${f.users[who]}|${d}`), `${who} ${d}`).toBe(true);
    const r = await runSteps(['marks', 'period']);
    expect(r.stepsFailed ?? 0).toBe(0);
    expect(r.factDays).toBeGreaterThan(0);
    expect(await h.owner.kpiDirtyMark.count({ where: { tenantId: f.tenantId } })).toBe(0);
  });

  it('dyn measures come from the active definitions (sales, collection, orders)', async () => {
    const keys = await withTenantTx(
      app,
      f.tenantId,
      async (tx) => (await h.app.get(FactsService).context(tx, f.tenantId, FIX.today)).dynKeys,
    );
    expect(keys).toEqual(expect.arrayContaining(['field:collectionAmount', 'field:orderValue', 'outcome:ORDER']));
  });

  it('visits per person, per team of the day and for Root (§2.10 "Visits")', async () => {
    const { A, B, C } = f.users;
    const { north, south, root } = f.nodes;
    expect(visitRow(await one(USER(A)))).toEqual([9, 6, 2, 1, 1, 2, 8, 5]);
    expect(visitRow(await one(USER(B)))).toEqual([6, 3, 2, 1, 0, 0, 3, 1]);
    expect(visitRow(await one(USER(C), FIX.from, '2027-01-06'))).toEqual([4, 3, 1, 0, 0, 0, 3, 2]);
    expect(visitRow(await one(USER(C), '2027-01-07', FIX.to))).toEqual([4, 2, 0, 1, 1, 1, 3, 1]);
    expect(visitRow(await one(USER(C)))).toEqual([8, 5, 1, 1, 1, 1, 6, 3]);
    expect(visitRow(await one(NODE('ORG_REPORTING', north)))).toEqual([19, 12, 5, 2, 1, 2, 14, 8]);
    expect(visitRow(await one(NODE('ORG_REPORTING', south)))).toEqual([4, 2, 0, 1, 1, 1, 3, 1]);
    expect(visitRow(await one(NODE('ORG_REPORTING', root)))).toEqual([23, 14, 5, 3, 2, 3, 17, 9]);
    expect(visitRow(await one({ kind: 'ORG' }))).toEqual([23, 14, 5, 3, 2, 3, 17, 9]);
    // a finished week: planned to date = planned
    expect((await one(NODE('ORG_REPORTING', root))).planned_to_date).toBe('23');
  });

  it('the engine of the targets calculates the same from the source records (§2.9: X3, X5, X7, X15 to X17)', async () => {
    const { A, B, C } = f.users;
    const { north, south, root } = f.nodes;
    const e = await engineRows(h, app, f.tenantId, [
      ...[A, B, C].map((id) => ({ kind: 'USER' as const, id })),
      ...[north, south, root].map((id) => ({ kind: 'NODE' as const, id })),
    ]);
    // planned, done planned, missed, pending, completed, productive, sales, orders, collection, new customers
    expect(e(A)).toEqual([9, 6, 2, 1, 8, 5, 2400.75, 3, 2000, 2]);
    expect(e(B)).toEqual([6, 3, 2, 1, 3, 1, 1000, 1, 0, 0]);
    expect(e(C)).toEqual([8, 5, 1, 1, 6, 3, 800, 2, 1500, 1]);
    // C changed from North to South on Thursday: each day once, in the team of that day
    expect(e(north)).toEqual([19, 12, 5, 2, 14, 8, 3900.75, 5, 3500, 2]);
    expect(e(south)).toEqual([4, 2, 0, 1, 3, 1, 300, 1, 0, 1]);
    expect(e(root)).toEqual([23, 14, 5, 3, 17, 9, 4200.75, 6, 3500, 3]);
  });

  it('sales, orders, collection, new customers and activities (§2.10)', async () => {
    const { A, B, C } = f.users;
    const { north, south, root } = f.nodes;
    const pick = (r: Record<string, string | null>) => [
      r['field:orderValue'],
      r['outcome:ORDER'],
      r['field:collectionAmount'],
      r.new_customers,
      r.activities_done,
    ];
    expect(pick(await one(USER(A)))).toEqual(['2400.75', '3', '2000', '2', '1']);
    expect(pick(await one(USER(B)))).toEqual(['1000', '1', '0', '0', '1']);
    expect((await one(USER(A))).planned_activities).toBe('2');
    expect(pick(await one(NODE('ORG_REPORTING', north)))).toEqual(['3900.75', '5', '3500', '2', '2']);
    expect(pick(await one(NODE('ORG_REPORTING', south)))).toEqual(['300', '1', '0', '1', '0']);
    expect(pick(await one(NODE('ORG_REPORTING', root)))).toEqual(['4200.75', '6', '3500', '3', '2']);
    expect((await one(USER(C))).new_customers).toBe('1');
  });

  it('by the territory place of the person (RPT-17 basis): T1 and T2', async () => {
    const { t1, t2 } = f.nodes;
    const t = async (id: string) => {
      const r = await one(NODE('TERRITORY', id));
      return [r.completed_visits, r.missed_visits, r['field:orderValue'], r.new_customers];
    };
    expect(await t(t1)).toEqual(['11', '4', '3400.75', '2']);
    expect(await t(t2)).toEqual(['6', '1', '800', '1']);
  });

  it('coverage by person, by team on the last day, by customer territory (§2.10 "Coverage %")', async () => {
    const { A, B, C } = f.users;
    const { north, south, root, area, t1, t2 } = f.nodes;
    // [due, covered, planned]
    expect(await cover(USER(A))).toEqual([7, 5, 6]);
    expect(await cover(USER(B))).toEqual([4, 2, 3]);
    expect(await cover(USER(C))).toEqual([5, 4, 4]);
    expect(await cover(NODE('ORG_REPORTING', north))).toEqual([11, 7, 9]);
    expect(await cover(NODE('ORG_REPORTING', south))).toEqual([5, 4, 4]);
    expect(await cover(NODE('ORG_REPORTING', root))).toEqual([16, 11, 13]);
    expect((await cover(NODE('TERRITORY', t1))).slice(0, 2)).toEqual([11, 6]);
    expect((await cover(NODE('TERRITORY', t2))).slice(0, 2)).toEqual([6, 5]);
    expect((await cover(NODE('TERRITORY', area))).slice(0, 2)).toEqual([17, 11]);
    expect((await cover({ kind: 'ORG' })).slice(0, 2)).toEqual([17, 11]);
    const rowsA = await h.owner.kpiPeriodFact.findMany({
      where: { tenantId: f.tenantId, periodId: f.periods.week, userId: A, edition: 'LIVE' },
    });
    expect(rowsA.reduce((n, r) => n + r.visitedNotDue, 0)).toBe(1);
    expect(rowsA.reduce((n, r) => n + r.noFrequency, 0)).toBe(1);
  });

  /** §2.10 v2.3, the B3c measures of the week by person, team of the day and Root (typed, never calculated). */
  const B3C = [
    'working_day',
    'attended_days',
    'half_days',
    'absent_days',
    'leave_days',
    'late_days',
    'worked_off_days',
    'tasks_due',
    'tasks_closed',
    'tasks_on_time',
    'approvals_decided',
    'approval_minutes',
    'distance_km',
    'expected_minutes',
    'tracked_minutes',
    'expense_approved',
    'late_minutes',
    'worked_minutes',
    'early_exit_days',
  ] as const;
  const b3c = async (s: FactSubject) => {
    const r = await withTenantTx(app, f.tenantId, (tx) =>
      h.app.get(FactsReader).daily(tx, s, FIX.from, FIX.to, [...B3C]),
    );
    const x = [...r.rows.values()][0]!;
    return Object.fromEntries(B3C.map((k) => [k, Number(x[k])]));
  };
  it('attendance, tasks, approvals, distance, tracking and claims by person, team of the day and Root (§2.10 v2.3)', async () => {
    const { A, B, C } = f.users;
    // working, attended, half, absent, leave, late, worked off | tasks due, closed, on time | approvals, minutes |
    // km | expected, tracked | expense | late minutes, worked minutes (stay on an ABSENT day and a day off), early exits
    const row = (...v: number[]) => Object.fromEntries(B3C.map((k, i) => [k, v[i]]));
    expect(await b3c(USER(A))).toEqual(row(5, 4, 1, 1, 0, 1, 1, 5, 3, 2, 3, 360, 40, 2000, 1800, 550.5, 40, 2000, 0));
    expect(await b3c(USER(B))).toEqual(row(5, 3, 1, 0.5, 1.5, 0, 0, 2, 2, 2, 1, 60, 26.5, 1200, 900, 120, 0, 1200, 0));
    expect(await b3c(USER(C))).toEqual(row(5, 4, 0, 1, 0, 0, 0, 3, 1, 1, 1, 600, 25.125, 2100, 1350, 300, 0, 2100, 1));
    expect(await b3c(NODE('ORG_REPORTING', f.nodes.north))).toEqual(
      row(13, 10, 2, 1.5, 1.5, 1, 1, 8, 5, 4, 4, 420, 86.5, 4700, 3900, 880.5, 40, 4700, 0),
    );
    expect(await b3c(NODE('ORG_REPORTING', f.nodes.south))).toEqual(
      row(2, 1, 0, 1, 0, 0, 0, 2, 1, 1, 1, 600, 5.125, 600, 150, 90, 0, 600, 1),
    );
    expect(await b3c(NODE('ORG_REPORTING', f.nodes.root))).toEqual(
      row(15, 11, 2, 2.5, 1.5, 1, 1, 10, 6, 5, 5, 1020, 91.625, 5300, 4050, 970.5, 40, 5300, 1),
    );
    // §2.10 percentages from these sums: Attendance A 80.00, B 60.00, C 80.00, North 76.92, South 50.00, Root 73.33;
    // Task completion A 60.00, B 100.00, C 33.33, North 62.50, South 50.00, Root 60.00; Approval turnaround A 120.00,
    // North 105.00, Root 204.00; Tracking compliance A 90.00, B 75.00, C 64.29, North 82.98, South 25.00, Root 76.42

    // every person-day of A, B and C in the week with a B3c value ≠ 0, for the independent comparison
    // (.local/kpi-fix-b3c.json)
    const who = Object.fromEntries(Object.entries(f.users).map(([k, v]) => [v, k]));
    const camel = (x: string) => x.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
    const rows = await h.owner.kpiDailyFact.findMany({
      where: {
        tenantId: f.tenantId,
        edition: 'LIVE',
        userId: { in: Object.values(f.users) },
        date: { gte: new Date(`${FIX.from}T00:00:00Z`), lte: new Date(`${FIX.to}T00:00:00Z`) },
      },
      orderBy: [{ userId: 'asc' }, { date: 'asc' }],
    });
    const got: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      const o: Record<string, number> = {};
      for (const k of B3C) {
        const v = Number((r as unknown as Record<string, unknown>)[camel(k)]);
        if (v) o[k] = v;
      }
      if (Object.keys(o).length) got[`${who[r.userId]}|${r.date.toISOString().slice(0, 10)}`] = o;
    }
    mkdirSync('.local', { recursive: true });
    writeFileSync(
      '.local/kpi-fix-b3c.json',
      `${JSON.stringify(Object.fromEntries(Object.entries(got).sort()), null, 1)}\n`,
    );
  });

  const everyDay = async () => {
    const who = Object.fromEntries(Object.entries(f.users).map(([k, v]) => [v, k]));
    const rows = await h.owner.kpiDailyFact.findMany({
      where: { tenantId: f.tenantId, edition: 'LIVE', userId: { in: Object.values(f.users) } },
    });
    const snake = (x: string) => x.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const got: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      const o: Record<string, number> = {};
      for (const c of FACT_COLUMNS) if (Number(r[c])) o[snake(c)] = Number(r[c]);
      for (const [k, v] of Object.entries((r.dyn ?? {}) as Record<string, unknown>)) if (Number(v)) o[k] = Number(v);
      if (Object.keys(o).length) got[`${who[r.userId]}|${r.date.toISOString().slice(0, 10)}`] = o;
    }
    return got;
  };

  it('every single day of A, B and C, not only the week (B3b review)', async () => {
    expect(await everyDay()).toEqual(DAYS);
  });

  it('the counted items and visits one by one are the same figures (§4.2a)', async () => {
    const { listed, stored } = await listedAndStored(app, f.tenantId);
    expect(Object.keys(stored).length).toBeGreaterThan(20);
    expect(listed).toEqual(stored);
  });

  it('the figures do not depend on the chunk size: every day again in chunks of 3 person-days', async () => {
    const svc = h.app.get(FactsService);
    const keep = { ...svc.limits };
    const limits: number[] = [];
    const spy = vi.spyOn(svc, 'chunkOnce');
    spy.mockImplementation(async function (this: FactsService, tx, t, d, limit) {
      limits.push(limit);
      return FactsService.prototype.chunkOnce.call(this, tx, t, d, limit);
    });
    Object.assign(svc.limits, { min: 3, max: 3, first: 3 });
    try {
      await withTenantTx(app, f.tenantId, (tx) =>
        svc.markRange(tx, f.tenantId, 'ALL', '2026-12-01', FIX.today, 'test:chunk-size'),
      );
      expect((await runSteps(['marks', 'period'])).stepsFailed ?? 0).toBe(0);
    } finally {
      spy.mockRestore();
      Object.assign(svc.limits, keep);
    }
    expect(limits.length).toBeGreaterThan(20);
    expect(new Set(limits)).toEqual(new Set([3]));
    expect(await everyDay()).toEqual(DAYS);
    expect(await cover(NODE('ORG_REPORTING', f.nodes.root))).toEqual([16, 11, 13]);
  });

  it('step 2a: B’s pending visit of Thursday arrives late, completed — marks, job, new values; coverage and sales stay', async () => {
    const { B } = f.users;
    const { north, south, root } = f.nodes;
    await lateVisitOfB(h, f);
    expect(
      await h.owner.kpiDirtyMark.count({ where: { tenantId: f.tenantId, userId: B, date: new Date('2027-01-07') } }),
    ).toBeGreaterThan(0);
    const r = await runSteps(['marks', 'period']);
    expect(r.stepsFailed ?? 0).toBe(0);
    const b = visitRow(await one(USER(B)));
    expect([b[1], b[2], b[3], b[4], b[6], b[7]]).toEqual([4, 2, 0, 0, 4, 2]);
    const pick = (x: number[]) => [x[1], x[2], x[3], x[4], x[6], x[7]];
    expect(pick(visitRow(await one(NODE('ORG_REPORTING', north))))).toEqual([13, 5, 1, 1, 15, 9]);
    expect(pick(visitRow(await one(NODE('ORG_REPORTING', south))))).toEqual([2, 0, 1, 1, 3, 1]);
    expect(pick(visitRow(await one(NODE('ORG_REPORTING', root))))).toEqual([15, 5, 2, 2, 18, 10]);
    expect((await one(NODE('ORG_REPORTING', north)))['field:orderValue']).toBe('3900.75');
    expect(await cover(NODE('ORG_REPORTING', north))).toEqual([11, 7, 9]);
    expect(await everyDay()).toEqual(DAYS_2A);
  });

  it('a request refreshes the marked days of a few people first (on demand)', async () => {
    const { A } = f.users;
    // a change without the job: A's Saturday c1 visit becomes productive
    await h.owner.visit.update({ where: { id: f.visits['A.sat.c1']! }, data: { productive: true } });
    expect((await one(USER(A))).productive_visits).toBe('5');
    expect(await h.app.get(FactsService).refresh(f.tenantId, [A], FIX.today)).toEqual({ fresh: true });
    expect((await one(USER(A))).productive_visits).toBe('6');
    await h.owner.visit.update({ where: { id: f.visits['A.sat.c1']! }, data: { productive: false } });
    await h.app.get(FactsService).refresh(f.tenantId, [A], FIX.today);
    expect((await one(USER(A))).productive_visits).toBe('5');
  });

  it('period facts are replaced, not added, when the step runs again', async () => {
    await h.app.get(PeriodFactsService).run(
      (fn) => withTenantTx(app, f.tenantId, fn),
      f.tenantId,
      FIX.today,
      new Date(FIX.now),
      () => undefined,
    );
    expect(await cover(NODE('ORG_REPORTING', f.nodes.root))).toEqual([16, 11, 13]);
  });

  it('coverage from the visits that count is that from all visits, customer by customer', async () => {
    const { from, to, today } = FIX;
    const days = [
      { id: f.periods.week, from, to, last: to },
      { from: '2026-12-01', to: '2026-12-31', last: '2026-12-31' },
      { from: '2027-01-01', to: '2027-01-31', last: today },
      { from: today, to: today, last: today },
    ];
    await expectSameCoverage(h, f.tenantId, days, ['HISTORY', false]);
    await expectSameCoverage(h, f.tenantId, days.slice(0, 1), [true]);
  });
});

describeDb('Phase 11 B3b — KPI-FIX-P: joiner, leaver, own daily plans, joint visit (§2.10 v2.4)', () => {
  let h: Harness;
  let app: PrismaClient;
  let f: KpiFixP;
  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    f = await buildKpiFixP(
      h,
      'KFP',
      (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
      async (s, _m, path, body) =>
        h
          .http()
          .post(`/api/v1${path}`)
          .set({ ...s.headers, 'Idempotency-Key': crypto.randomUUID() })
          .send(body),
    );
  }, 120_000);
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const run = (only: string[]) =>
    h.app.get(InsightsFactsJob).runTenant(f.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only });
  /** planned, done planned, missed, pending, completed, productive, sales, orders, collection, new customers */
  const row = async (s: FactSubject) => {
    const r = await withTenantTx(app, f.tenantId, (tx) =>
      h.app.get(FactsReader).daily(tx, s, FIX.from, FIX.to, [...DAILY]),
    );
    expect(r.building).toBeUndefined();
    const x = [...r.rows.values()][0]!;
    expect(Number(x.unplanned_visits)).toBe(0);
    return [
      'planned_visits',
      'completed_planned_visits',
      'missed_visits',
      'pending_visits',
      'completed_visits',
      'productive_visits',
      'field:orderValue',
      'outcome:ORDER',
      'field:collectionAmount',
      'new_customers',
    ].map((k) => Number(x[k]));
  };
  /** due, covered, planned (and no frequency) */
  const cover = async (s: FactSubject) => {
    const r = await withTenantTx(app, f.tenantId, (tx) =>
      h.app.get(FactsReader).period(tx, s, f.periods.week, FIX.to, [...PERIOD]),
    );
    const x = [...r.rows.values()][0]!;
    return [Number(x.coverage_due), Number(x.coverage_visited), Number(x.coverage_planned), Number(x.no_frequency)];
  };
  const USER = (id: string): FactSubject => ({ kind: 'USER', ids: [id] });
  const NODE = (tree: string, id: string): FactSubject => ({ kind: 'NODE', treeKey: tree, ids: [id] });
  const ORG: FactSubject = { kind: 'ORG' };

  it('visits, sales, orders, collection and new customers by person, East, West, Root and ORG', async () => {
    expect((await run(['marks', 'period'])).stepsFailed ?? 0).toBe(0);
    const { J, L, P, Q } = f.users;
    expect(await row(USER(J))).toEqual([3, 2, 1, 0, 2, 1, 0, 0, 300, 0]);
    expect(await row(USER(L))).toEqual([4, 2, 0, 2, 2, 1, 500, 1, 0, 2]);
    expect(await row(USER(P))).toEqual([3, 2, 1, 0, 2, 1, 250, 1, 0, 0]); // the joint visit counts for Q only
    expect(await row(USER(Q))).toEqual([3, 2, 0, 1, 2, 2, 1000, 1, 0, 0]); // the daily copies count nothing
    expect(await row(NODE('ORG_REPORTING', f.nodes.east))).toEqual([8, 6, 2, 0, 6, 3, 750, 2, 300, 1]);
    expect(await row(NODE('ORG_REPORTING', f.nodes.west))).toEqual([3, 2, 0, 1, 2, 2, 1000, 1, 0, 0]);
    expect(await row(NODE('ORG_REPORTING', f.nodes.root))).toEqual([11, 8, 2, 1, 8, 5, 1750, 3, 300, 1]);
    expect(await row(ORG)).toEqual([13, 8, 2, 3, 8, 5, 1750, 3, 300, 2]);
    // by the place of the person in the territory tree: nobody has one
    expect((await row(NODE('TERRITORY', f.nodes.v1))).slice(0, 5)).toEqual([0, 0, 0, 0, 0]);
  });

  it('the engine of the targets says the same for joiner, leaver, own daily plans and joint visit', async () => {
    const { J, L, P, Q } = f.users;
    const { east, west, root } = f.nodes;
    const ids: Subject[] = [
      ...[J, L, P, Q].map((id) => ({ kind: 'USER' as const, id })),
      ...[east, west, root].map((id) => ({ kind: 'NODE' as const, id })),
    ];
    const e = await engineRows(h, app, f.tenantId, ids);
    expect([J, L, P, Q].map(e)).toEqual([
      [3, 2, 1, 0, 2, 1, 0, 0, 300, 0],
      [4, 2, 0, 2, 2, 1, 500, 1, 0, 2],
      [3, 2, 1, 0, 2, 1, 250, 1, 0, 0],
      [3, 2, 0, 1, 2, 2, 1000, 1, 0, 0],
    ]);
    expect([east, west, root].map(e)).toEqual([
      [8, 6, 2, 0, 6, 3, 750, 2, 300, 1],
      [3, 2, 0, 1, 2, 2, 1000, 1, 0, 0],
      [11, 8, 2, 1, 8, 5, 1750, 3, 300, 1],
    ]);
  });

  it('coverage: person on 10 January, East, West, Root, ORG and V1', async () => {
    const { J, L, P, Q } = f.users;
    expect(await cover(USER(J))).toEqual([3, 2, 2, 0]);
    expect(await cover(USER(P))).toEqual([3, 2, 2, 0]);
    expect(await cover(USER(Q))).toEqual([3, 2, 2, 0]);
    expect(await cover(USER(L))).toEqual([0, 0, 0, 0]);
    expect(await cover(NODE('ORG_REPORTING', f.nodes.east))).toEqual([6, 4, 4, 0]);
    expect(await cover(NODE('ORG_REPORTING', f.nodes.west))).toEqual([3, 2, 2, 0]);
    expect(await cover(NODE('ORG_REPORTING', f.nodes.root))).toEqual([9, 6, 6, 0]);
    expect(await cover(ORG)).toEqual([10, 7, 7, 2]);
    expect(await cover(NODE('TERRITORY', f.nodes.v1))).toEqual([10, 7, 7, 0]);
  });

  it("change 1: L's last day is corrected to 5 January — L's Wednesday and w1 leave East", async () => {
    await h.owner.nodeUserAssignment.update({
      where: { id: f.places.L },
      data: { effectiveTo: new Date('2027-01-05') },
    });
    expect((await run(['marks', 'period'])).stepsFailed ?? 0).toBe(0);
    const e = await row(NODE('ORG_REPORTING', f.nodes.east));
    expect([e[0], e[1], e[2], e[3], e[4], e[5], e[6], e[9]]).toEqual([7, 5, 2, 0, 5, 3, 750, 0]);
    expect(await row(ORG)).toEqual([13, 8, 2, 3, 8, 5, 1750, 3, 300, 2]);
    expect(await row(USER(f.users.L))).toEqual([4, 2, 0, 2, 2, 1, 500, 1, 0, 2]);
  });

  it("change 2: P's plan of Wednesday comes into force", async () => {
    await h.owner.plan.update({ where: { id: f.plans['P.wed'] }, data: f.planLive });
    expect((await run(['marks', 'period'])).stepsFailed ?? 0).toBe(0);
    expect((await row(USER(f.users.P))).slice(0, 4)).toEqual([4, 2, 1, 1]);
    expect(await cover(USER(f.users.P))).toEqual([3, 2, 3, 0]);
  });

  it('the counted items and visits one by one are the same figures, also after the changes (§4.2a)', async () => {
    const { listed, stored } = await listedAndStored(app, f.tenantId);
    expect(Object.keys(stored).length).toBeGreaterThan(5);
    expect(listed).toEqual(stored);
  });

  it('coverage from the visits that count is that from all visits, customer by customer', async () => {
    const { from, to, today } = FIX;
    const days = [
      { id: f.periods.week, from, to, last: to },
      { from: '2026-12-01', to: '2026-12-31', last: '2026-12-31' },
      { from: '2027-01-01', to: '2027-01-31', last: today },
      { from: today, to: today, last: today },
    ];
    await expectSameCoverage(h, f.tenantId, days, ['HISTORY', false]);
    await expectSameCoverage(h, f.tenantId, days.slice(0, 1), [true]);
  });
});
