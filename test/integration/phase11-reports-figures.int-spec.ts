import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.schema.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { KpiFormula } from '../../src/insights/kpi/catalogue.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { FactsRetention, RETENTION } from '../../src/insights/facts/retention.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { D, type Value } from '../fixtures/figure-org.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Cell =
  string | boolean | null | { code: string } | { code: string }[] | { id: string; name: string; node: string };
type Run = {
  columns: { key: string; helpText: string | null }[];
  rows: { key: string; cells: Record<string, Cell>; reasons?: Record<string, string> }[];
  totals: { cells: Record<string, string | null>; reasons?: Record<string, string> };
  tiles: Value[];
  hiddenPeople?: true;
  hiddenPeopleWhy?: string[];
  hiddenFields?: string[];
  incomplete?: string;
};
const COMPLIANCE = 'tracking_compliance_pct';
const STANDARD = ['portal.org.access', 'report.standard.view'];
const WEEK = { from: RPT.from, to: RPT.to };
/** The closed week: no record of KPI-FIX or RPT-FIX lies in it. */
const OLD = { from: '2026-11-23', to: '2026-11-29' };
/** Every measure of a day, so that a missing one is missing on purpose. */
const ZERO = {
  workingDay: 0,
  attendedDays: 0,
  halfDays: 0,
  absentDays: 0,
  leaveDays: 0,
  lateDays: 0,
  earlyExitDays: 0,
  lateMinutes: 0,
  workedMinutes: 0,
  workedOffDays: 0,
  tasksDue: 0,
  tasksClosed: 0,
  tasksOnTime: 0,
  distanceKm: 0,
  expectedMinutes: 0,
  trackedMinutes: 0,
};
/** A cell with its reason: the value, or the reason in brackets, or `-` when nothing says why. */
const shown = (r: { cells: Record<string, Cell>; reasons?: Record<string, string> }, k: string): string => {
  const c = r.cells[k];
  if (c === null || c === undefined) return r.reasons?.[k] ? `(${r.reasons[k]})` : '-';
  if (Array.isArray(c)) return c.map((x) => x.code).join('+') || '-';
  if (typeof c === 'object') return 'name' in c ? `${c.name}@${c.node}` : c.code;
  return /^2026-\d\d-\d\d$/.test(String(c)) ? String(c).slice(8) : String(c);
};
const table = (r: Run, keys = r.columns.map((c) => c.key)) => r.rows.map((x) => keys.map((k) => shown(x, k)).join(' '));
const total = (r: Run, keys: string[]) => keys.map((k) => shown(r.totals, k)).join(' ');

/** Standard reports against the figures: closed weeks, moves, rights of a KPI, and what nobody can know any more. */
describeDb('Phase 11 B6a — reports say what the figures say', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const day = (who: string, at: string, date: string, set: object, edition: 'LIVE' | 'CLOSED' = 'LIVE') =>
    org.fact(who, at, date, { ...ZERO, ...set }, edition);

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'RPY');
    for (const n of ['Move1', 'Move2', 'Shut', 'Lost', 'Pct', 'Fill', 'Work', 'Kept', 'Seal'])
      await org.node(n, 'Root');
    // no role: nobody of them holds the key to mark attendance today
    await org.person('Mover', 'Move1', { to: RPT.wed });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId: org.tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: org.n.Move2!,
        userId: org.p.Mover!,
        isPrimary: true,
        effectiveFrom: D(RPT.thu),
      },
    });
    await org.person('Idle', 'Move1');
    for (const [who, at] of [
      ['Shut1', 'Shut'],
      ['Shut2', 'Shut'],
      ['Gone', 'Lost'],
      ['Kept', 'Lost'],
      ['Pct1', 'Pct'],
      ['Pct2', 'Pct'],
      ['Fill1', 'Fill'],
      ['Tasker', 'Work'],
      ['Visitor', 'Work'],
    ] as const)
      await org.person(who, at);
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // locations of everybody, but no visits
      gps: {
        name: 'Viewer gps',
        mobile: '9000007811',
        places: [],
        grants: [{ scope: 'ORG', keys: [...STANDARD, 'gps.timeline.view'] }],
      },
      // locations of everybody, visits only of the own part (Pct1 is not in it)
      half: {
        name: 'Viewer half',
        mobile: '9000007812',
        places: [['ORG_REPORTING', org.n.Work!]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, 'gps.timeline.view'] },
          { scope: 'REPORTING_SUBTREE', keys: ['visit.record.view'] },
        ],
      },
      // work of everybody, tasks only of the own part (which holds nobody)
      narrow: {
        name: 'Viewer narrow',
        mobile: '9000007813',
        places: [['ORG_REPORTING', org.n.Fill!]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, 'att.record.view', 'visit.record.view'] },
          { scope: 'REPORTING_SUBTREE', keys: ['task.record.view', 'gps.timeline.view'] },
        ],
      },
      lead: {
        name: 'Viewer lead',
        mobile: '9000007814',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...STANDARD, 'gps.timeline.view'] }],
      },
    };
    for (const v of Object.values(viewers)) await addFixViewer(h, org.f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const post = (
    code: string,
    node: string | null,
    body: { filters?: object; [k: string]: unknown } = {},
    who = 'admin',
  ) =>
    h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(s[who]!.headers)
      .send({ ...body, filters: { period: WEEK, ...(node ? { nodeId: org.n[node] } : {}), ...body.filters } });
  const run = async (...a: Parameters<typeof post>): Promise<Run> => {
    const r = await post(...a);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Run;
  };
  const figure = async (code: string, body: object): Promise<string> => {
    const r = await org.values(s.admin!, { codes: [code], ...body });
    const v = r.items[0];
    return v ? (v.value ?? `(${v.reason})`) : r.omitted[0]!.reason;
  };
  const inNode = (n: string, period: object = WEEK) => ({ subject: { kind: 'NODE', id: org.n[n] }, period });

  // ───────────────────────────── moves, people without the key, leave ─────────────────────────────

  it('RPT-02 counts each day where the person was on that day, also of somebody who marks no attendance today', async () => {
    for (const d of [RPT.mon, RPT.tue, RPT.wed]) await day('Mover', 'Move1', d, { workingDay: 1, attendedDays: 1 });
    for (const d of [RPT.thu, RPT.fri])
      await day('Mover', 'Move2', d, { workingDay: 1, attendedDays: d === RPT.thu ? 1 : 0 });
    await day('Mover', 'Move2', RPT.sat, {});
    await day('Idle', 'Move1', RPT.mon, { workingDay: 1 });
    await h.owner.attendanceDay.create({
      data: {
        id: randomUUID(),
        tenantId: org.tenantId,
        userId: org.p.Mover!,
        date: D(RPT.sat),
        statusCode: 'WEEKLY_OFF',
        statusCodes: ['WEEKLY_OFF'],
        source: 'CALENDAR',
      },
    });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: org.tenantId } });
    const columns = ['person', 'working_days', 'attended', 'no_record', 'weekly_off', 'attendance_pct'];
    expect(table(await run('RPT-02', 'Move1', { columns }))).toEqual([
      'Idle@Move1 1.00 0.00 1.00 0.00 0.00',
      'Mover@Move1 3.00 3.00 0.00 0.00 100.00',
    ]);
    const second = await run('RPT-02', 'Move2', { columns });
    expect(table(second)).toEqual(['Mover@Move2 2.00 1.00 1.00 1.00 50.00']);
    expect(total(second, ['working_days', 'attended'])).toBe('2.00 1.00');
    // the whole organization: all five days, with the place of the last one
    expect(table(await run('RPT-02', null, { columns, filters: { userId: org.p.Mover } }))).toEqual([
      'Mover@Move2 5.00 4.00 1.00 1.00 80.00',
    ]);
  });

  it('RPT-03 a day of approved leave without a record is no missing check-in', async () => {
    await day('Idle', 'Move1', RPT.tue, { workingDay: 1, leaveDays: 1 });
    await day('Idle', 'Move1', RPT.wed, { workingDay: 1, leaveDays: 0.5 });
    await day('Idle', 'Move1', RPT.thu, { workingDay: 1, leaveDays: 0.5, attendedDays: 0.5 });
    const r = await run('RPT-03', 'Move1', {
      columns: ['day', 'person', 'exception'],
      filters: { userId: org.p.Idle },
    });
    expect(table(r)).toEqual(['14 Idle@Move1 NO_CHECK_IN', '16 Idle@Move1 NO_CHECK_IN']);
    expect(r.incomplete).toBeUndefined();
  });

  // ───────────────────────────── exactly one closed week ─────────────────────────────

  it('a closed week: frozen measures as they were closed, all others as they are today, and the rows of both', async () => {
    const [mon, tue, wed] = ['2026-11-23', '2026-11-24', '2026-11-25'];
    // the node was there when the week was closed: one made later has no closed figures (§2.7)
    await h.owner.hierarchyNode.update({ where: { id: org.n.Shut }, data: { createdAt: D('2026-11-01') } });
    const frozen = { plannedToDate: 4, completedVisits: 3, completedPlannedVisits: 3 };
    // a visit came later, attendance was corrected after the closure
    await day(
      'Shut1',
      'Shut',
      mon,
      { ...frozen, attendedDays: 0, workingDay: 1, distanceKm: 1, tasksClosed: 1 },
      'CLOSED',
    );
    await day('Shut1', 'Shut', mon, {
      ...frozen,
      completedVisits: 5,
      attendedDays: 1,
      workingDay: 1,
      distanceKm: 9,
      tasksClosed: 2,
    });
    // work that a later change took away: closed with it, nothing left today …
    await day('Shut2', 'Shut', tue, { completedVisits: 2, workingDay: 1 }, 'CLOSED');
    // … and work of a day that the closure did not know
    await day('Shut2', 'Shut', wed, { completedVisits: 7, attendedDays: 1, workingDay: 1, distanceKm: 4 });
    await h.owner.planningPeriod.upsert({
      where: { tenantId_kind_startDate: { tenantId: org.tenantId, kind: 'WEEK', startDate: D(OLD.from) } },
      create: {
        tenantId: org.tenantId,
        kind: 'WEEK',
        startDate: D(OLD.from),
        endDate: D(OLD.to),
        status: 'CLOSED',
        closedAt: new Date('2026-11-30T03:00:00Z'),
      },
      update: { status: 'CLOSED', closedAt: new Date('2026-11-30T03:00:00Z') },
    });
    const filters = { period: OLD };
    const r = await run('RPT-05', 'Shut', {
      columns: ['day', 'person', 'done', 'tasks', 'distance', 'no_visits'],
      filters,
    });
    expect(table(r)).toEqual([
      '23 Shut1@Shut 3 2 9.00 false',
      '24 Shut2@Shut 2 0 0.00 false',
      // attended, and nothing was closed for that day
      '25 Shut2@Shut 0 0 4.00 true',
    ]);
    expect(total(r, ['done', 'tasks', 'distance'])).toBe('5 2 13.00');
    expect(await figure('completed_visits', inNode('Shut', OLD))).toBe('5.00');
    expect(r.tiles.find((t) => t.code === 'completed_visits')!.value).toBe('5.00');
    // attendance is not frozen: the summary is that of today
    const m = await run('RPT-02', 'Shut', {
      columns: ['person', 'working_days', 'attended', 'attendance_pct'],
      filters,
    });
    expect(table(m)).toEqual(['Shut1@Shut 1.00 1.00 100.00', 'Shut2@Shut 1.00 1.00 100.00']);
    // one day more or less is no closed week
    const live = await run('RPT-05', 'Shut', {
      columns: ['person', 'done'],
      filters: { period: { from: mon, to: wed } },
    });
    expect(table(live)).toEqual(['Shut1@Shut 5', 'Shut2@Shut 7']);
  });

  // ───────────────────────────── what was deleted ─────────────────────────────

  it('RPT-05, 06, 07: with deleted positions the total is unknown, never smaller', async () => {
    const work = { workingDay: 1, attendedDays: 1, trackingRule: { mode: 'WORKING_HOURS', intervalSec: 300 } };
    await day('Kept', 'Lost', RPT.mon, { ...work, distanceKm: 6, expectedMinutes: 100, trackedMinutes: 80 });
    await day('Gone', 'Lost', RPT.mon, { ...work, distanceKm: null, expectedMinutes: 100, trackedMinutes: 50 });
    await h.owner.locationDailySummary.create({
      data: {
        tenantId: org.tenantId,
        userId: org.p.Kept!,
        date: D(RPT.mon),
        distanceKm: 6,
        samples: 5,
        stops: [{}],
        mockCount: 1,
        computedAt: new Date(`${RPT.tue}T01:00:00Z`),
      },
    });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: org.tenantId } });
    const six = await run('RPT-06', 'Lost', { columns: ['person', 'distance', 'stops', 'mock'] });
    expect(table(six)).toEqual(['Kept@Lost 6.00 1 1']);
    expect(total(six, ['distance', 'stops', 'mock'])).toBe('(RETENTION) (RETENTION) (RETENTION)');
    expect(await figure('distance_travelled', inNode('Lost'))).toBe('(RETENTION)');
    // with a filter of its own the total is that of the rows that match
    const mock = await run('RPT-06', 'Lost', { columns: ['person', 'distance'], filters: { mock: true } });
    expect([table(mock), total(mock, ['distance'])]).toEqual([['Kept@Lost 6.00'], '6.00']);

    const five = await run('RPT-05', 'Lost', { columns: ['person', 'distance', 'stops'] });
    expect(table(five)).toEqual(['Gone@Lost (RETENTION) (RETENTION)', 'Kept@Lost 6.00 1']);
    expect(total(five, ['distance', 'stops'])).toBe('(RETENTION) (RETENTION)');

    const seven = await run('RPT-07', 'Lost', { columns: ['person', 'compliance', 'mock'] });
    expect(table(seven)).toEqual(['Gone@Lost 50.00 (RETENTION)', 'Kept@Lost 80.00 1']);
    expect(total(seven, ['compliance', 'mock'])).toBe('65.00 (RETENTION)');
  });

  // ───────────────────────────── the KPI behind a column ─────────────────────────────

  describe('RPT-07 compliance is the KPI of the organization', () => {
    type Def = { formula: KpiFormula };
    const PLAIN: KpiFormula = {
      kind: 'RATIO',
      numerator: { tracked_minutes: 1 },
      denominator: { expected_minutes: 1 },
      scale: 100,
    };
    let id = '';
    const original: { version: number; definition: object }[] = [];
    /** The formula of every version, for the length of one test. */
    const formula = async (f: KpiFormula) => {
      for (const v of original)
        await h.owner.kpiVersion.updateMany({
          where: { kpiId: id, version: v.version },
          data: { definition: { ...v.definition, formula: f } },
        });
      await h.owner.kpiDefinition.update({
        where: { id },
        data: { definition: { ...original.at(-1)!.definition, formula: f } },
      });
    };
    const columns = ['person', 'compliance'];
    beforeAll(async () => {
      const k = await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId: org.tenantId, code: COMPLIANCE } });
      id = k.id;
      const list = await h.owner.kpiVersion.findMany({ where: { kpiId: id }, orderBy: { version: 'asc' } });
      original.push(...list.map((v) => ({ version: v.version, definition: v.definition as Def })));
      const rule = { workingDay: 1, attendedDays: 1, trackingRule: { mode: 'WORKING_HOURS', intervalSec: 300 } };
      await day('Pct1', 'Pct', RPT.mon, {
        ...rule,
        expectedMinutes: 100,
        trackedMinutes: 40,
        completedVisits: 3,
        dyn: { 'field:km': 7 },
      });
      await day('Pct2', 'Pct', RPT.mon, { ...rule, expectedMinutes: 100, trackedMinutes: 90, completedVisits: 0 });
    });
    afterEach(async () => {
      await formula(PLAIN);
      await h.owner.kpiDefinition.update({ where: { id }, data: { active: true } });
    });

    /**
     * Left out and named, refused in the order and as a filter. The definition knows no period: it does not offer the
     * column when what holds `today` is closed too.
     */
    const closedTo = async (who: string, today = true) => {
      const r = await run('RPT-07', 'Pct', { columns }, who);
      expect(r.columns.map((c) => c.key)).toEqual(['person']);
      expect(r.hiddenFields).toHaveLength(1);
      expect(JSON.stringify(r.rows)).not.toContain('compliance');
      for (const body of [{ sort: { key: 'compliance', dir: 'ASC' } }, { filters: { below: 50 } }]) {
        const x = await post('RPT-07', 'Pct', body, who);
        expect([x.status, x.body.error.details]).toEqual([403, { reason: 'FIELD_NOT_ALLOWED', field: 'compliance' }]);
      }
      const def = (await h.http().get('/api/v1/reports/RPT-07').set(s[who]!.headers)).body.data as {
        columns: { key: string }[];
        filters: { key: string }[];
        hiddenFields?: string[];
      };
      expect(def.columns.some((c) => c.key === 'compliance')).toBe(!today);
      expect(def.filters.some((f) => f.key === 'below')).toBe(!today);
      expect(def.hiddenFields ?? []).toEqual(today ? r.hiddenFields : []);
    };

    it('with other measures it needs their keys too', async () => {
      expect(table(await run('RPT-07', 'Pct', { columns }, 'gps'))).toEqual(['Pct1@Pct 40.00', 'Pct2@Pct 90.00']);
      await formula({
        kind: 'RATIO',
        numerator: { completed_visits: 1 },
        denominator: { expected_minutes: 1 },
        scale: 100,
      });
      await closedTo('gps');
      expect(table(await run('RPT-07', 'Pct', { columns }))).toEqual(['Pct1@Pct 3.00', 'Pct2@Pct 0.00']);
      expect(total(await run('RPT-07', 'Pct', { columns }), ['compliance'])).toBe('1.50');
    });

    it('also when only an older version of the period needed them', async () => {
      const last = original.at(-1)!;
      const extra = await h.owner.kpiVersion.create({
        data: {
          tenantId: org.tenantId,
          kpiId: id,
          version: last.version + 1,
          definition: { ...last.definition, formula: PLAIN },
          effectiveFrom: D(RPT.wed),
          createdAt: new Date('2026-11-02T06:00:00Z'),
        },
      });
      try {
        await formula({
          kind: 'RATIO',
          numerator: { completed_visits: 1 },
          denominator: { expected_minutes: 1 },
          scale: 100,
        });
        await closedTo('gps', false);
        // each day by its own version, the total by that of the last day
        const r = await run('RPT-07', 'Pct', { columns });
        expect([table(r), total(r, ['compliance'])]).toEqual([['Pct1@Pct 3.00', 'Pct2@Pct 0.00'], '65.00']);
        const later = { period: { from: RPT.wed, to: RPT.sun } };
        expect((await run('RPT-07', 'Pct', { columns, filters: later }, 'gps')).hiddenFields).toBeUndefined();
      } finally {
        await h.owner.kpiVersion.delete({ where: { id: extra.id } });
      }
    });

    it('people outside the scope of such a key are empty with SCOPE, and match no limit', async () => {
      await formula({
        kind: 'RATIO',
        numerator: { completed_visits: 1 },
        denominator: { expected_minutes: 1 },
        scale: 100,
      });
      const r = await run('RPT-07', 'Pct', { columns }, 'half');
      expect(table(r)).toEqual(['Pct1@Pct (SCOPE)', 'Pct2@Pct (SCOPE)']);
      expect([total(r, ['compliance']), r.hiddenPeople]).toEqual(['(SCOPE)', true]);
      expect(table(await run('RPT-07', 'Pct', { columns, filters: { below: 100 } }, 'half'))).toEqual([]);
    });

    it('switched off it is closed to everybody', async () => {
      await h.owner.kpiDefinition.update({ where: { id }, data: { active: false } });
      await closedTo('admin');
      expect(await figure(COMPLIANCE, inNode('Pct'))).toBe('INACTIVE');
    });

    it('never empty without a reason: no base, nothing filled yet, deleted', async () => {
      const ratio = (n: string, d: string): KpiFormula => ({
        kind: 'RATIO',
        numerator: { [n]: 1 },
        denominator: { [d]: 1 },
        scale: 100,
      });
      await formula(ratio('tracked_minutes', 'planned_to_date'));
      const base = await run('RPT-07', 'Pct', { columns });
      expect([table(base), total(base, ['compliance'])]).toEqual([
        ['Pct1@Pct (NO_BASE)', 'Pct2@Pct (NO_BASE)'],
        '(NO_BASE)',
      ]);

      // a field of a form that was not counted yet for one of the two
      await formula(ratio('field:km', 'expected_minutes'));
      const field = await run('RPT-07', 'Pct', { columns });
      expect([table(field), total(field, ['compliance'])]).toEqual([
        ['Pct1@Pct 7.00', 'Pct2@Pct (BUILDING)'],
        '(BUILDING)',
      ]);
      expect(await figure(COMPLIANCE, inNode('Pct'))).toBe('(BUILDING)');

      // another measure whose source is gone
      await day('Pct2', 'Pct', RPT.mon, {
        workingDay: 1,
        attendedDays: 1,
        trackingRule: { mode: 'WORKING_HOURS', intervalSec: 300 },
        expectedMinutes: 100,
        trackedMinutes: 90,
        distanceKm: null,
      });
      await formula(ratio('distance_km', 'expected_minutes'));
      const gone = await run('RPT-07', 'Pct', { columns });
      expect([table(gone), total(gone, ['compliance'])]).toEqual([
        ['Pct1@Pct 0.00', 'Pct2@Pct (RETENTION)'],
        '(RETENTION)',
      ]);
      expect(await figure(COMPLIANCE, inNode('Pct'))).toBe('(RETENTION)');
    });
  });

  // ───────────────────────────── days that are still being filled ─────────────────────────────

  it('each row says BUILDING for its own days, and the answer that rows can be missing', async () => {
    const rule = { workingDay: 1, trackingRule: { mode: 'WORKING_HOURS', intervalSec: 300 } };
    for (const d of [RPT.mon, RPT.thu])
      await day('Fill1', 'Fill', d, {
        ...rule,
        attendedDays: 1,
        expectedMinutes: 60,
        trackedMinutes: 30,
        completedVisits: 1,
      });
    await day('Fill1', 'Fill', RPT.tue, { ...rule });
    await day('Fill1', 'Fill', RPT.fri, { ...rule });
    const v = await h.owner.kpiVersion.findFirstOrThrow({
      where: { tenantId: org.tenantId },
      orderBy: { createdAt: 'asc' },
    });
    const tenant = await h.owner.tenant.findUniqueOrThrow({ where: { id: org.tenantId }, select: { createdAt: true } });
    await h.owner.tenant.update({ where: { id: org.tenantId }, data: { createdAt: new Date('2026-01-01T06:00:00Z') } });
    // upgraded on Thursday: the days before Wednesday are filled later
    await h.owner.kpiVersion.update({
      where: { id: v.id },
      data: {
        createdAt: new Date(`${RPT.thu}T06:00:00Z`),
        definition: { ...(v.definition as object), release: 'phase-11' },
      },
    });
    try {
      const five = await run('RPT-05', 'Fill', { columns: ['day', 'done', 'distance'] });
      expect(table(five)).toEqual(['14 (BUILDING) (BUILDING)', '15 (BUILDING) (BUILDING)', '17 1 0.00', '18 0 0.00']);
      expect([total(five, ['done']), five.incomplete]).toEqual(['(BUILDING)', 'BUILDING']);
      const seven = await run('RPT-07', 'Fill', { columns: ['day', 'expected', 'compliance'] });
      expect(table(seven)).toEqual(['14 (BUILDING) (BUILDING)', '17 60 50.00']);
      expect(total(seven, ['expected', 'compliance'])).toBe('(BUILDING) (BUILDING)');
      // no missing check-in is claimed for a day that is not filled
      const three = await run('RPT-03', 'Fill', { columns: ['day', 'exception'] });
      expect([table(three), three.incomplete]).toEqual([['18 NO_CHECK_IN'], 'BUILDING']);
      // an empty list with days that are not filled: no 0 minutes is claimed either (a9228f67, total of nothing)
      const wed = { filters: { period: { from: RPT.wed, to: RPT.wed } }, columns: ['day', 'exception', 'minutes'] };
      await day('Fill1', 'Fill', RPT.wed, { ...rule });
      // Wednesday itself is complete, so Tuesday is asked for
      const tue = await run('RPT-03', 'Fill', { ...wed, filters: { period: { from: RPT.tue, to: RPT.tue } } });
      expect([table(tue), total(tue, ['minutes']), tue.incomplete]).toEqual([[], '(BUILDING)', 'BUILDING']);
      const full = await run('RPT-03', 'Fill', wed);
      expect([total(full, ['minutes']), full.incomplete]).toEqual(['0', undefined]);
      // a month says BUILDING in its cells; a row is missing only of somebody without any stored day in the month
      const month = { columns: ['person', 'attended'], filters: { period: { from: '2026-12-01', to: '2026-12-31' } } };
      const two = await run('RPT-02', 'Fill', month);
      expect([table(two), total(two, ['attended']), two.incomplete]).toEqual([
        ['Fill1@Fill (BUILDING)'],
        '(BUILDING)',
        undefined,
      ]);
      const role = await h.owner.role.findFirstOrThrow({
        where: { tenantId: org.tenantId, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
      });
      await org.person('Fill2', 'Fill');
      await h.owner.userRole.create({ data: { tenantId: org.tenantId, userId: org.p.Fill2!, roleId: role.id } });
      const lone = async () => {
        await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: org.tenantId } });
        await h.owner.kpiDailyFact.deleteMany({ where: { userId: org.p.Fill2! } });
        const r = await run('RPT-02', 'Fill', month);
        return [table(r), r.incomplete];
      };
      expect(await lone()).toEqual([['Fill1@Fill (BUILDING)'], 'BUILDING']);
      // not in this part of the organization: nothing is missing here
      expect((await run('RPT-02', 'Work', month)).incomplete).toBeUndefined();
      const after = { period: { from: RPT.thu, to: RPT.sun } };
      expect((await run('RPT-05', 'Fill', { filters: after })).incomplete).toBeUndefined();

      // the backfill is finished and ended on Wednesday: the days before it never come (P11-K85)
      const where = { tenantId: org.tenantId };
      const before = await h.owner.kpiFactState.findUnique({ where });
      const done = { backfillFrom: D(RPT.wed), backfillUntil: D(RPT.wed), backfillDoneAt: new Date() };
      await h.owner.kpiFactState.upsert({ where, create: { ...where, ...done }, update: done });
      try {
        const days = await run('RPT-05', 'Fill', { columns: ['day', 'done'], filters: { userId: org.p.Fill1 } });
        expect([table(days), total(days, ['done']), days.incomplete]).toEqual([
          ['14 (RETENTION)', '15 (RETENTION)', '16 0', '17 1', '18 0'],
          '(RETENTION)',
          'RETENTION',
        ]);
        // the few stored days are not shown as the whole month, and who has none of them is not left out in silence
        expect(await lone()).toEqual([['Fill1@Fill (RETENTION)'], 'RETENTION']);
        expect((await run('RPT-02', 'Work', month)).incomplete).toBeUndefined();
      } finally {
        if (before) {
          const { backfillFrom, backfillUntil, backfillDoneAt } = before;
          await h.owner.kpiFactState.update({ where, data: { backfillFrom, backfillUntil, backfillDoneAt } });
        } else await h.owner.kpiFactState.delete({ where });
      }
    } finally {
      await h.owner.kpiVersion.update({
        where: { id: v.id },
        data: { createdAt: v.createdAt, definition: v.definition as object },
      });
      await h.owner.tenant.update({ where: { id: org.tenantId }, data: { createdAt: tenant.createdAt } });
    }
  });

  it('an organization that was never upgraded: the days it no longer keeps are named as gone (P11-K85)', async () => {
    const where = { id: org.tenantId };
    const t = await h.owner.tenant.findUniqueOrThrow({ where, select: { createdAt: true, policyDefaults: true } });
    const policy = t.policyDefaults as { insights?: object };
    const people = ['Long1', 'Long2', 'Late1'];
    for (const n of people) await org.person(n, 'Kept');
    const role = await h.owner.role.findFirstOrThrow({
      where: { tenantId: org.tenantId, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
    });
    for (const n of people)
      await h.owner.userRole.create({ data: { tenantId: org.tenantId, userId: org.p[n]!, roleId: role.id } });
    // the structure and two of the people were there all the time, the third came after the first kept day
    await h.owner.hierarchyClosureHistory.updateMany({
      where: { tenantId: org.tenantId, descendantId: org.n.Kept },
      data: { validFrom: D('2025-01-01') },
    });
    const from = (n: string, day: string) =>
      h.owner.nodeUserAssignment.updateMany({ where: { userId: org.p[n] }, data: { effectiveFrom: D(day) } });
    for (const n of ['Long1', 'Long2']) await from(n, '2025-01-01');
    await from('Late1', '2025-12-15');
    for (const n of ['Long1', 'Late1'])
      await day(n, 'Kept', '2025-12-15', { workingDay: 1, attendedDays: 1, completedVisits: 1 });
    // today is 11 January 2027 and 13 months are kept: from 11 December 2025 on
    await h.owner.tenant.update({
      where,
      data: {
        createdAt: new Date('2025-01-01T06:00:00Z'),
        policyDefaults: { ...policy, insights: { ...policy.insights, factsRetentionMonths: 13 } },
        configVersion: { increment: 1 },
      },
    });
    try {
      const of = (a: string, b: string) => ({
        columns: ['person', 'attended'],
        filters: { period: { from: `2025-12-${a}`, to: `2025-12-${b}` } },
      });
      const december = await run('RPT-02', 'Kept', of('01', '31'));
      expect([table(december), total(december, ['attended']), december.incomplete]).toEqual([
        ['Late1@Kept 1.00', 'Long1@Kept (RETENTION)'],
        '(RETENTION)',
        'RETENTION',
      ]);
      // an upgrade whose days are still being filled up to 19 December: who came on the 15th misses only such days
      const v = await h.owner.kpiVersion.findFirstOrThrow({
        where: { tenantId: org.tenantId },
        orderBy: { createdAt: 'asc' },
      });
      const release = { ...(v.definition as object), release: 'phase-11' };
      await h.owner.kpiVersion.update({
        where: { id: v.id },
        data: { createdAt: new Date('2025-12-20T06:00:00Z'), definition: release },
      });
      try {
        const both = await run('RPT-02', 'Kept', of('01', '31'));
        expect([table(both), total(both, ['attended']), both.incomplete]).toEqual([
          ['Late1@Kept (BUILDING)', 'Long1@Kept (RETENTION)'],
          '(RETENTION)',
          'RETENTION',
        ]);
      } finally {
        await h.owner.kpiVersion.update({
          where: { id: v.id },
          data: { createdAt: v.createdAt, definition: v.definition as object },
        });
      }
      // from the first kept day on nothing is missing
      const kept = await run('RPT-02', 'Kept', of('11', '31'));
      expect([table(kept), total(kept, ['attended']), kept.incomplete]).toEqual([
        ['Late1@Kept 1.00', 'Long1@Kept 1.00'],
        '2.00',
        undefined,
      ]);
    } finally {
      await h.owner.tenant.update({
        where,
        data: {
          createdAt: t.createdAt,
          policyDefaults: t.policyDefaults as object,
          configVersion: { increment: 1 },
        },
      });
    }
  });

  it('a closed week of which days are deleted is never shown with what is left of it, nor as 0', async () => {
    const { tenantId } = org;
    const where = { id: tenantId };
    const t = await h.owner.tenant.findUniqueOrThrow({ where, select: { createdAt: true, policyDefaults: true } });
    const policy = t.policyDefaults as { insights?: object };
    const keep = (factsRetentionMonths: number) =>
      h.owner.tenant.update({
        where,
        data: {
          createdAt: new Date('2025-01-01T06:00:00Z'),
          policyDefaults: { ...policy, insights: { ...policy.insights, factsRetentionMonths } },
          configVersion: { increment: 1 },
        },
      });
    await org.person('Old1', 'Seal');
    await h.owner.nodeUserAssignment.updateMany({
      where: { userId: org.p.Old1 },
      data: { effectiveFrom: D('2025-01-01') },
    });
    await h.owner.hierarchyClosureHistory.updateMany({
      where: { tenantId, descendantId: org.n.Seal },
      data: { validFrom: D('2025-01-01') },
    });
    await h.owner.hierarchyNode.update({ where: { id: org.n.Seal }, data: { createdAt: D('2025-01-01') } });
    // the first kept day (11 December 2025 with 13 months) lies in the one week, the other lies before it
    const CUT = { from: '2025-12-08', to: '2025-12-14' };
    const GONE = { from: '2025-10-06', to: '2025-10-12' };
    const live = await h.owner.plan.findFirstOrThrow({ where: { tenantId, kind: 'WEEK', deletedAt: null } });
    for (const w of [CUT, GONE]) {
      const period = await h.owner.planningPeriod.create({
        data: {
          ...{ tenantId, kind: 'WEEK', startDate: D(w.from), endDate: D(w.to), status: 'CLOSED' },
          closedAt: new Date(`${w.to}T20:00:00Z`),
        },
      });
      await h.owner.plan.create({
        data: {
          ...{ tenantId, periodId: period.id, kind: 'WEEK', nodeId: org.n.Seal!, ownerUserId: org.p.Old1! },
          ...{ status: live.status, workflowVersion: live.workflowVersion },
        },
      });
      await h.owner.$executeRaw`SELECT ensure_kpi_fact_partitions(${w.from}::date, 1)`;
    }
    const work = (planned: number, done: number) => ({
      ...{ plannedVisits: planned, completedPlannedVisits: done, completedVisits: done, plannedToDate: planned },
    });
    // of the week across the cut only what the night job leaves: nobody can delete closed facts for a test
    for (const edition of ['LIVE', 'CLOSED'] as const) {
      await day('Old1', 'Seal', '2025-12-11', work(3, 3), edition);
      await day('Old1', 'Seal', '2025-10-07', work(4, 2), edition);
    }
    const plans = async (period: object, by?: string) => {
      const columns = [...(by ? ['day'] : []), 'person', 'planned', 'done', 'adherence'];
      const r = await run('RPT-08', 'Seal', { columns, filters: { period, ...(by ? { by } : {}) } });
      return [...table(r), total(r, ['planned', 'done', 'adherence'])];
    };
    const visits = async (period: object) => {
      const r = await run('RPT-05', 'Seal', { columns: ['person', 'done'], filters: { period } });
      return [...table(r), total(r, ['done'])];
    };
    const state = { where: { tenantId } };
    const before = await h.owner.kpiFactState.findUnique(state);
    // an earlier night is done: the first one only notes its day
    const filled = { backfillDoneAt: new Date(), productiveDoneAt: new Date(), retentionDay: D('2026-01-01') };
    await h.owner.kpiFactState.upsert({ ...state, create: { tenantId, ...filled }, update: filled });
    const retention = h.app.get(FactsRetention);
    try {
      await keep(24);
      expect(await plans(GONE)).toEqual(['Old1@Seal 4 2 50.00', '4 2 50.00']);
      expect(await visits(GONE)).toEqual(['Old1@Seal 2', '2']);

      // the night job deletes what is older than 13 months on the real day: the whole of the older week
      await keep(13);
      retention.limits.deletes = true;
      const [now] = await h.owner.$queryRaw<{ day: string }[]>`
        SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS day`;
      // the step `marks` of the same run would have worked them off; here the facts are written directly
      await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId, date: { lt: D('2026-01-01') } } });
      await h.app.get(InsightsFactsJob).runTenant(tenantId, { day: now!.day, hhmm: '03:00', only: ['retention'] });
      const left = (w: typeof CUT) =>
        h.owner.kpiDailyFact.count({
          where: { userId: org.p.Old1, date: { gte: D(w.from), lte: D(w.to) } },
        });
      expect(await left(GONE)).toBe(0);
      expect(await left(CUT)).toBe(2);
      const none = '(RETENTION) (RETENTION) (RETENTION)';
      expect(await plans(GONE)).toEqual([`Old1@Seal ${none}`, none]);
      expect(await plans(CUT)).toEqual([`Old1@Seal ${none}`, none]);
      // a row of a day that is there is right; only the sum is not known
      expect(await visits(CUT)).toEqual(['Old1@Seal 3', '(RETENTION)']);
      expect(await visits(GONE)).toEqual(['(RETENTION)']);
      const goneDays = ['08', '09', '10'].map((d) => `2025-12-${d} Old1@Seal ${none}`);
      expect(await plans(CUT, 'DAY')).toEqual([
        ...goneDays,
        '2025-12-11 Old1@Seal 3 3 100.00',
        ...['12', '13', '14'].map((d) => `2025-12-${d} Old1@Seal 0 0 (NO_BASE)`),
        none,
      ]);
    } finally {
      retention.limits.deletes = RETENTION.deletes;
      const { createdAt, policyDefaults } = t;
      await h.owner.tenant.update({
        where,
        data: { createdAt, policyDefaults: policyDefaults as object, configVersion: { increment: 1 } },
      });
      if (before) {
        const { backfillDoneAt, productiveDoneAt, retentionDay, nodeMonthsThrough } = before;
        await h.owner.kpiFactState.update({
          ...state,
          data: { backfillDoneAt, productiveDoneAt, retentionDay, nodeMonthsThrough },
        });
      } else await h.owner.kpiFactState.delete(state);
    }
  });

  it('until when the figures are complete: the facts of the period are read, not those of every month', async () => {
    await org.person('Marked', 'Kept');
    const { tenantId } = org;
    const userId = org.p.Marked!;
    // half a year of facts, in Kept; the person works elsewhere today, so only the stored place of the day counts
    for (let i = 0; i < 180; i += 1) {
      const date = new Date(D(RPT.sun).getTime() - i * 86_400_000).toISOString().slice(0, 10);
      await day('Marked', 'Kept', date, {});
    }
    await h.owner.nodeUserAssignment.updateMany({ where: { userId }, data: { nodeId: org.n.Work! } });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId } });
    const mark = (date: string, markedAt: string) =>
      h.owner.kpiDirtyMark.create({
        data: { tenantId, userId, date: D(date), reason: 'test', markedAt: new Date(markedAt) },
      });
    await mark(RPT.tue, '2026-12-20T05:00:00Z');
    await mark(RPT.wed, '2026-12-20T04:00:00Z');
    await mark(RPT.before, '2026-12-20T03:00:00Z');
    const figures = h.app.get<unknown>(FiguresService) as {
      marksSql(p: object, days: { from: string; to: string }): Prisma.Sql;
    };
    const plan = {
      subject: { subject: { kind: 'NODE', treeKey: 'ORG_REPORTING', id: org.n.Kept } },
      filters: {},
      c: { today: '2027-01-11' },
    };
    const marks = figures.marksSql(plan, WEEK);
    type Node = { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; Plans?: Node[] };
    const [at, plans] = await h.app.get(PrismaService).withTenant(tenantId, async (tx) => {
      const [r] = await tx.$queryRaw<{ at: Date }[]>`SELECT min(m.marked_at) AS at FROM ${marks}`;
      // without a loop per mark nothing but the condition itself keeps the other months out
      await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
      const e = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: Node }[] }[]>`
        EXPLAIN (ANALYZE, FORMAT JSON) SELECT min(m.marked_at) FROM ${marks}`;
      return [r!.at, e[0]!['QUERY PLAN']] as const;
    });
    expect(at).toEqual(new Date('2026-12-20T04:00:00Z'));
    const read = (n: Node): number =>
      (n['Relation Name']?.startsWith('kpi_daily_facts') ? n['Actual Rows'] * n['Actual Loops'] : 0) +
      (n.Plans ?? []).reduce((sum, x) => sum + read(x), 0);
    const inWeek = await h.owner.kpiDailyFact.count({
      where: { tenantId, edition: 'LIVE', date: { gte: D(WEEK.from), lte: D(WEEK.to) } },
    });
    expect(read(plans[0]!.Plan)).toBeGreaterThan(0);
    expect(read(plans[0]!.Plan)).toBeLessThanOrEqual(inWeek);
  });

  // ───────────────────────────── the security review of b62814c ─────────────────────────────

  it('a report on positions is noted whatever columns were chosen (M1)', async () => {
    const seen = () => h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId } });
    for (const [code, columns] of [
      ['RPT-06', ['person', 'first_place']],
      ['RPT-06', ['person']],
      ['RPT-07', ['day', 'gap_reasons']],
      ['RPT-07', ['person', 'consent']],
    ] as const) {
      const before = await seen();
      expect((await run(code, 'RX', { columns: [...columns] })).rows.length).toBeGreaterThan(0);
      expect(await seen(), `${code} ${columns.join()}`).toBeGreaterThan(before);
    }
    const before = await seen();
    await run('RPT-01', 'RX');
    await run('RPT-05', 'RX', { columns: ['person', 'done'] });
    // only the chart and the tiles of RPT-05 could show a movement, and they do not
    expect(await seen()).toBe(before);
    // the order by a distance tells about it although the column is not shown
    await run('RPT-05', 'RX', { columns: ['person', 'done'], sort: { key: 'distance', dir: 'DESC' } });
    expect(await seen()).toBeGreaterThan(before);
  });

  it('too many reports at once: 429, and the next one runs again (S1)', async () => {
    const config = h.app.get<AppConfig>(APP_CONFIG);
    const before = config.REPORT_RUNS_PER_PERSON;
    config.REPORT_RUNS_PER_PERSON = 0;
    try {
      const r = await post('RPT-01', 'RX');
      expect([r.status, r.body.error.code, r.body.error.details]).toEqual([
        429,
        'RATE_LIMITED',
        { reason: 'TOO_MANY_RUNNING', scope: 'PERSON', max: 0, retryAfterSeconds: 5 },
      ]);
    } finally {
      config.REPORT_RUNS_PER_PERSON = before;
    }
    expect((await post('RPT-01', 'RX')).status).toBe(200);
  });

  it('RPT-05: work that is closed to me makes no row, and every closed cell says SCOPE (S2)', async () => {
    await day('Tasker', 'Work', RPT.mon, { tasksClosed: 2 });
    await day('Tasker', 'Work', RPT.tue, { distanceKm: 3 });
    await day('Visitor', 'Work', RPT.mon, { completedVisits: 1, tasksClosed: 1 });
    await day('Visitor', 'Work', RPT.tue, { completedVisits: 1 });
    const columns = ['day', 'person', 'done', 'tasks', 'distance'];
    expect(table(await run('RPT-05', 'Work', { columns }))).toEqual([
      '14 Tasker@Work 0 2 0.00',
      '14 Visitor@Work 1 1 0.00',
      '15 Tasker@Work 0 0 3.00',
      '15 Visitor@Work 1 0 0.00',
    ]);
    const r = await run('RPT-05', 'Work', { columns }, 'narrow');
    expect(table(r)).toEqual(['14 Visitor@Work 1 (SCOPE) (SCOPE)', '15 Visitor@Work 1 (SCOPE) (SCOPE)']);
    expect(total(r, ['done', 'tasks', 'distance'])).toBe('2 (SCOPE) (SCOPE)');
  });

  it('RPT-06 names no customer while the customers are switched off (S3)', async () => {
    const place = async () =>
      table(await run('RPT-06', 'RX1', { columns: ['person', 'first_place'], filters: { userId: org.p.P1 } }));
    expect(await place()).toEqual(['P1@RX1 Shop of P1']);
    const entitlements = h.app.get(EntitlementService);
    const load = entitlements.snapshot.bind(entitlements);
    const spy = vi.spyOn(entitlements, 'snapshot').mockImplementation(async (tenantId) => {
      const x = await load(tenantId);
      const modules = x.entitlements.modules as unknown;
      return {
        ...x,
        entitlements: {
          ...x.entitlements,
          modules: (Array.isArray(modules)
            ? modules.filter((m) => m !== 'customers')
            : { ...(modules as object), customers: false }) as never,
        },
      };
    });
    try {
      expect(await place()).toEqual(['P1@RX1 Maharashtra']); // no customer: the territory
    } finally {
      spy.mockRestore();
    }
  });

  it('a report on positions leaves it to the figure to say that somebody is not visible', async () => {
    const filters = { period: { from: RPT.before, to: RPT.sun } };
    const r = await run('RPT-06', null, { columns: ['person', 'distance'], filters }, 'lead');
    expect(new Set(table(r, ['person']))).toEqual(new Set(['P1@RX1', 'P2@RX1']));
    // Moved had 30 km in RX1 and is out of the lead's sight today
    expect([r.hiddenPeople, r.hiddenPeopleWhy]).toEqual([true, undefined]);
    expect(r.tiles.some((t) => t.hiddenPeople)).toBe(true);
  });
});
