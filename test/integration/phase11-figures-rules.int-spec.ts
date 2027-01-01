import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { addDays } from '../../src/common/dates.js';
import { MAX_CALCULATED } from '../../src/insights/kpi/figure-period.js';
import type { KpiFormula } from '../../src/insights/kpi/catalogue.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg, show } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const [MON, TUE, WED, THU] = FIX.days as unknown as [string, string, string, string];
const PLANNED = 'planned_visits';
const DONE = 'completed_visits';
const ADHERENCE = 'visit_adherence_pct';
const COVERAGE = 'coverage_pct';
const SCORE = 'productivity_score';
const done = (weight: number): KpiFormula => ({ kind: 'SUM', numerator: { completed_visits: weight }, scale: 1 });

/**
 * The rules of a request besides the numbers of KPI-FIX (PHASE11_CONTRACT §2.7, §8.2a): what is refused and with which
 * code, the period before, versions of a definition, closed weeks, and until when an answer is complete. The people of
 * this spec have facts written directly; expected numbers are typed.
 */
describeDb('Phase 11 B4a — rules of a request (§2.7, §8.2a)', () => {
  let h: Harness;
  let o: FigureOrg;
  let n: FigureOrg['n'];
  let admin: WebSession;
  const node = (name: string) => ({ kind: 'NODE', id: n[name] });
  const user = (name: string) => ({ kind: 'USER', id: o.p[name] });

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'KFR');
    n = o.n;
    for (const x of ['Q', 'Q2', 'Comp', 'Closed', 'Old', 'Ver', 'Asof', 'Other', 'Joined', 'Before', 'Between'])
      await o.node(x, 'Root');
    await o.node('Terr', 'Area');
    await o.kpi('x_ver', 'COUNT', [
      { formula: done(1), from: '2000-01-01' },
      { formula: done(10), from: WED, saved: WED },
    ]);
    await o.kpi('x_level', 'COUNT', [
      { formula: done(1), from: '2000-01-01' },
      { formula: done(1), from: WED, saved: WED, thresholds: { good: 5, warn: 1 } },
    ]);
    await o.kpi('x_order', 'COUNT', [
      { formula: { kind: 'SUM', numerator: { 'outcome:ORDER': 1 }, scale: 1 }, from: '2000-01-01' },
    ]);
    await h.owner.kpiDefinition.updateMany({
      where: { tenantId: o.tenantId, code: SCORE },
      data: { active: true },
    });
    admin = await o.start();
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  // ───────────────────────────── refused requests ─────────────────────────────

  describe('refused, with the field and the code', () => {
    const issue = async (route: 'values' | 'breakdown', body: object, s = admin) => {
      const r = await o.ask(s, route, body);
      const [d] = (r.body.error?.details ?? []) as { path: string; code?: string }[];
      return [r.status, r.body.error?.code as string, d?.path, d?.code];
    };
    const bad = (path: string, code: string) => [400, 'VALIDATION_FAILED', path, code];

    it('codes', async () => {
      expect(await issue('values', { codes: [PLANNED, 'nothing'] })).toEqual(bad('codes.1', 'UNKNOWN_KPI'));
      const many = Array.from({ length: 31 }, (_, i) => `k${i}`);
      for (const [route, body] of [
        ['values', { codes: [] }],
        ['values', { codes: [PLANNED, PLANNED] }],
        ['values', { codes: many }],
        ['values', { codes: many.slice(0, 11), bucket: 'WEEK' }],
        ['breakdown', { codes: many.slice(0, 11), by: 'PEOPLE' }],
        ['values', { codes: [PLANNED], more: 1 }],
        ['values', { codes: [PLANNED], subject: { kind: 'TEAM', id: randomUUID() } }],
      ] as const)
        expect((await issue(route, body)).slice(0, 2), JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
    });

    it('period', async () => {
      const ask = (period: object, more: object = {}) => issue('values', { codes: [PLANNED], period, ...more });
      expect(await ask({ from: TUE, to: MON })).toEqual(bad('period.to', 'WRONG_ORDER'));
      expect(await ask({ from: '2025-12-31', to: '2027-01-01' })).toEqual(bad('period.to', 'OUT_OF_RANGE'));
      // at most 366 days after today
      expect(await ask({ from: '2028-01-13', to: '2028-01-13' })).toEqual(bad('period.to', 'OUT_OF_RANGE'));
      const days = { bucket: 'DAY' };
      expect((await ask({ from: '2026-10-01', to: '2026-12-31' }, days))[0]).toBe(200); // 92 days
      expect((await ask({ from: '2026-10-01', to: '2027-01-01' }, days)).at(-1)).toBe('OUT_OF_RANGE');
      const day = await h.owner.planningPeriod.create({
        data: { tenantId: o.tenantId, kind: 'DAY', startDate: D(MON), endDate: D(MON) },
      });
      expect(await ask({ periodId: day.id })).toEqual(bad('period.periodId', 'NOT_ALLOWED'));
      const other = await seedTestTenant(h, 'KFRO');
      const theirs = await h.owner.planningPeriod.create({
        data: { tenantId: other.tenantId, kind: 'WEEK', startDate: D('2027-03-01'), endDate: D('2027-03-07') },
      });
      expect((await ask({ periodId: theirs.id })).slice(0, 2)).toEqual([404, 'NOT_FOUND']);
    });

    it('filters, days and targets', async () => {
      const codes = [PLANNED];
      const f = { nodeId: n.Q };
      for (const subject of [{ kind: 'ME' }, { kind: 'USER', id: o.f.users.A }])
        expect((await issue('values', { codes, subject, filters: f })).at(-1)).toBe('NOT_ALLOWED');
      // a score has days as long as none of its components is a figure of whole weeks
      await o.kpi('x_score', 'PERCENT', [
        {
          formula: { kind: 'COMPOSITE', components: { [COVERAGE]: 1, [ADHERENCE]: 1 }, scale: 1 },
          from: '2000-01-01',
        },
      ]);
      expect((await issue('values', { codes: [SCORE], bucket: 'DAY' }))[0]).toBe(200);
      for (const code of [COVERAGE, 'x_score']) {
        expect(await issue('values', { codes: [code], bucket: 'DAY' })).toEqual(bad('bucket', 'NOT_ALLOWED'));
        expect(await issue('breakdown', { codes: [code], by: 'DAY' })).toEqual(bad('by', 'NOT_ALLOWED'));
      }
      const target = { codes: ['target_achievement_pct'] };
      expect(await issue('values', target)).toEqual(bad('targetType', 'REQUIRED'));
      expect(await issue('values', { ...target, targetType: 'NONE' })).toEqual(bad('targetType', 'NOT_IN_LIST'));
      expect(await issue('breakdown', { ...target, targetType: 'SALES', by: 'DAY' })).toEqual(bad('by', 'NOT_ALLOWED'));
    });

    it('coverage of weeks or months that are not stored: only a few of them in one request, and the answer says how long', async () => {
      const end = addDays(MON, -1);
      const back = (days: number) => ({ from: addDays(end, 1 - days), to: end });
      const ask = (days: number, more: object) =>
        o.ask(admin, 'values', { codes: [COVERAGE], period: back(days), ...more });
      for (const [bucket, more] of [
        ['WEEK', {}],
        ['MONTH', {}],
        ['WEEK', { compare: 'PREVIOUS' }],
      ] as const) {
        const r = await ask(366, { bucket, ...more });
        expect([r.status, r.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
        const [d] = r.body.error.details as { path: string; code: string; params: { maxDays: number } }[];
        expect(d).toMatchObject({ path: 'bucket', code: 'CALCULATED_RANGE_TOO_LONG' });
        expect(d!.params.maxDays).toBe((MAX_CALCULATED - 2 - Object.keys(more).length) * (bucket === 'WEEK' ? 7 : 28));
        // the length it names fits, wherever it begins in a week or month
        for (let i = 0; i < 7; i++) {
          const to = addDays(end, -i * (bucket === 'WEEK' ? 1 : 5));
          const period = { from: addDays(to, 1 - d!.params.maxDays), to };
          expect((await ask(1, { bucket, ...more, period })).status, JSON.stringify(period)).toBe(200);
        }
      }
      // other figures come from the stored days; the period as a whole is one calculation
      expect((await issue('values', { codes: [PLANNED], period: back(366), bucket: 'WEEK' }))[0]).toBe(200);
      expect((await ask(366, {})).status).toBe(200);
      // what is not in scope says nothing about its length
      const nobody = { subject: { kind: 'USER', id: randomUUID() }, bucket: 'WEEK' };
      expect((await ask(366, nobody)).status).toBe(404);
    });

    it('what a breakdown cannot combine', async () => {
      const ask = (body: object) => issue('breakdown', { codes: [PLANNED], ...body });
      expect(await ask({ by: 'PEOPLE', subject: { kind: 'USER', id: o.f.users.A } })).toEqual(bad('by', 'NOT_ALLOWED'));
      expect(await ask({ by: 'CHILD_NODES', subject: node('Q'), tree: 'TERRITORY' })).toEqual(
        bad('tree', 'NOT_ALLOWED'),
      );
      expect(await ask({ by: 'PEOPLE', tree: 'TERRITORY' })).toEqual(bad('tree', 'NOT_ALLOWED'));
      expect(await ask({ by: 'DAY', q: 'a' })).toEqual(bad('q', 'NOT_ALLOWED'));
      expect(await ask({ by: 'DAY', sort: { by: 'NAME', dir: 'ASC' } })).toEqual(bad('sort.by', 'NOT_ALLOWED'));
      expect(await ask({ by: 'PEOPLE', sort: { by: 'DATE', dir: 'ASC' } })).toEqual(bad('sort.by', 'NOT_ALLOWED'));
      expect(await ask({ by: 'PEOPLE', sort: { by: 'VALUE', dir: 'ASC' } })).toEqual(bad('sort.code', 'REQUIRED'));
      expect(await ask({ by: 'PEOPLE', sort: { by: 'VALUE', code: DONE, dir: 'ASC' } })).toEqual(
        bad('sort.code', 'NOT_IN_LIST'),
      );
    });

    it('outside the scope: 404 when nothing opens, `omitted` when something does', async () => {
      const all = FIX_MANAGER_KEYS.filter((k) => k !== 'plan.record.view');
      await addFixViewer(h, o.f, {
        name: 'Two scopes',
        mobile: '9000008898',
        places: [['ORG_REPORTING', n.Q!]],
        grants: [
          { scope: 'REPORTING_SUBTREE', keys: all },
          { scope: 'OWN', keys: ['plan.record.view'] },
        ],
      });
      const s = await webLogin(h, o.f.T.code, '9000008898', DEMO_PASSWORD);
      const omitted = async (subject: object | undefined, codes: string[]) =>
        (await o.values(s, { codes, subject })).omitted;
      // planned visits need plan.record.view, which opens only the person
      expect(await omitted(node('Q'), [PLANNED, DONE])).toEqual([{ code: PLANNED, reason: 'SCOPE' }]);
      for (const body of [
        { codes: [PLANNED], subject: node('Q') },
        { codes: [DONE], subject: node('Other') },
        { codes: [DONE], subject: { kind: 'ORG' } },
        { codes: [DONE], subject: node('Q'), filters: { nodeId: n.Other } },
        { codes: [DONE], subject: node('Q'), filters: { userId: o.f.users.A } },
        { codes: [DONE], subject: { kind: 'NODE', id: randomUUID() } },
      ])
        expect((await issue('values', body, s)).slice(0, 2), JSON.stringify(body)).toEqual([404, 'NOT_FOUND']);
      expect((await o.values(s, { codes: [DONE] })).subject).toMatchObject({ kind: 'NODE', id: n.Q });

      // the reasons of the settings: switched off, without a formula, module off, no permission
      await h.owner.kpiDefinition.updateMany({
        where: { tenantId: o.tenantId, code: 'x_level' },
        data: { active: false },
      });
      expect(await omitted(node('Q'), ['x_level', 'distance_travelled', DONE])).toEqual([
        { code: 'x_level', reason: 'INACTIVE' },
      ]);
      await h.owner.kpiDefinition.updateMany({
        where: { tenantId: o.tenantId, code: 'x_level' },
        data: { active: true },
      });
      await addFixViewer(h, o.f, {
        name: 'Only visits',
        mobile: '9000008897',
        places: [['ORG_REPORTING', n.Q!]],
        grants: [
          { scope: 'REPORTING_SUBTREE', keys: ['portal.org.access', 'dashboard.team.view', 'visit.record.view'] },
        ],
      });
      const v = await webLogin(h, o.f.T.code, '9000008897', DEMO_PASSWORD);
      // a score needs the keys of every component: one is missing, so the whole score is left out
      expect((await o.values(v, { codes: [SCORE, DONE], subject: node('Q') })).omitted).toEqual([
        { code: SCORE, reason: 'PERMISSION' },
      ]);
    });
  });

  // ───────────────────────────── filters ─────────────────────────────

  it('filters: team membership and both places on the day itself, for coverage on the last day', async () => {
    await o.person('In', 'Q');
    await o.person('Out', 'Q');
    await o.place(o.p.In!, 'Terr');
    await o.place(o.p.Out!, 'Terr', TUE);
    const team = await h.owner.team.create({ data: { tenantId: o.tenantId, code: 'KFRT', name: 'Team' } });
    const member = (name: string, from: string, to: string | null) =>
      h.owner.teamMembership.create({
        data: {
          tenantId: o.tenantId,
          teamId: team.id,
          userId: o.p[name]!,
          effectiveFrom: D(from),
          effectiveTo: to ? D(to) : null,
        },
      });
    await member('In', WED, null);
    await member('Out', '2026-11-01', TUE);
    const terr = { territoryNodeId: n.Terr };
    for (const day of [MON, TUE, WED, THU]) {
      await o.fact('In', 'Q', day, { completedVisits: 1, ...terr });
      await o.fact('Out', 'Q', day, { completedVisits: 10, ...(day <= TUE ? terr : { territoryNodeId: null }) });
    }
    const value = async (filters: object, codes = [DONE]) =>
      (await o.values(admin, { codes, subject: node('Q'), filters })).items.map(show);
    // Out on Mon and Tue, In on Wed and Thu
    expect(await value({ teamId: team.id })).toEqual(['22.00']);
    expect(await value({ territoryNodeId: n.Terr })).toEqual(['24.00']);
    expect(await value({ teamId: team.id, territoryNodeId: n.Terr, userId: o.p.In })).toEqual(['2.00']);
    expect(
      (await o.values(admin, { codes: [DONE], filters: { nodeId: n.Q, territoryNodeId: n.Terr } })).items.map(show),
    ).toEqual(['24.00']);
    // coverage of KPI-FIX: T1 (54.55) and of it only the customers of people placed in North on Sunday
    const cover = (filters: object) =>
      o.values(admin, { codes: [COVERAGE], subject: { kind: 'NODE', id: o.f.nodes.t1 }, filters });
    const north = (await cover({ nodeId: o.f.nodes.north })).items[0]!;
    const south = (await cover({ nodeId: o.f.nodes.south })).items[0]!;
    const both = (await cover({})).items[0]!;
    expect(both.value).toBe('54.55');
    // every customer of T1 has a person in North or South, or none: the parts never add up to more
    for (const part of ['numerator', 'denominator'] as const)
      expect(Number(north[part]) + Number(south[part])).toBeLessThanOrEqual(Number(both[part]));
    expect(Number(north.denominator)).toBeGreaterThan(0);
  });

  it('coverage of one person in days that are not stored: read from their customers, the same as their row', async () => {
    const period = { from: MON, to: WED };
    const parts = (v: object) => {
      const { numerator, denominator } = v as { numerator?: string; denominator?: string };
      return [numerator, denominator];
    };
    const all = await o.parts(admin, { by: 'PEOPLE', codes: [COVERAGE], subject: { kind: 'ORG' }, period });
    const rows = all.rows.map((r) => [r.key.id!, parts(r.values[0]!)] as const);
    expect(rows.filter(([, [, due]]) => Number(due) > 0).length).toBeGreaterThan(1);
    for (const [id, row] of rows) {
      const own = await o.values(admin, { codes: [COVERAGE], subject: { kind: 'USER', id }, period });
      const chosen = await o.values(admin, { codes: [COVERAGE], filters: { userId: id }, period });
      expect([parts(own.items[0]!), parts(chosen.items[0]!)]).toEqual([row, row]);
    }
  });

  // ───────────────────────────── compare ─────────────────────────────

  describe('compare', () => {
    beforeAll(async () => {
      await o.person('Cmp', 'Comp');
      const set = (day: string, v: object) => o.fact('Cmp', 'Comp', day, v);
      await set('2026-12-30', { plannedToDate: 5, completedPlannedVisits: 3, completedVisits: 4, plannedVisits: 5 });
      await set(MON, { plannedToDate: 19, completedPlannedVisits: 12, completedVisits: 3, plannedVisits: 19 });
      await set(TUE, { completedVisits: 5 });
      await set('2027-01-08', { completedVisits: 7, plannedVisits: 2 });
      await set('2027-01-11', { completedVisits: 6, plannedVisits: 6 });
      await set('2027-01-14', { plannedVisits: 4 });
    });
    const item = async (code: string, period: object) =>
      (await o.values(admin, { codes: [code], subject: node('Comp'), period, compare: 'PREVIOUS' })).items[0]!;

    it('a finished week with the week before: points for a percentage, per cent for the rest', async () => {
      const week = { from: MON, to: '2027-01-10' };
      const before = { from: '2026-12-28', to: '2027-01-03' };
      const pct = await item(ADHERENCE, week);
      expect(pct).toMatchObject({ value: '63.16', previous: '60.00', previousPeriod: before, changePoints: '3.16' });
      expect(pct).not.toHaveProperty('changePct');
      const sum = await item(DONE, week);
      expect(sum).toMatchObject({ value: '15.00', previous: '4.00', previousPeriod: before, changePct: '275.00' });
      expect(sum).not.toHaveProperty('changePoints');
    });

    it('one day, and any other range: the same number of days directly before', async () => {
      expect(await item(DONE, { from: TUE, to: TUE })).toMatchObject({
        previous: '3.00',
        previousPeriod: { from: MON, to: MON },
        changePct: '66.67',
      });
      expect(await item(DONE, { from: WED, to: '2027-01-08' })).toMatchObject({
        value: '7.00',
        previous: '8.00',
        previousPeriod: { from: '2027-01-03', to: TUE },
        changePct: '-12.50',
      });
      // a base of 0
      expect(await item(DONE, { from: MON, to: MON })).toMatchObject({
        value: '3.00',
        previous: '0.00',
        changePct: null,
      });
    });

    it('the running week: as many days as have passed, planned visits against the whole week before', async () => {
      const period = { preset: 'THIS_WEEK' };
      expect(await item(DONE, period)).toMatchObject({
        value: '6.00',
        previous: '3.00',
        previousPeriod: { from: MON, to: MON },
        changePct: '100.00',
      });
      expect(await item(PLANNED, period)).toMatchObject({
        value: '10.00',
        previous: '21.00',
        previousPeriod: { from: MON, to: '2027-01-10' },
        changePct: '-52.38',
      });
      // coverage of a running week is not finished: no change
      expect(await item(COVERAGE, period)).toMatchObject({
        previousPeriod: { from: MON, to: '2027-01-10' },
        changePoints: null,
      });
      expect(await item(DONE, { preset: 'THIS_MONTH' })).toMatchObject({
        previousPeriod: { from: '2026-12-01', to: '2026-12-11' },
      });
      // today alone is not finished either
      expect(await item(DONE, { preset: 'TODAY' })).toMatchObject({ value: '6.00', previous: '0.00', changePct: null });
    });
  });

  // ───────────────────────────── versions ─────────────────────────────

  it('one version for the whole period, the one of its last day; a trend point has its own', async () => {
    await o.person('Ver', 'Ver');
    for (const day of [MON, TUE, WED, THU]) await o.fact('Ver', 'Ver', day, { completedVisits: 1 });
    const one = async (code: string, period: object, more: object = {}) =>
      (await o.values(admin, { codes: [code], subject: node('Ver'), period, ...more })).items[0]!;
    const until = await one('x_ver', { from: MON, to: TUE });
    expect(until).toMatchObject({ value: '2.00', definitionVersion: 1 });
    expect(until).not.toHaveProperty('definitionChanged');
    const week = await one('x_ver', { from: MON, to: '2027-01-10' }, { bucket: 'DAY', compare: 'PREVIOUS' });
    expect(week).toMatchObject({
      value: '40.00',
      definitionVersion: 2,
      definitionChanged: { from: WED, version: 2 },
      changePct: null, // the week before has another formula
    });
    expect(week.trend!.map(show as never)).toEqual(['1.00', '1.00', '10.00', '10.00', '0.00', '0.00', '0.00']);
    expect(await one('x_ver', { from: WED, to: THU })).not.toHaveProperty('definitionChanged');
    // new thresholds alone change no figure
    const level = await one('x_level', { from: MON, to: '2027-01-10' });
    expect(level).toMatchObject({ value: '4.00', definitionVersion: 2, level: 'WARN' });
    expect(level).not.toHaveProperty('definitionChanged');
    // a definition saved for a later day of the running week changes nothing before that day
    await o.kpi('x_later', 'COUNT', [
      { formula: done(1), from: '2000-01-01' },
      { formula: done(10), from: '2027-01-14', saved: '2027-01-10' },
    ]);
    await o.fact('Ver', 'Ver', '2027-01-11', { completedVisits: 3 });
    expect(await one('x_later', { preset: 'THIS_WEEK' })).toMatchObject({ value: '3.00', definitionVersion: 1 });
  });

  it('a score without a component that is not calculated yet names it', async () => {
    await o.person('Sco', 'Q2');
    await o.fact('Sco', 'Q2', MON, {
      attendedDays: null,
      workingDay: 1,
      plannedToDate: 2,
      completedPlannedVisits: 1,
      tasksDue: 1,
      tasksClosed: 1,
      tasksOnTime: 1,
    });
    const v = (await o.values(admin, { codes: [SCORE], subject: node('Q2') })).items[0]!;
    expect(v).toMatchObject({ value: null, reason: 'RETENTION' });
    expect(v.missingComponents).toEqual([expect.objectContaining({ code: 'attendance_pct', reason: 'RETENTION' })]);
  });

  // ───────────────────────────── until when the figures are complete ─────────────────────────────

  describe('asOf', () => {
    const at = async (codes: string[], subject: object, period?: object) => {
      const r = await o.values(admin, { codes, subject, ...(period ? { period } : {}) });
      return r.asOf === r.generatedAt ? 'now' : r.asOf;
    };
    const running = { preset: 'THIS_WEEK' };
    const mark = '2027-01-11T02:00:00.000Z';
    beforeAll(async () => {
      await o.person('Asof', 'Asof');
      await o.fact('Asof', 'Asof', TUE, { completedVisits: 1 });
      await h.owner.kpiFactState.updateMany({
        where: { tenantId: o.tenantId },
        data: { rolloverDay: D('2027-01-10'), periodAt: new Date(FIX.now), todayAt: new Date(FIX.now) },
      });
      await h.owner.kpiPeriodMark.deleteMany({ where: { tenantId: o.tenantId } });
      await h.owner.kpiRangeMark.deleteMany({ where: { tenantId: o.tenantId } });
      await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId: o.tenantId } });
    });

    it('an open mark counts for the subject and the days it is about', async () => {
      expect(await at([DONE], node('Asof'))).toBe('now');
      // one that was set aside: the request does not calculate it itself
      const m = await h.owner.kpiDirtyMark.create({
        data: { tenantId: o.tenantId, userId: o.p.Asof!, date: D(TUE), reason: 'failed:x', markedAt: new Date(mark) },
      });
      expect(await at([DONE], node('Asof'))).toBe(mark);
      expect(await at([DONE], user('Asof'))).toBe(mark);
      expect(await at([DONE], node('Other'))).toBe('now');
      expect(await at([DONE], node('Asof'), { from: WED, to: THU })).toBe('now');
      await h.owner.kpiDirtyMark.delete({ where: { id: m.id } });
      const r = await h.owner.kpiRangeMark.create({
        data: {
          tenantId: o.tenantId,
          userId: null,
          fromDay: D(TUE),
          toDay: D(WED),
          reason: 'definition',
          createdAt: new Date(mark),
        },
      });
      expect(await at([DONE], node('Other'))).toBe(mark);
      expect(await at([DONE], node('Other'), { from: THU, to: THU })).toBe('now');
      await h.owner.kpiRangeMark.delete({ where: { id: r.id } });
    });

    it('a comparison also waits for changes of the period before', async () => {
      const ask = { codes: [DONE], subject: node('Asof'), period: { from: '2027-01-11', to: '2027-01-17' } };
      const when = async (answer: Promise<{ asOf: string; generatedAt: string }>) => {
        const r = await answer;
        return r.asOf === r.generatedAt ? 'now' : r.asOf;
      };
      const all = async (compare: object) => [
        await when(o.values(admin, { ...ask, ...compare })),
        await when(o.values(admin, { ...ask, ...compare, bucket: 'DAY' })),
        await when(o.parts(admin, { ...ask, ...compare, by: 'PEOPLE' })),
      ];
      const before = { compare: 'PREVIOUS' };
      // the running week is compared with the same days of the week before: Monday 4 January
      const m = await h.owner.kpiDirtyMark.create({
        data: { tenantId: o.tenantId, userId: o.p.Asof!, date: D(MON), reason: 'failed:x', markedAt: new Date(mark) },
      });
      expect(await all(before)).toEqual([mark, mark, mark]);
      expect(await all({})).toEqual(['now', 'now', 'now']);
      // a day of that week that is not compared changes nothing
      await h.owner.kpiDirtyMark.update({ where: { id: m.id }, data: { date: D('2027-01-10') } });
      expect(await all(before)).toEqual(['now', 'now', 'now']);
      await h.owner.kpiDirtyMark.delete({ where: { id: m.id } });
      const r = await h.owner.kpiRangeMark.create({
        data: {
          tenantId: o.tenantId,
          userId: null,
          fromDay: D(MON),
          toDay: D(MON),
          reason: 'definition',
          createdAt: new Date(mark),
        },
      });
      expect(await all(before)).toEqual([mark, mark, mark]);
      expect(await all({})).toEqual(['now', 'now', 'now']);
      await h.owner.kpiRangeMark.delete({ where: { id: r.id } });
      // nights without a run in the compared days
      const state = (day: string) =>
        h.owner.kpiFactState.updateMany({ where: { tenantId: o.tenantId }, data: { rolloverDay: D(day) } });
      await state('2027-01-03');
      expect(await all(before)).toEqual(Array(3).fill('2027-01-03T18:30:00.000Z'));
      await state('2027-01-10');
    });

    it('the times of the job, each only where it matters', async () => {
      const state = (data: object) => h.owner.kpiFactState.updateMany({ where: { tenantId: o.tenantId }, data });
      const early = new Date('2027-01-11T03:00:00.000Z');
      const north = { kind: 'NODE', id: o.f.nodes.north };
      // stored coverage: only while the period runs
      await state({ periodAt: early });
      expect(await at([COVERAGE], north)).toBe('now');
      expect([early.toISOString(), 'now']).toContain(await at([COVERAGE], north, running));
      const week = await h.owner.planningPeriod.findFirstOrThrow({
        where: { tenantId: o.tenantId, kind: 'WEEK', startDate: D(MON) },
      });
      const p = await h.owner.kpiPeriodMark.create({
        data: { tenantId: o.tenantId, periodId: week.id, markedAt: new Date(mark) },
      });
      expect(await at([COVERAGE], north)).toBe(mark);
      expect(await at([DONE], north)).toBe('now');
      await h.owner.kpiPeriodMark.delete({ where: { id: p.id } });
      // positions and tasks of today
      await state({ periodAt: new Date(FIX.now), todayAt: early });
      expect(await at(['distance_travelled'], north, running)).toBe(early.toISOString());
      expect(await at(['task_completion_pct'], north, running)).toBe(early.toISOString());
      expect(await at([DONE], north, running)).toBe('now');
      expect(await at(['distance_travelled'], north)).toBe('now');
      // the server missed nights: the figures end before the first day without a run (midnight in Kolkata)
      await state({ todayAt: new Date(FIX.now), rolloverDay: D('2027-01-07') });
      expect(await at([DONE], north)).toBe('2027-01-07T18:30:00.000Z');
      expect(await at([DONE], north, { from: MON, to: THU })).toBe('now');
      // the last run lies before the period: nothing of it was calculated, so it ends where it begins
      await state({ rolloverDay: D('2026-12-31') });
      expect(await at([DONE], north)).toBe('2027-01-03T18:30:00.000Z');
      // today alone misses nothing: the nightly run of a day comes after it
      expect(await at([DONE], north, { preset: 'TODAY' })).toBe('now');
      // no nightly run yet at all, also without a row of the state: from the first day of the organization
      await state({ rolloverDay: null });
      expect(await at([DONE], north)).toBe('2027-01-03T18:30:00.000Z');
      const row = await h.owner.kpiFactState.findUniqueOrThrow({ where: { tenantId: o.tenantId } });
      await h.owner.kpiFactState.delete({ where: { tenantId: o.tenantId } });
      expect(await at([DONE], north)).toBe('2027-01-03T18:30:00.000Z');
      await h.owner.kpiFactState.create({ data: row });
      await state({ rolloverDay: D('2027-01-10') });
    });
  });

  // ───────────────────────────── closed weeks ─────────────────────────────

  describe('a closed week', () => {
    const week = { from: MON, to: '2027-01-10' };
    const close = async (day: string) => {
      const p = await h.owner.planningPeriod.upsert({
        where: { tenantId_kind_startDate: { tenantId: o.tenantId, kind: 'WEEK', startDate: D(day) } },
        create: {
          tenantId: o.tenantId,
          kind: 'WEEK',
          startDate: D(day),
          endDate: new Date(D(day).getTime() + 6 * 86_400_000),
          status: 'CLOSED',
          closedAt: new Date('2027-01-11T03:00:00Z'),
        },
        update: { status: 'CLOSED', closedAt: new Date('2027-01-11T03:00:00Z') },
      });
      return p.id;
    };
    beforeAll(async () => {
      for (const x of ['c1', 'c2']) await o.person(x, 'Closed');
      const set = (name: string, day: string, v: object, edition: 'LIVE' | 'CLOSED') =>
        o.fact(name, 'Closed', day, v, edition);
      // closed with 1 of 2 and 3 of 4; c1 sent one visit later; the closure carried the pending visit
      await set(
        'c1',
        MON,
        { plannedToDate: 2, completedPlannedVisits: 1, completedVisits: 1, pendingVisits: 1 },
        'CLOSED',
      );
      await set('c2', TUE, { plannedToDate: 4, completedPlannedVisits: 3, completedVisits: 3 }, 'CLOSED');
      await set(
        'c1',
        MON,
        { plannedToDate: 2, completedPlannedVisits: 2, completedVisits: 2, dyn: { 'outcome:ORDER': 0 } },
        'LIVE',
      );
      await set(
        'c2',
        TUE,
        { plannedToDate: 4, completedPlannedVisits: 3, completedVisits: 3, dyn: { 'outcome:ORDER': 2 } },
        'LIVE',
      );
      await close(MON);
    });

    it('the closed value, and the present one beside it when it differs', async () => {
      const r = await o.values(admin, {
        codes: [ADHERENCE, DONE, 'pending_visits', 'x_order'],
        subject: node('Closed'),
      });
      expect(r.period).toMatchObject({ kind: 'WEEK', closed: true });
      const [adherence, visits, pending, order] = r.items as [object, object, object, object];
      expect(adherence).toMatchObject({ value: '66.67', current: '83.33', changedSinceClosure: true }); // 4 ÷ 6, 5 ÷ 6
      expect(visits).toMatchObject({ value: '4.00', current: '5.00', changedSinceClosure: true });
      // the closure itself settles pending work: no late data
      expect(pending).toMatchObject({ value: '1.00', current: '0.00' });
      expect(pending).not.toHaveProperty('changedSinceClosure');
      // the closed copy lacks a key that this definition needs
      expect(order).toMatchObject({ value: '2.00', closedValueAvailable: false });
    });

    it('rows and days add up to the closed figure; an equal one has nothing beside it', async () => {
      const people = await o.parts(admin, { by: 'PEOPLE', codes: [DONE], subject: node('Closed') });
      expect(people.rows.map((r) => [r.key.name, r.values[0]!.value, r.values[0]!.current])).toEqual([
        ['c1', '1.00', '2.00'],
        ['c2', '3.00', undefined],
      ]);
      expect(people.totals[0]).toMatchObject({ value: '4.00', current: '5.00' });
      const days = await o.parts(admin, { by: 'DAY', codes: [DONE], subject: node('Closed') });
      expect(days.rows.map((r) => show(r.values[0]!))).toEqual([
        '1.00',
        '3.00',
        '0.00',
        '0.00',
        '0.00',
        '0.00',
        '0.00',
      ]);
      const trend = await o.values(admin, { codes: [DONE], subject: node('Closed'), bucket: 'DAY' });
      expect(trend.items[0]!.trend!.slice(0, 2).map((t) => t.value)).toEqual(['1.00', '3.00']);
    });

    it('a month and a free range use the present values, a point that is the week its closed one', async () => {
      const value = async (period: object) =>
        (await o.values(admin, { codes: [DONE], subject: node('Closed'), period })).items[0]!;
      expect(await value({ from: MON, to: '2027-01-09' })).toMatchObject({ value: '5.00' });
      const month = await o.values(admin, {
        codes: [DONE],
        subject: node('Closed'),
        period: { from: '2027-01-01', to: '2027-01-31' },
        bucket: 'WEEK',
      });
      expect(month.period.closed).toBe(false);
      expect(month.items[0]).toMatchObject({ value: '5.00' });
      expect(month.items[0]!.trend!.map((t) => t.value)).toEqual(['0.00', '4.00', '0.00']);
    });

    it('a definition saved after the closure does not touch the week, not even one that starts before it', async () => {
      await o.kpi('x_restated', 'COUNT', [
        { formula: done(1), from: '2000-01-01' },
        { formula: done(100), from: '2027-01-01', saved: '2027-01-12' },
      ]);
      const one = async (period: object) =>
        (await o.values(admin, { codes: ['x_restated'], subject: node('Closed'), period })).items[0]!;
      expect(await one(week)).toMatchObject({ value: '4.00', current: '5.00', definitionVersion: 1 });
      expect(await one({ from: MON, to: '2027-01-09' })).toMatchObject({ value: '500.00', definitionVersion: 2 });
    });

    it('for the closure itself: whole nodes from the closed facts, without a viewer', async () => {
      await o.kpi('x_kept', 'COUNT', [
        { formula: done(1), from: '2000-01-01' },
        { formula: done(100), from: '2027-01-01', saved: '2027-01-12' },
      ]);
      await o.kpi('x_mix', 'PERCENT', [
        { formula: { kind: 'COMPOSITE', components: { [ADHERENCE]: 1, x_done_pct: 1 }, scale: 1 }, from: '2000-01-01' },
      ]);
      const share: KpiFormula = {
        kind: 'RATIO',
        numerator: { completed_visits: 1 },
        denominator: { completed_visits: 2 },
        scale: 100,
      };
      await o.kpi('x_done_pct', 'PERCENT', [{ formula: share, from: '2000-01-01' }]);
      const { id: periodId } = await h.owner.planningPeriod.findFirstOrThrow({
        where: { tenantId: o.tenantId, kind: 'WEEK', startDate: D(MON) },
      });
      const closed = async (codes: string[], nodes: string[], modules = ['visits', 'beat_planning'], id = periodId) => {
        const values = await h.app.get(PrismaService).withTenant(o.tenantId, (tx) =>
          h.app.get(FiguresService).closedValues(
            tx,
            o.tenantId,
            id,
            'NODE',
            nodes.map((x) => n[x]!),
            codes,
            new Set(modules),
          ),
        );
        return nodes.map((x) => codes.map((code) => values.get(`${n[x]}|${code}`)));
      };
      // the closed 4 of 6, not the present 5; the definition of the closure; the node above has the same people
      const codes = [DONE, ADHERENCE, 'x_kept'];
      expect(await closed(codes, ['Closed', 'Root', 'Q'])).toEqual([
        ['4.00', '66.67', '4.00'],
        ['4.00', '66.67', '4.00'],
        ['0.00', null, '0.00'],
      ]);
      // the closure keeps no copy of these: the live value, of everybody; a day without a distance makes it unknown
      const travelled = async (name: string, day: string, set: object) =>
        h.owner.kpiDailyFact.updateMany({
          where: { tenantId: o.tenantId, userId: o.p[name]!, date: D(day), edition: 'LIVE' },
          data: set,
        });
      const live = () => closed(['new_customers', 'distance_travelled'], ['Closed'], ['customers', 'gps_tracking']);
      await travelled('c2', TUE, { newCustomers: 2, distanceKm: 7.5 });
      expect(await live()).toEqual([['2.00', null]]);
      await travelled('c1', MON, { distanceKm: 1.25 });
      expect(await live()).toEqual([['2.00', '8.75']]);
      // no value: a key the copy lacks, a module that is off, a target, an unknown code, no stored coverage
      const without = ['x_order', 'distance_travelled', 'target_achievement_pct', 'nothing', COVERAGE];
      expect(await closed(without, ['Closed'])).toEqual([without.map(() => null)]);
      // (4 ÷ 6 + 4 ÷ 8) ÷ 2; a component whose module is off is left out with its weight
      expect(await closed(['x_mix'], ['Closed'])).toEqual([['58.33']]);
      expect(await closed(['x_mix', ADHERENCE], ['Closed'], ['visits'])).toEqual([['50.00', null]]);
      // coverage as the closure stored it
      const key = { tenantId: o.tenantId, periodId };
      const data = { ...key, edition: 'CLOSED', userId: o.p.c1!, orgNodeId: n.Closed! };
      await h.owner.kpiPeriodFact.create({ data: { ...data, coverageDue: 8, coverageVisited: 2 } });
      expect(await closed([COVERAGE], ['Closed', 'Root'], ['visits', 'customers'])).toEqual([['25.00'], ['25.00']]);
      // only a week that is closed
      const open = await h.owner.planningPeriod.findFirstOrThrow({
        where: { tenantId: o.tenantId, kind: 'MONTH' },
      });
      await expect(closed(codes, ['Closed'], undefined, open.id)).rejects.toThrow('Not a closed week');
    });

    it('closed before Phase 11: a person from the summary of the week, everything else the present value', async () => {
      const day = '2026-12-21';
      await o.person('old', 'Old');
      const periodId = await close(day);
      await o.fact('old', 'Old', day, { completedVisits: 9, plannedVisits: 9, unplannedVisits: 2 });
      const closure = await h.owner.weekClosure.create({
        data: { tenantId: o.tenantId, periodId, status: 'DONE' },
      });
      await h.owner.weekSummary.create({
        data: {
          tenantId: o.tenantId,
          closureId: closure.id,
          periodId,
          userId: o.p.old!,
          planned: 9,
          completed: 7,
          unplanned: 2,
          adherencePct: 77.78,
        },
      });
      const period = { from: day, to: '2026-12-27' };
      const codes = [DONE, ADHERENCE, 'unplanned_visits', 'activities_done'];
      const person = await o.values(admin, { codes, subject: user('old'), period });
      expect(person.items[0]).toMatchObject({ value: '7.00', current: '9.00', changedSinceClosure: true });
      expect(person.items[1]).toMatchObject({ value: '77.78' });
      expect(person.items[1]).not.toHaveProperty('numerator');
      expect(person.items[2]).toMatchObject({ value: '2.00' });
      expect(person.items[2]).not.toHaveProperty('current');
      const team = await o.values(admin, { codes: [DONE], subject: node('Old'), period });
      expect(team.items[0]).toMatchObject({ value: '9.00', closedValueAvailable: false });
      const rows = await o.parts(admin, { by: 'PEOPLE', codes: [DONE], subject: node('Old'), period });
      expect(rows.rows[0]!.values[0]).toMatchObject({ value: '9.00', closedValueAvailable: false });
    });

    it('whoever the closure did not count has no closed value; whoever it counted keeps it, also a 0 (P11-B111)', async () => {
      const day = '2026-12-28';
      // j1 counted with 4; j4 counted with 0, its visits of the week synced after the closure
      for (const x of ['j1', 'j4']) await o.person(x, 'Joined');
      // j2 came after the closure; j3 had an account, but its first place was entered after the closure, back-dated
      await o.person('j2', 'Joined');
      await o.person('j3', 'Joined');
      await close(day);
      await o.fact('j1', 'Joined', day, { completedVisits: 4 }, 'CLOSED');
      await o.fact('j1', 'Joined', day, { completedVisits: 4 });
      await o.fact('j4', 'Joined', day, { completedVisits: 0 }, 'CLOSED');
      await o.fact('j4', 'Joined', day, { completedVisits: 3 });
      await h.owner.user.update({ where: { id: o.p.j2! }, data: { createdAt: new Date('2027-01-11T06:00:00Z') } });
      await o.fact('j2', 'Joined', day, { completedVisits: 2 });
      await o.fact('j3', 'Joined', day, { completedVisits: 1 });
      const period = { from: day, to: '2027-01-03' };
      const alone = async (who: string) =>
        (await o.values(admin, { codes: [DONE], subject: user(who), period })).items[0];
      expect(await alone('j1')).toMatchObject({ value: '4.00' });
      expect(await alone('j4')).toMatchObject({ value: '0.00', current: '3.00', changedSinceClosure: true });
      expect(await alone('j2')).toMatchObject({ value: '2.00', closedValueAvailable: false });
      expect(await alone('j3')).toMatchObject({ value: '1.00', closedValueAvailable: false });
      // the node's own total stays the closed one: 4 + 0, today 10
      const team = await o.values(admin, { codes: [DONE], subject: node('Joined'), period });
      expect(team.items[0]).toMatchObject({ value: '4.00', current: '10.00', changedSinceClosure: true });
      const rows = await o.parts(admin, { by: 'PEOPLE', codes: [DONE], subject: node('Joined'), period });
      expect(rows.rows.map((r) => [r.key.name, r.values[0]!.value, r.values[0]!.closedValueAvailable ?? true])).toEqual(
        [
          ['j1', '4.00', true],
          ['j2', '2.00', false],
          ['j3', '1.00', false],
          ['j4', '0.00', true],
        ],
      );
    });

    it('each closed week by itself: a node and a person made between two closures keep the later closed value (P11-B111)', async () => {
      const A = '2026-12-07';
      const B = '2026-12-14';
      const weekA = { from: A, to: '2026-12-13' };
      const weekB = { from: B, to: '2026-12-20' };
      await o.person('k0', 'Before');
      await o.person('k1', 'Between');
      await close(A);
      await close(B);
      // week A: only k0 was counted; the work of k1 in that week was entered later, back-dated. Closed facts are never
      // changed: the moment the closure wrote them is given at once
      const closedA = new Date('2026-12-14T03:00:00Z');
      const closedB = new Date('2026-12-21T03:00:00Z');
      await o.fact('k0', 'Before', A, { completedVisits: 1, computedAt: closedA }, 'CLOSED');
      await o.fact('k0', 'Before', A, { completedVisits: 1 });
      await o.fact('k1', 'Between', '2026-12-09', { completedVisits: 2 });
      // week B: k1 counted with 5, today 7
      await o.fact('k1', 'Between', B, { completedVisits: 5, computedAt: closedB }, 'CLOSED');
      await o.fact('k1', 'Between', B, { completedVisits: 7 });
      // the node was made after the closure of week A and before that of week B
      await h.owner.hierarchyNode.update({
        where: { id: n.Between! },
        data: { createdAt: new Date('2026-12-17T06:00:00Z') },
      });

      // a comparison: week B closed, week A beside it the present value (closed, the node would show 0)
      for (const subject of [node('Between'), user('k1')]) {
        const item = (await o.values(admin, { codes: [DONE], subject, period: weekB, compare: 'PREVIOUS' })).items[0]!;
        expect(item, JSON.stringify(subject)).toMatchObject({
          value: '5.00',
          current: '7.00',
          changedSinceClosure: true,
          previous: '2.00',
          previousPeriod: weekA,
        });
        expect(item).not.toHaveProperty('closedValueAvailable');
        // week A alone: no closed value
        const alone = (await o.values(admin, { codes: [DONE], subject, period: weekA })).items[0]!;
        expect(alone).toMatchObject({ value: '2.00', closedValueAvailable: false });
      }
      // a series of weeks: each point by its own week
      const series = await o.values(admin, {
        codes: [DONE],
        subject: node('Between'),
        period: { from: A, to: weekB.to },
        bucket: 'WEEK',
      });
      expect(series.items[0]!.trend!.map((t) => t.value)).toEqual(['2.00', '5.00']);
      // the days of one week follow that week
      const daysA = await o.values(admin, { codes: [DONE], subject: node('Between'), period: weekA, bucket: 'DAY' });
      expect(daysA.items[0]!.trend![2]!.value).toBe('2.00');
      const daysB = await o.values(admin, { codes: [DONE], subject: node('Between'), period: weekB, bucket: 'DAY' });
      expect(daysB.items[0]!.trend![0]!.value).toBe('5.00');
      // the rows of people: k1 counted in week B, not in week A
      const rowsOf = async (period: object) =>
        (await o.parts(admin, { by: 'PEOPLE', codes: [DONE], subject: node('Between'), period })).rows.map((r) => [
          r.key.name,
          r.values[0]!.value,
          r.values[0]!.closedValueAvailable ?? true,
        ]);
      expect(await rowsOf(weekB)).toEqual([['k1', '5.00', true]]);
      expect(await rowsOf(weekA)).toEqual([['k1', '2.00', false]]);
    });
  });

  // ───────────────────────────── days before the upgrade (last: it changes the whole organization) ─────────────────

  it('an upgraded organization: not calculated yet, no longer calculated, and calculated again with the new rules', async () => {
    const period = { from: '2025-11-03', to: '2025-11-09' };
    // a new organization: before its first day nothing happened
    expect((await o.values(admin, { codes: [DONE], subject: node('Q'), period })).items[0]).toMatchObject({
      value: '0.00',
    });
    await h.owner.tenant.update({
      where: { id: o.tenantId },
      data: { createdAt: new Date('2025-01-01T06:00:00Z') },
    });
    const { id } = await h.owner.kpiDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, code: 'productive_visit_pct' },
    });
    const v = await h.owner.kpiVersion.findFirstOrThrow({ where: { kpiId: id } });
    await h.owner.kpiVersion.update({
      where: { id: v.id },
      data: {
        definition: { ...(v.definition as object), release: 'phase-11' },
        createdAt: new Date(`${WED}T06:00:00Z`),
      },
    });
    const codes = [DONE, 'missed_visits'];
    const ask = (p: object) => o.values(admin, { codes, subject: { kind: 'ORG' }, period: p });
    // 400 days before the upgrade the oldest day that will be filled
    expect((await ask({ from: '2025-11-03', to: '2025-11-09' })).items.map(show)).toEqual(['RETENTION', 'RETENTION']);
    const before = await ask({ from: '2026-12-01', to: '2026-12-31' });
    expect(before.items.map(show)).toEqual(['BUILDING', 'BUILDING']);
    // days that are still calculated and a day whose positions were deleted: gone for good is said first (§2.2 v2.3)
    const km = 'distance_travelled';
    const mixed = async (name: string) =>
      (
        await o.values(admin, {
          codes: [km, DONE],
          subject: node(name),
          period: { from: '2026-12-01', to: '2026-12-31' },
        })
      ).items.map(show);
    expect(await mixed('Closed')).toEqual(['BUILDING', 'BUILDING']);
    await o.fact('c1', 'Closed', '2026-12-03', { completedVisits: 1, distanceKm: null });
    expect(await mixed('Closed')).toEqual(['RETENTION', 'BUILDING']);
    expect(await mixed('Q2')).toEqual(['BUILDING', 'BUILDING']);
    // from the day before the upgrade on everything is there
    const since = await ask({ from: TUE, to: TUE });
    expect(since.items.map((x) => x.reason)).toEqual([undefined, undefined]);
    // the organization as a whole: only the figures whose rule changed; a node also those of the team of the day
    expect(since.restated).toEqual({ on: WED, codes: ['missed_visits'] });
    const team = await o.values(admin, { codes, subject: node('Q'), period: { from: TUE, to: TUE } });
    expect(team.restated).toEqual({ on: WED, codes });
    expect(await ask({ from: WED, to: WED })).not.toHaveProperty('restated');
  });
});
