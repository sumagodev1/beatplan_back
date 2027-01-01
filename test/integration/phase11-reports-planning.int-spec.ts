import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { D, figureOrg, type FigureOrg, type Value } from '../fixtures/figure-org.js';
import { addFixViewer, FIX } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { reportFile } from '../support/report-file.js';

type Cell =
  | string
  | boolean
  | null
  | { code: string }
  | { id: string; name: string; node?: string }
  | { value: string; over?: true };
type Line = { cells: Record<string, Cell>; reasons?: Record<string, string>; changedSinceClosure?: true };
type Run = {
  subject: string;
  columns: { key: string; helpText: string | null }[];
  rows: ({ key: string } & Line)[];
  totals: Line;
  tiles: Value[];
  tilesIgnore?: string[];
  chart: { points: { key: string; label: string; values: (string | null)[] }[] } | null;
  pagination: { total: number };
  hiddenPeople?: true;
  hiddenPeopleWhy?: string[];
  hiddenFields?: string[];
};
const STANDARD = ['portal.org.access', 'report.standard.view'];
const VIEW = ['plan.record.view', 'visit.record.view', 'exception.record.view', 'customer.record.view'];
const WEEK = { from: FIX.from, to: FIX.to };
/** The week of the own records of this spec */
const OWN = { from: '2026-12-14', to: '2026-12-20' };
const [MON, TUE, WED, THU] = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'] as const;
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

/** Dates as MM-DD, times as HH:MM in Kolkata; the reason in brackets, or `-` when nothing says why. */
const shown = (r: Line, k: string): string => {
  const c = r.cells[k];
  if (c === null || c === undefined) return r.reasons?.[k] ? `(${r.reasons[k]})` : '-';
  // metres (§4.2d): the value, and `+` when the real one is more
  if (typeof c === 'object' && 'value' in c) return `${c.value}${c.over ? '+' : ''}`;
  if (typeof c === 'object') return 'name' in c ? (c.node ? `${c.name}@${c.node}` : c.name) : c.code;
  if (/^20\d\d-\d\d-\d\dT/.test(String(c)))
    return new Date(new Date(String(c)).getTime() + 330 * 60_000).toISOString().slice(11, 16);
  return /^20\d\d-\d\d-\d\d$/.test(String(c)) ? String(c).slice(5) : String(c);
};
const table = (r: Run, keys = r.columns.map((c) => c.key)) =>
  r.rows.map((x) => keys.map((k) => shown(x, k)).join(' | '));
const total = (r: Run, keys: string[]) => keys.map((k) => shown(r.totals, k)).join(' | ');
const tiles = (r: Run, ...codes: string[]) => codes.map((c) => r.tiles.find((t) => t.code === c)!.value);

/**
 * RPT-08 to RPT-13 and RPT-22 (PHASE11_CONTRACT §4.2b) on the week of KPI-FIX, whose records are listed in its fixture:
 * the rows are written here by hand from those records. Beats, reasons, hand-overs, approvals and positions are records
 * of this spec, in a week and with people of its own:
 *
 *   Trail: Bea (plan in force), Ben (draft), Bo (plan cancelled)
 *
 *   Bea   Mon  beat R1, stop 2, 10:00–11:00: done at 10:00 as second visit of the day, follow-up on 21 Dec
 *         Mon  beat R1, stop 1: missed, shop closed, decision waits for approval
 *         Mon  unplanned at 09:00, 412.5 m away, approval pending
 *         Tue  missed; the exception was written by a hand-over and is closed
 *         Wed  carried forward twice, to Ben on Friday, who has no plan in force; the last time by a hand-over
 *         Wed  unplanned at 12:00, approved, not done yet
 */
describeDb('Phase 11 B6b — reports on plans, visits and customers', () => {
  let h: Harness;
  let org: FigureOrg;
  let live = '';
  let draft = '';
  const ids: Record<string, string> = {};
  const s: Record<string, WebSession> = {};
  const userOf: Record<string, string> = {};

  beforeAll(async () => {
    h = await createHarness();
    org = await figureOrg(h, 'RPP');
    const { tenantId, f } = org;
    const o = h.owner;
    const alone = {
      Cut: ['Cut0', 'Cut1'],
      Part: ['Part1'],
      Ahead: ['Ahead1'],
      Settled: ['Settled1'],
      Moves: ['Mo1', 'Mo2'],
    };
    for (const n of ['Trail', 'Shut', ...Object.keys(alone)]) await org.node(n, 'Root');
    for (const [at, people] of Object.entries(alone)) for (const n of people) await org.person(n, at);
    for (const n of ['Bea', 'Ben', 'Bo']) await org.person(n, 'Trail');
    await org.person('Shut1', 'Shut');

    const wf = await o.workflowDefinition.findFirstOrThrow({ where: { tenantId, key: 'plan', isPublished: true } });
    const state = (category: string) =>
      (wf.definition as { states: { code: string; category: string }[] }).states.find((x) => x.category === category)!
        .code;
    [live, draft] = [state('IN_PROGRESS'), state('OPEN')];
    const period = await o.planningPeriod.upsert({
      where: { tenantId_kind_startDate: { tenantId, kind: 'WEEK', startDate: D(OWN.from) } },
      create: { tenantId, kind: 'WEEK', startDate: D(OWN.from), endDate: D(OWN.to) },
      update: {},
    });
    const plan = async (who: string, status: string) =>
      (
        await o.plan.create({
          data: {
            tenantId,
            periodId: period.id,
            kind: 'WEEK',
            ownerUserId: org.p[who]!,
            nodeId: org.n.Trail!,
            status,
            workflowVersion: wf.version,
          },
        })
      ).id;
    const beas = await plan('Bea', live);
    await plan('Ben', draft);
    await plan('Bo', state('CANCELLED'));

    ids.beat = (await o.beat.create({ data: { tenantId, code: 'R1', name: 'Ring road' } })).id;
    for (const [i, name] of ['One', 'Two', 'Three', 'Four'].entries()) {
      const createdAt = ist('2026-10-01', '09:00');
      const data = { id: randomUUID(), tenantId, code: `RPP-${i + 1}`, name, assignedUserId: org.p.Bea!, createdAt };
      ids[name] = (await o.customer.create({ data })).id;
      if (i < 2)
        await o.beatCustomer.create({
          data: { tenantId, beatId: ids.beat, customerId: ids[name], sequence: i + 1 },
        });
    }
    const item = async (cust: string, day: string, st: string, x: object = {}) =>
      (
        await o.planItem.create({
          data: {
            tenantId,
            planId: beas,
            userId: org.p.Bea!,
            customerId: ids[cust]!,
            date: D(day),
            state: st,
            // planned before anything happened to it
            createdAt: ist('2026-12-11', '09:00'),
            ...x,
          },
        })
      ).id;
    const visit = async (cust: string, day: string, x: object) =>
      (
        await o.visit.create({
          data: {
            id: randomUUID(),
            tenantId,
            customerId: ids[cust]!,
            userId: org.p.Bea!,
            plannedDate: D(day),
            ...f.visitDone,
            ...x,
          },
        })
      ).id;
    const done = await visit('One', MON, {
      checkInAt: ist(MON, '10:00'),
      checkOutAt: ist(MON, '10:30'),
      completedAt: ist(MON, '10:30'),
      durationMin: 30,
      outcome: 'ORDER',
      productive: true,
    });
    await o.visitEvent.create({
      data: { tenantId, visitId: done, kind: 'FOLLOW_UP_CREATED', at: ist(MON, '10:30'), data: { date: '2026-12-21' } },
    });
    const beat = { beatId: ids.beat };
    await item('One', MON, 'EXECUTED', { ...beat, sequence: 2, timeFrom: '10:00', timeTo: '11:00', visitId: done });
    const missed = (planItemId: string, day: string, x: object) =>
      o.exceptionEvent.create({
        data: { tenantId, kind: 'MISSED', userId: org.p.Bea!, date: D(day), source: 'SYNC', planItemId, ...x },
      });
    await missed(await item('Two', MON, 'MISSED', { ...beat, sequence: 1 }), MON, {
      reasonCode: 'SHOP_CLOSED',
      remark: 'Shutter down',
      pendingAction: { action: 'CARRY_FORWARD', userId: org.p.Bea },
    });
    await visit('Three', MON, {
      source: 'UNPLANNED',
      checkInAt: ist(MON, '09:00'),
      checkOutAt: ist(MON, '09:20'),
      completedAt: ist(MON, '09:20'),
      durationMin: 20,
      checkInDistanceM: 412.5,
      radiusResult: 'OUTSIDE',
      purposeCode: 'SALES',
      flags: ['UNPLANNED_PENDING_APPROVAL'],
      unplannedApprovalRequestId: randomUUID(),
    });
    await missed(await item('Three', TUE, 'MISSED'), TUE, { remark: 'HANDED_OVER', status: 'CLOSED' });
    const four = await item('Four', WED, 'CARRIED_FORWARD');
    const ex = await missed(four, WED, { reasonCode: 'SHOP_CLOSED', status: 'ACTIONED' });
    const record = (at: Date, x: object) =>
      o.carryForwardRecord.create({
        data: {
          tenantId,
          originItemId: four,
          fromItemId: four,
          customerId: ids.Four!,
          originalUserId: org.p.Bea!,
          originalDate: D(WED),
          newUserId: org.p.Ben!,
          newDate: D('2026-12-18'),
          exceptionId: ex.id,
          chainCount: 1,
          decision: 'CARRY_FORWARD',
          createdAt: at,
          ...x,
        },
      });
    const second = await record(ist(THU, '15:00'), { decision: 'REASSIGN', chainCount: 2, remark: 'HANDED_OVER' });
    await record(ist(THU, '09:00'), {
      actorUserId: f.T.managerId,
      reasonCode: 'SHOP_CLOSED',
      remark: 'again',
      closedAt: ist(THU, '15:00'),
      supersededById: second.id,
    });
    await visit('Four', WED, {
      source: 'UNPLANNED',
      status: 'PLANNED',
      checkInAt: ist(WED, '12:00'),
      radiusResult: 'INSIDE',
      checkInDistanceM: 12,
      unplannedApprovalRequestId: randomUUID(),
    });

    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      north: {
        name: 'Viewer north',
        mobile: '9000007821',
        places: [['ORG_REPORTING', f.nodes.north]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...STANDARD, ...VIEW, 'report.export.run'] }],
      },
      // sees the team Trail, may export the territory T2: Bea is in both, Ben only in the first, C only in the second
      crossed: {
        name: 'Viewer crossed',
        mobile: '9000007823',
        places: [
          ['ORG_REPORTING', org.n.Trail!],
          ['TERRITORY', f.nodes.t2],
        ],
        grants: [
          { scope: 'REPORTING_SUBTREE', keys: [...STANDARD, ...VIEW] },
          { scope: 'TERRITORY_SUBTREE', keys: ['report.export.run'] },
        ],
      },
      // may see customers, but no visits
      shops: {
        name: 'Viewer shops',
        mobile: '9000007824',
        places: [],
        grants: [{ scope: 'ORG', keys: [...STANDARD, 'customer.record.view'] }],
      },
      // customers of the whole organization, visits only of the north
      half: {
        name: 'Viewer half',
        mobile: '9000007825',
        places: [['ORG_REPORTING', f.nodes.north]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, 'customer.record.view'] },
          { scope: 'REPORTING_SUBTREE', keys: ['visit.record.view'] },
        ],
      },
      // opens the reports without a view key: no phone numbers
      data: {
        name: 'Viewer data',
        mobile: '9000007822',
        places: [],
        grants: [{ scope: 'ORG', keys: [...STANDARD, 'report.data.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) userOf[k] = await addFixViewer(h, f, v);
    await o.nodeUserAssignment.create({
      data: {
        tenantId,
        treeKey: 'TERRITORY',
        nodeId: f.nodes.t2,
        userId: org.p.Bea!,
        isPrimary: true,
        effectiveFrom: D('2026-11-01'),
      },
    });
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, f.T.code, v.mobile, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  type Body = { filters?: object; [k: string]: unknown };
  const post = (code: string, body: Body = {}, who = 'admin') =>
    h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(s[who]!.headers)
      .send({ pageSize: 100, ...body, filters: { period: WEEK, ...body.filters } });
  const run = async (...a: Parameters<typeof post>): Promise<Run> => {
    const r = await post(...a);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Run;
  };
  const refused = async (...a: Parameters<typeof post>): Promise<[number, string]> => {
    const r = await post(...a);
    const details = r.body.error.details as { path: string; code: string }[];
    return [r.status, details.map((x) => `${x.path} ${x.code}`).join()];
  };
  const own = (extra: object = {}) => ({ filters: { period: OWN, nodeId: org.n.Trail, ...extra } });

  // ───────────────────────────── RPT-08 ─────────────────────────────

  describe('RPT-08 Beat Plan Adherence', () => {
    const SUMS = ['planned', 'done', 'missed', 'pending', 'carried', 'rescheduled', 'reassigned', 'adherence'];

    it('one row per person and week with the figures of the week; its totals are the tiles', async () => {
      const r = await run('RPT-08');
      expect(table(r)).toEqual([
        `01-04 | 01-10 | Person A@North | ${live} | 9 | 6 | 2 | 1 | 1 | 1 | 0 | 66.67`,
        `01-04 | 01-10 | Person B@North | ${live} | 6 | 3 | 2 | 1 | 0 | 0 | 0 | 50.00`,
        `01-04 | 01-10 | Person C@South | ${live} | 8 | 5 | 1 | 1 | 1 | 0 | 0 | 62.50`,
      ]);
      expect(total(r, SUMS)).toBe('23 | 14 | 5 | 3 | 2 | 1 | 0 | 60.87');
      expect(tiles(r, 'planned_visits', 'missed_visits', 'carry_forward_count', 'visit_adherence_pct')).toEqual([
        '23.00',
        '5.00',
        '2.00',
        '60.87',
      ]);
      expect(r.chart!.points.map((p) => [p.key, ...p.values])).toEqual([['2027-01-04', '23', '14']]);
      expect([r.subject, r.tilesIgnore]).toEqual(['PERSON', undefined]);
    });

    it('a week with a move counts in each node the days spent there', async () => {
      const columns = ['person', ...SUMS];
      const north = await run('RPT-08', { columns, filters: { nodeId: org.f.nodes.north, userId: org.f.users.C } });
      const south = await run('RPT-08', { columns, filters: { nodeId: org.f.nodes.south } });
      expect(table(north)).toEqual(['Person C@North | 4 | 3 | 1 | 0 | 0 | 0 | 0 | 75.00']);
      expect(table(south)).toEqual(['Person C@South | 4 | 2 | 0 | 1 | 1 | 0 | 0 | 50.00']);
    });

    it('by day; the choice of the rows is no filter that the tiles miss', async () => {
      const columns = ['day', 'until', 'person', 'state', 'planned', 'done', 'missed', 'pending', 'adherence'];
      const r = await run('RPT-08', { columns, filters: { userId: org.f.users.B, by: ['DAY'] } });
      expect(table(r).slice(0, 4)).toEqual([
        `01-04 | 01-04 | Person B@North | ${live} | 1 | 1 | 0 | 0 | 100.00`,
        `01-05 | 01-05 | Person B@North | ${live} | 1 | 1 | 0 | 0 | 100.00`,
        `01-06 | 01-06 | Person B@North | ${live} | 2 | 0 | 2 | 0 | 0.00`,
        `01-07 | 01-07 | Person B@North | ${live} | 1 | 0 | 0 | 1 | 0.00`,
      ]);
      expect(total(r, ['planned', 'done', 'adherence'])).toBe('6 | 3 | 50.00');
      expect(r.tilesIgnore).toBeUndefined();
      expect(await refused('RPT-08', { filters: { by: ['DAY', 'WEEK'] } })).toEqual([400, 'filters.by OUT_OF_RANGE']);
    });

    it('a draft is a row without figures, a cancelled plan is none; the state is a filter', async () => {
      const r = await run('RPT-08', { columns: ['person', 'state', ...SUMS], ...own() });
      expect(table(r)).toEqual([
        `Bea@Trail | ${live} | 4 | 1 | 3 | 0 | 1 | 0 | 0 | 25.00`,
        `Ben@Trail | ${draft} | 0 | 0 | 0 | 0 | 0 | 0 | 0 | (NO_BASE)`,
      ]);
      const some = await run('RPT-08', { columns: ['person'], ...own({ state: [draft] }) });
      expect([table(some), some.tilesIgnore]).toEqual([['Ben@Trail'], ['state']]);
    });

    it('for one beat the items of that beat are counted', async () => {
      const r = await run('RPT-08', { columns: ['person', ...SUMS], ...own({ beatId: ids.beat }) });
      expect(table(r)).toEqual(['Bea@Trail | 2 | 1 | 1 | 0 | 0 | 0 | 0 | 50.00']);
      expect(total(r, SUMS)).toBe('2 | 1 | 1 | 0 | 0 | 0 | 0 | 50.00');
      // the tiles are those of the node
      expect([tiles(r, 'planned_visits'), r.tilesIgnore]).toEqual([['4.00'], ['beatId']]);
    });

    it('a closed week shows what was closed and says when that has changed', async () => {
      const day = '2026-11-24';
      const x = {
        workingDay: 1,
        plannedVisits: 4,
        plannedToDate: 4,
        completedVisits: 2,
        completedPlannedVisits: 2,
        missedVisits: 0,
        pendingVisits: 0,
        carryForwardCount: 0,
        rescheduledVisits: 0,
        reassignedVisits: 0,
      };
      await org.fact('Shut1', 'Shut', day, x, 'CLOSED');
      await org.fact('Shut1', 'Shut', day, { ...x, completedVisits: 3, completedPlannedVisits: 3 });
      const closed = { status: 'CLOSED', closedAt: new Date('2026-11-30T03:00:00Z') };
      const { tenantId } = org;
      await h.owner.planningPeriod.upsert({
        where: { tenantId_kind_startDate: { tenantId, kind: 'WEEK', startDate: D('2026-11-23') } },
        create: { tenantId, kind: 'WEEK', startDate: D('2026-11-23'), endDate: D('2026-11-29'), ...closed },
        update: closed,
      });
      const ask = (to: string, columns: string[], more: object = {}) =>
        run('RPT-08', { columns, filters: { nodeId: org.n.Shut, period: { from: '2026-11-23', to }, ...more } });
      const r = await ask('2026-11-29', ['day', 'planned', 'done', 'adherence']);
      expect(table(r)).toEqual(['11-23 | 4 | 2 | 50.00']);
      expect(total(r, ['done', 'adherence'])).toBe('2 | 50.00');
      expect([r.rows[0]!.changedSinceClosure, r.totals.changedSinceClosure]).toEqual([true, true]);
      // not said of a column that is not shown
      expect((await ask('2026-11-29', ['planned'])).rows[0]!.changedSinceClosure).toBeUndefined();
      const days = await ask('2026-11-29', ['day', 'done', 'adherence'], { by: ['DAY'] });
      expect(table(days)).toEqual(['11-24 | 2 | 50.00']);
      // the row of the week is closed, the total of a longer period is that of today, as its tiles are
      const long = await ask('2026-12-06', ['day', 'done']);
      expect([table(long), total(long, ['done'])]).toEqual([['11-23 | 2'], '3']);
      expect(long.rows[0]!.changedSinceClosure).toBe(true);
    });
  });

  describe('RPT-08 weeks: a file, a filter and days to come', () => {
    /** Monday to Sunday and Sunday to Saturday: a closed week in the middle of days that are not */
    const CUT = [
      {
        weekStart: 1,
        week: ['2026-11-16', '2026-11-22'],
        days: ['2026-11-13', '2026-11-18', '2026-11-21', '2026-11-24'],
      },
      {
        weekStart: 7,
        week: ['2026-11-15', '2026-11-21'],
        days: ['2026-11-13', '2026-11-18', '2026-11-21', '2026-11-24'],
      },
    ] as const;
    const x = { workingDay: 1, plannedVisits: 4, plannedToDate: 4, completedVisits: 2, completedPlannedVisits: 2 };
    const more = { completedVisits: 3, completedPlannedVisits: 3 };
    const NOT_THERE = {
      missedVisits: 0,
      pendingVisits: 0,
      carryForwardCount: 0,
      rescheduledVisits: 0,
      reassignedVisits: 0,
    };

    const planFor = async (who: string, at: string, from: string, to: string, status: string) => {
      const o = h.owner;
      const { tenantId } = org;
      const period = await o.planningPeriod.upsert({
        where: { tenantId_kind_startDate: { tenantId, kind: 'WEEK', startDate: D(from) } },
        create: { tenantId, kind: 'WEEK', startDate: D(from), endDate: D(to) },
        update: {},
      });
      const { workflowVersion } = await o.plan.findFirstOrThrow({ where: { tenantId, ownerUserId: org.p.Bea! } });
      await o.plan.create({
        data: {
          tenantId,
          periodId: period.id,
          kind: 'WEEK',
          ownerUserId: org.p[who]!,
          nodeId: org.n[at]!,
          status,
          workflowVersion,
        },
      });
      return period.id;
    };
    const close = (id: string, to: 'CLOSED' | 'OPEN') =>
      h.owner.planningPeriod.update({
        where: { id },
        data: { status: to, closedAt: to === 'CLOSED' ? new Date('2026-11-25T03:00:00Z') : null },
      });

    it('a file has the weeks of the organization, as the screen: none is cut, a closed one stays closed', async () => {
      const { tenantId } = org;
      const { status: open } = await h.owner.planningPeriod.findFirstOrThrow({
        where: { tenantId, startDate: D(OWN.from) },
      });
      const admin = await h.owner.user.findFirstOrThrow({ where: { email: org.f.T.adminEmail } });
      try {
        for (const [i, { weekStart, week, days }] of CUT.entries()) {
          await h.owner.orgSettings.upsert({
            where: { tenantId },
            create: { tenantId, weekStart },
            update: { weekStart },
          });
          const who = `Cut${i}`;
          for (const d of days) await org.fact(who, 'Cut', d, { ...x, ...NOT_THERE, ...more });
          await org.fact(who, 'Cut', '2026-11-18', { ...x, ...NOT_THERE }, 'CLOSED');
          await org.fact(who, 'Cut', '2026-11-21', { ...x, ...NOT_THERE }, 'CLOSED');
          const period = await planFor(who, 'Cut', week[0], week[1], live);
          await close(period, 'CLOSED');
          for (const columns of [
            ['day', 'until', 'planned', 'done'],
            ['day', 'until', 'planned', 'done', 'adherence'],
          ]) {
            // from a Friday to a Wednesday, five weeks later
            const body = {
              columns,
              filters: { userId: org.p[who]!, period: { from: '2026-11-13', to: '2026-12-16' } },
            };
            const screen = await run('RPT-08', body);
            const [from, to] = week.map((d) => d.slice(5));
            // the closed week with its two closed days: 4 done, not the 6 of today
            expect(table(screen, ['day', 'until', 'done'])).toContainEqual(`${from} | ${to} | 4`);
            const out = await reportFile(h, { tenantId, userId: admin.id }, 'RPT-08', body as object, 5);
            expect(out.rows).toEqual(screen.rows);
            expect([out.totals.count, out.totals.cells]).toEqual([screen.pagination.total, screen.totals.cells]);
            expect(shown(screen.totals, 'done')).toBe('12');
            expect(out.parts.slice(1).every((p) => (new Date(p.from).getUTCDay() || 7) === weekStart)).toBe(true);
          }
          await close(period, open as 'OPEN');
          await h.owner.plan.deleteMany({ where: { periodId: period } });
          await h.owner.planningPeriod.delete({ where: { id: period } });
        }
      } finally {
        await h.owner.orgSettings.update({ where: { tenantId }, data: { weekStart: 1 } });
      }
    });

    it('the total of the percentage is of the listed weeks, also with a filter by the state of the plan', async () => {
      const fact = (day: string, set: object, edition?: 'CLOSED') =>
        org.fact('Part1', 'Part', day, { ...x, ...NOT_THERE, ...set }, edition);
      // a closed week (half done then, three quarters today), a week in force with half, a draft with everything done
      const closed = await planFor('Part1', 'Part', '2026-11-02', '2026-11-08', live);
      await fact('2026-11-04', {}, 'CLOSED');
      await fact('2026-11-04', more);
      await planFor('Part1', 'Part', '2026-11-09', '2026-11-15', live);
      await fact('2026-11-10', {});
      await planFor('Part1', 'Part', '2026-11-30', '2026-12-06', draft);
      await fact('2026-12-01', { completedVisits: 4, completedPlannedVisits: 4 });
      const before = await h.owner.planningPeriod.findUniqueOrThrow({ where: { id: closed } });
      await close(closed, 'CLOSED');
      try {
        const ask = async (filters: object, period: object = { from: '2026-11-02', to: '2026-12-06' }) => {
          const columns = ['day', 'planned', 'done', 'adherence'];
          const r = await run('RPT-08', { columns, filters: { userId: org.p.Part1, period, ...filters } });
          return [...table(r), total(r, ['planned', 'done', 'adherence'])];
        };
        const all = ['11-02 | 4 | 2 | 50.00', '11-09 | 4 | 2 | 50.00', '11-30 | 4 | 4 | 100.00', '12 | 9 | 75.00'];
        expect(await ask({})).toEqual(all);
        expect(await ask({ state: [live, draft] })).toEqual(all);
        // of today: 3 of 4 and 2 of 4
        expect(await ask({ state: [live] })).toEqual([...all.slice(0, 2), '8 | 5 | 62.50']);
        expect(await ask({ state: [draft] })).toEqual([all[2], '4 | 4 | 100.00']);
        // every day of a planned week is a row (§4.2b), those without anything count nothing
        const days = await ask({ state: [live], by: ['DAY'] });
        expect(days).toHaveLength(15);
        expect(days.filter((d) => !d.endsWith('| 0 | 0 | (NO_BASE)'))).toEqual([
          '11-04 | 4 | 3 | 75.00',
          '11-10 | 4 | 2 | 50.00',
          '8 | 5 | 62.50',
        ]);
        const week = { from: '2026-11-02', to: '2026-11-08' };
        for (const filters of [{}, { state: [live] }])
          expect(await ask(filters, week)).toEqual([all[0], '4 | 2 | 50.00']);
      } finally {
        await close(closed, before.status as 'OPEN');
      }
    });

    it('a day to come counts only with what is planned on it, as in the tiles', async () => {
      const set = { ...x, ...NOT_THERE, completedVisits: 0, completedPlannedVisits: 0 };
      await org.fact('Ahead1', 'Ahead', FIX.today, {
        ...set,
        plannedVisits: 3,
        plannedToDate: 0,
        carryForwardCount: 1,
      });
      await org.fact('Ahead1', 'Ahead', '2027-01-13', {
        ...set,
        plannedVisits: 2,
        plannedToDate: 0,
        carryForwardCount: 1,
        rescheduledVisits: 1,
        reassignedVisits: 1,
      });
      const columns = ['planned', 'carried', 'rescheduled', 'reassigned'];
      const filters = { userId: org.p.Ahead1, period: { from: '2027-01-11', to: '2027-01-17' } };
      const r = await run('RPT-08', { columns, filters });
      expect([...table(r), total(r, columns)]).toEqual(['5 | 1 | 0 | 0', '5 | 1 | 0 | 0']);
      expect(tiles(r, 'planned_visits', 'carry_forward_count')).toEqual(['5.00', '1.00']);
      const days = await run('RPT-08', { columns: ['day', ...columns], filters: { ...filters, by: ['DAY'] } });
      expect(table(days)).toEqual(['01-11 | 3 | 1 | 0 | 0', '01-13 | 2 | 0 | 0 | 0']);
    });

    it('pending work that the closure itself carried on is no change after it (§2.7)', async () => {
      const day = '2026-11-25';
      await org.fact(
        'Settled1',
        'Settled',
        day,
        { ...x, ...NOT_THERE, pendingVisits: 2, carryForwardCount: 2 },
        'CLOSED',
      );
      await org.fact('Settled1', 'Settled', day, { ...x, ...NOT_THERE, carryForwardCount: 2 });
      // the week that the test above closed
      const ask = (columns: string[]) =>
        run('RPT-08', {
          columns,
          filters: { userId: org.p.Settled1, period: { from: '2026-11-23', to: '2026-11-29' } },
        });
      const r = await ask(['planned', 'pending', 'carried']);
      expect([...table(r), total(r, ['pending'])]).toEqual(['4 | 2 | 2', '2']);
      expect([r.rows[0]!.changedSinceClosure, r.totals.changedSinceClosure]).toEqual([undefined, undefined]);
    });
  });

  // ───────────────────────────── RPT-09 ─────────────────────────────

  describe('RPT-09 Planned vs Actual Visits', () => {
    it('every planned visit and beside them the unplanned ones; the counted ones are the figures', async () => {
      const columns = ['day', 'kind', 'customer', 'counted', 'item_state', 'moved_to', 'moved_person'];
      const r = await run('RPT-09', { columns, filters: { userId: org.f.users.A } });
      expect(table(r).sort()).toEqual([
        '01-04 | PLANNED | c1 | true | EXECUTED | - | -',
        '01-05 | PLANNED | c2 | true | EXECUTED | - | -',
        '01-05 | PLANNED | c3 | true | CARRIED_FORWARD | 01-12 | Person A',
        '01-06 | PLANNED | c4 | false | RESCHEDULED | 01-07 | Person A',
        '01-06 | PLANNED | c7 | false | CANCELLED | - | -',
        '01-06 | UNPLANNED | c6 | true | - | - | -',
        '01-07 | PLANNED | c3 | true | MISSED | - | -',
        '01-07 | PLANNED | c4 | true | EXECUTED | - | -',
        '01-07 | PLANNED | c5 | true | EXECUTED | - | -',
        '01-08 | UNPLANNED | c10 | true | - | - | -',
        '01-08 | UNPLANNED | c9 | false | - | - | -',
        '01-09 | PLANNED | c1 | true | EXECUTED | - | -',
        '01-09 | PLANNED | c2 | true | PENDING | - | -',
        '01-09 | PLANNED | c8 | true | EXECUTED | - | -',
      ]);
      const all = await run('RPT-09', { columns: ['kind'], filters: { counted: true } });
      const kinds = table(all);
      expect(['PLANNED', 'UNPLANNED'].map((k) => kinds.filter((x) => x === k).length)).toEqual([23, 3]);
      expect(tiles(all, 'planned_visits', 'unplanned_visits')).toEqual(['23.00', '3.00']);
    });

    it('beat, times and both orders of a day; filters of the plan leave out what nobody planned', async () => {
      const columns = ['day', 'beat', 'customer', 'planned_time', 'check_in', 'check_out', 'minutes'];
      const r = await run('RPT-09', { columns: [...columns, 'planned_no', 'actual_no', 'outcome'], ...own() });
      expect(table(r)).toEqual([
        '12-14 | Ring road | Two | - | - | - | - | 1.00 | - | -',
        '12-14 | Ring road | One | 10:00–11:00 | 10:00 | 10:30 | 30 | 2.00 | 2.00 | ORDER',
        '12-14 | - | Three | - | 09:00 | 09:20 | 20 | - | 1.00 | -',
        '12-15 | - | Three | - | - | - | - | - | - | -',
        expect.stringMatching(/^12-16 \| - \| Four \|/),
        expect.stringMatching(/^12-16 \| - \| Four \|/),
      ]);
      const names = async (extra: object) => table(await run('RPT-09', { columns: ['customer'], ...own(extra) }));
      expect(await names({ beatId: ids.beat })).toEqual(['Two', 'One']);
      expect(await names({ customerId: ids.One })).toEqual(['One']);
      expect(await names({ plan_state: [live] })).toEqual(['Two', 'One', 'Three', 'Four']);
      expect(await names({ item_state: ['MISSED'] })).toEqual(['Two', 'Three']);
    });

    it('start and end of the planned time come from the same item: the daily copy when it has a start', async () => {
      const o = h.owner;
      const { tenantId } = org;
      const one = await o.planItem.findFirstOrThrow({ where: { tenantId, customerId: ids.One!, date: D(MON) } });
      const period = await o.planningPeriod.create({
        data: { tenantId, kind: 'DAY', startDate: D(MON), endDate: D(MON) },
      });
      const week = await o.plan.findUniqueOrThrow({ where: { id: one.planId } });
      const day = await o.plan.create({
        data: {
          tenantId,
          periodId: period.id,
          kind: 'DAY',
          ownerUserId: week.ownerUserId,
          nodeId: week.nodeId,
          status: live,
          workflowVersion: week.workflowVersion,
        },
      });
      const { id: _id, planId: _plan, visitId: _visit, ...same } = one;
      const copy = await o.planItem.create({
        data: { ...same, planId: day.id, sourceItemId: one.id, timeFrom: '12:00', timeTo: null } as never,
      });
      const times = async () => {
        const r = await run('RPT-09', { columns: ['planned_time'], ...own({ customerId: ids.One }) });
        return table(r);
      };
      expect(await times()).toEqual(['12:00']);
      await o.planItem.update({ where: { id: copy.id }, data: { timeFrom: null, timeTo: '09:00' } });
      expect(await times()).toEqual(['10:00–11:00']);
      await o.planItem.delete({ where: { id: copy.id } });
      await o.plan.delete({ where: { id: day.id } });
    });

    it('work moved several times shows where it is now in every step, whether it is done or waits (P11-C92)', async () => {
      const o = h.owner;
      const { tenantId } = org;
      const [from, to] = ['2026-12-07', '2026-12-13'];
      const period = await o.planningPeriod.upsert({
        where: { tenantId_kind_startDate: { tenantId, kind: 'WEEK', startDate: D(from) } },
        create: { tenantId, kind: 'WEEK', startDate: D(from), endDate: D(to) },
        update: {},
      });
      const { workflowVersion } = await o.plan.findFirstOrThrow({ where: { tenantId, ownerUserId: org.p.Bea! } });
      const planOf: Record<string, string> = {};
      for (const n of ['Mo1', 'Mo2'])
        planOf[n] = (
          await o.plan.create({
            data: {
              tenantId,
              periodId: period.id,
              kind: 'WEEK',
              ownerUserId: org.p[n]!,
              nodeId: org.n.Moves!,
              status: live,
              workflowVersion,
            },
          })
        ).id;
      const item = async (who: string, cust: string, day: string, st: string, at: string, originItemId?: string) =>
        (
          await o.planItem.create({
            data: {
              tenantId,
              planId: planOf[who]!,
              userId: org.p[who]!,
              customerId: ids[cust]!,
              date: D(`2026-12-${day}`),
              state: st,
              createdAt: ist('2026-12-04', at),
              ...(originItemId ? { originItemId } : {}),
            },
          })
        ).id;
      // One: Monday, then Wednesday, then the other person on Friday, done there
      const a = await item('Mo1', 'One', '07', 'RESCHEDULED', '09:00');
      await item('Mo1', 'One', '09', 'REASSIGNED', '10:00', a);
      await item('Mo2', 'One', '11', 'EXECUTED', '11:00', a);
      // Two: Monday, then Wednesday, missed there and carried into a week that has no plan yet
      const b = await item('Mo1', 'Two', '07', 'RESCHEDULED', '09:00');
      const missed = await item('Mo1', 'Two', '09', 'CARRIED_FORWARD', '10:00', b);
      const waits = await o.carryForwardRecord.create({
        data: {
          tenantId,
          originItemId: b,
          fromItemId: missed,
          customerId: ids.Two!,
          originalUserId: org.p.Mo1!,
          originalDate: D('2026-12-09'),
          newUserId: org.p.Mo2!,
          newDate: D('2026-12-15'),
          chainCount: 1,
          decision: 'CARRY_FORWARD',
          createdAt: ist('2026-12-10', '09:00'),
        },
      });
      const moves = async (cust: string) => {
        const columns = ['day', 'person', 'moved_to', 'moved_person'];
        const filters = { period: { from, to }, nodeId: org.n.Moves, customerId: ids[cust] };
        return table(await run('RPT-09', { columns, filters }));
      };
      expect(await moves('One')).toEqual([
        '12-07 | Mo1@Moves | 12-11 | Mo2',
        '12-09 | Mo1@Moves | 12-11 | Mo2',
        '12-11 | Mo2@Moves | - | -',
      ]);
      expect(await moves('Two')).toEqual(['12-07 | Mo1@Moves | 12-15 | Mo2', '12-09 | Mo1@Moves | 12-15 | Mo2']);
      await o.carryForwardRecord.delete({ where: { id: waits.id } });
    });

    it('work that waits for a plan shows where it goes', async () => {
      const columns = ['customer', 'moved_to', 'moved_person'];
      const r = await run('RPT-09', { columns, ...own({ item_state: ['CARRIED_FORWARD'] }) });
      expect(table(r)).toEqual(['Four | 12-18 | Ben']);
    });
  });

  // ───────────────────────────── RPT-10 ─────────────────────────────

  describe('RPT-10 Customer Coverage', () => {
    const DATES = ['last_visit', 'days_since', 'next_due'];
    const columns = ['customer', 'interval', 'last_before', 'due', 'visits', 'covered', ...DATES];

    it('the customers behind the figure, by the last counted day of the period', async () => {
      const r = await run('RPT-10', { columns: [...columns, 'coverage'], filters: { userId: org.f.users.A } });
      expect(table(r, columns).sort()).toEqual(
        [
          'c1 | 7.00 | 12-28 | true | 2 | true | 01-09 | 1.00 | 01-16',
          'c2 | 7.00 | 12-31 | true | 1 | true | 01-05 | 5.00 | 01-12',
          'c3 | 7.00 | 01-03 | true | 0 | false | 01-03 | 7.00 | 01-10',
          'c4 | 7.00 | - | true | 1 | true | 01-07 | 3.00 | 01-14',
          'c5 | 14.00 | 12-24 | true | 1 | true | 01-07 | 3.00 | 01-21',
          'c6 | 14.00 | 12-28 | false | 1 | false | 01-06 | 4.00 | 01-20',
          'c7 | 14.00 | 12-21 | true | 0 | false | 12-21 | 20.00 | 01-04',
          'c8 | 30.00 | 12-09 | true | 1 | true | 01-09 | 1.00 | 02-08',
          'c9 | 30.00 | 12-20 | false | 0 | false | 12-20 | 21.00 | 01-19',
          'c10 | - | - | - | 1 | - | 01-08 | 2.00 | -',
        ].sort(),
      );
      expect(total(r, ['visits', 'coverage'])).toBe('8 | 71.43');
      expect([tiles(r, 'coverage_pct'), r.subject]).toEqual([['71.43'], 'CUSTOMER']);
    });

    it('stored week, stored month and a free range: due and covered as the figure has them', async () => {
      const free = { from: '2027-01-05', to: '2027-01-08' };
      for (const period of [WEEK, { from: '2026-12-01', to: '2026-12-31' }, free]) {
        const count = async (state: string) =>
          (await run('RPT-10', { columns: ['customer'], filters: { period, state: [state] } })).pagination.total;
        const [due, covered] = [await count('DUE'), await count('COVERED')];
        expect(due, JSON.stringify(period)).toBeGreaterThan(0);
        const pct = ((100 * covered) / due).toFixed(2);
        const r = await run('RPT-10', { columns: ['coverage'], filters: { period } });
        expect([total(r, ['coverage']), ...tiles(r, 'coverage_pct')], JSON.stringify(period)).toEqual([pct, pct]);
      }
    });

    it('states are joined by OR; territory and beat narrow, people who left can not be asked for', async () => {
      const list = async (filters: object) => table(await run('RPT-10', { columns: ['customer'], filters })).sort();
      const state = ['DUE_NOT_COVERED', 'NO_INTERVAL'];
      expect(await list({ userId: org.f.users.A, state })).toEqual(['c10', 'c3', 'c7']);
      expect(await list({ territoryNodeId: org.f.nodes.t2 })).toEqual(['c8', 'e1', 'e2', 'e3', 'e4', 'e5']);
      expect(await list({ beatId: ids.beat })).toEqual(['One', 'Two']);
      expect(await refused('RPT-10', { filters: { includeInactive: true } })).toEqual([
        400,
        'filters.includeInactive NOT_ALLOWED',
      ]);
    });

    it('who sees a customer is decided by the customer; the phone needs a key of its own', async () => {
      const r = await run('RPT-10', { columns: ['customer', 'phone'] }, 'north');
      const names = table(r, ['customer']);
      expect(names).toEqual(expect.arrayContaining(['b1', 'b4', 'c1', 'c8', 'c10']));
      // C's customers (e1 to e5) are left out here: the scope goes by the date of the database, not by the test's clock
      expect(names.filter((n) => /^(u1|One|Two)$/.test(n))).toEqual([]);
      expect(r.columns.map((c) => c.key)).toEqual(['customer', 'phone']);
      const open = await run('RPT-10', { columns: ['customer', 'phone'] }, 'data');
      expect([open.columns.map((c) => c.key), open.hiddenFields]).toEqual([['customer'], ['Phone']]);
      expect((await post('RPT-10', { filters: { customerId: ids.One } }, 'north')).status).toBe(404);
    });

    it('when and how often a customer was visited needs the key for visits, in its scope', async () => {
      const VISITS = ['last_before', 'visits', ...DATES];
      const all = ['customer', 'due', 'covered', ...VISITS];
      const said = ['Last visit before', 'Visits', 'Last visit', 'Days since', 'Next due'];
      const shops = await run('RPT-10', { columns: [...all, 'coverage'] }, 'shops');
      expect([shops.columns.map((c) => c.key), shops.hiddenFields]).toEqual([
        ['customer', 'due', 'covered', 'coverage'],
        said,
      ]);
      // neither a cell nor the totals line carries them
      expect(JSON.stringify([shops.rows, shops.totals])).not.toMatch(
        /"(last_before|visits|last_visit|days_since|next_due)"/,
      );
      for (const key of VISITS) {
        const x = await post('RPT-10', { sort: { key, dir: 'DESC' } }, 'shops');
        expect([x.status, x.body.error.details], key).toEqual([403, { reason: 'FIELD_NOT_ALLOWED', field: key }]);
      }
      // c9 is not due: that nobody came is only known from visits
      const none = table(
        await run(
          'RPT-10',
          { columns: ['customer'], filters: { userId: org.f.users.A, state: ['NOT_VISITED'] } },
          'shops',
        ),
      );
      expect(none.sort()).toEqual(['c3', 'c7']);
      const mine = { columns: ['customer'], filters: { userId: org.f.users.A, state: ['NOT_VISITED'] } };
      expect(table(await run('RPT-10', mine)).sort()).toEqual(['c3', 'c7', 'c9']);
      // the key for all reports takes the place of the one for visits, as in the reports on visits
      expect(table(await run('RPT-10', mine, 'data')).sort()).toEqual(['c3', 'c7', 'c9']);
      const open = await run('RPT-10', { columns: all, filters: { userId: org.f.users.A } }, 'data');
      const own = await run('RPT-10', { columns: all, filters: { userId: org.f.users.A } });
      // nothing is closed: the answer then has no list of hidden columns
      expect([open.hiddenFields, table(open)]).toEqual([undefined, table(own)]);

      // both keys, but the visits only of a part of the customers: the others keep their row without them
      const r = await run('RPT-10', { columns: all, pageSize: 100 }, 'half');
      const whole = await run('RPT-10', { columns: all, pageSize: 100 });
      expect(r.pagination.total).toBe(whole.pagination.total);
      const by = (x: Run) => new Map(x.rows.map((row) => [shown(row, 'customer'), row]));
      const [part, full] = [by(r), by(whole)];
      expect(shown(part.get('c1')!, 'visits')).toBe(shown(full.get('c1')!, 'visits'));
      for (const key of VISITS) expect(shown(part.get('One')!, key), key).toBe('(SCOPE)');
      expect(shown(part.get('One')!, 'due')).toBe(shown(full.get('One')!, 'due'));
    });

    it('a customer that nobody is assigned to any more: the cell says why it is empty, and the list that one is missing', async () => {
      const [c1, one] = [org.f.customers.c1!, ids.One!];
      const mine = { columns: ['customer'], filters: { userId: org.f.users.A } };
      const visits = async () => {
        const r = await run('RPT-10', { columns: ['customer', 'visits'], filters: { customerId: one } }, 'half');
        return [table(r), r.totals.reasons?.visits];
      };
      const before = await visits();
      expect((await run('RPT-10', mine, 'north')).hiddenPeopleWhy).toBeUndefined();
      const were = await h.owner.customer.findMany({ where: { id: { in: [c1, one] } } });
      // since this morning, after the week: its rows still go by the person of its last day
      const since = ist(FIX.today, '09:00');
      const history = were.flatMap((c) => {
        const x = { tenantId: org.tenantId, customerId: c.id, territoryNodeId: c.territoryNodeId };
        return [
          { ...x, id: randomUUID(), userId: c.assignedUserId, validFrom: ist('2026-10-01', '09:00'), validTo: since },
          { ...x, id: randomUUID(), userId: null, validFrom: since, validTo: null },
        ];
      });
      await h.owner.customer.updateMany({ where: { id: { in: [c1, one] } }, data: { assignedUserId: null } });
      await h.owner.customerAssignment.createMany({ data: history });
      try {
        expect([before, await visits()]).toEqual([
          [['One | (SCOPE)'], 'SCOPE'],
          [['One | (SCOPE)'], 'SCOPE'],
        ]);
        const r = await run('RPT-10', mine, 'north');
        expect([table(r).includes('c1'), r.hiddenPeopleWhy]).toEqual([false, ['NOT_VISIBLE']]);
      } finally {
        await h.owner.customerAssignment.deleteMany({ where: { id: { in: history.map((x) => x.id) } } });
        for (const { id, assignedUserId } of were)
          await h.owner.customer.update({ where: { id }, data: { assignedUserId } });
      }
    });

    it('pages of the same calculation fit together, also with a search', async () => {
      const page = async (n: number) => table(await run('RPT-10', { columns: ['customer'], pageSize: 25, page: n }));
      const [one, two] = [await page(1), await page(2)];
      expect(one).toHaveLength(25);
      expect(two.length).toBeGreaterThan(0);
      expect(new Set([...one, ...two]).size).toBe(one.length + two.length);
      expect(table(await run('RPT-10', { columns: ['customer'], q: 'RPP-2' }))).toEqual(['Two']);
    });
  });

  // ───────────────────────────── RPT-11, RPT-22 ─────────────────────────────

  describe('RPT-11 Missed Visits and RPT-22 Carry-Forward', () => {
    it('RPT-11 has exactly the missed visits of the figure, also one that was carried forward', async () => {
      const columns = ['day', 'person', 'customer', 'decision', 'new_date', 'new_person', 'times'];
      const r = await run('RPT-11', { columns });
      expect(table(r).sort()).toEqual([
        '01-05 | Person A@North | c3 | CARRY_FORWARD | 01-12 | Person A | 1.00',
        '01-06 | Person B@North | b2 | OPEN | - | - | 0.00',
        '01-06 | Person B@North | b3 | OPEN | - | - | 0.00',
        '01-06 | Person C@North | e4 | OPEN | - | - | 0.00',
        '01-07 | Person A@North | c3 | OPEN | - | - | 0.00',
      ]);
      expect(tiles(r, 'missed_visits')).toEqual(['5.00']);
      // the chart shows all of them, also those without a reason
      expect(r.chart!.points.map((p) => [p.key, p.label, p.values[0]])).toEqual([['-', 'No reason', '5']]);
    });

    it('RPT-11 reason and decision; what a hand-over wrote is shown as handed over and nothing more', async () => {
      const columns = ['customer', 'reason', 'remark', 'decision', 'new_date', 'new_person', 'times'];
      const r = await run('RPT-11', { columns, ...own() });
      expect(table(r)).toEqual([
        'Two | SHOP_CLOSED | Shutter down | WAITING_APPROVAL | - | - | 0.00',
        'Three | HANDED_OVER | - | CLOSED | - | - | 0.00',
        'Four | SHOP_CLOSED | - | REASSIGN | 12-18 | Ben | 2.00',
      ]);
      expect(r.chart!.points.map((p) => [p.key, p.values[0]])).toEqual([
        ['SHOP_CLOSED', '2'],
        ['HANDED_OVER', '1'],
      ]);
      const names = async (extra: object) => table(await run('RPT-11', { columns: ['customer'], ...own(extra) }));
      expect(await names({ decision: ['REASSIGN', 'CLOSED'] })).toEqual(['Three', 'Four']);
      expect(await names({ reason: ['HANDED_OVER'] })).toEqual(['Three']);
      expect(await names({ beatId: ids.beat })).toEqual(['Two']);
    });

    it('RPT-22 every decision on the day it was made, newest first', async () => {
      const columns = ['from_date', 'person', 'customer', 'decision', 'to_date', 'to_person', 'times', 'result'];
      const r = await run('RPT-22', { columns });
      expect(table(r).sort()).toEqual([
        '01-05 | Person A@North | c3 | CARRY_FORWARD | 01-12 | Person A | 1.00 | PLANNED',
        '01-07 | Person C@North | e2 | CARRY_FORWARD | 01-12 | Person C | 1.00 | PLANNED',
      ]);
      expect(r.tiles).toEqual([]);
      expect(r.chart!.points.map((p) => [p.key, p.values[0]])).toEqual([['-', '2']]);
      const mine = await run('RPT-22', {
        columns: ['decided_on', 'reason', 'decision', 'times', 'remark', 'decided_by', 'result'],
        ...own(),
      });
      expect(table(mine)).toEqual([
        '15:00 | HANDED_OVER | REASSIGN | 2.00 | - | System | WAITING',
        expect.stringMatching(/^09:00 \| SHOP_CLOSED \| CARRY_FORWARD \| 1\.00 \| again \| .+ \| PASSED_ON$/),
      ]);
      expect((await run('RPT-22', own({ min_times: 2 }))).pagination.total).toBe(1);
    });
  });

  // ───────────────────────────── RPT-12, RPT-13 ─────────────────────────────

  describe('RPT-12 Unplanned Visits and RPT-13 Visit Outcome Analysis', () => {
    it('RPT-12 all visits without a plan; the counted ones are the figure', async () => {
      const r = await run('RPT-12', { columns: ['day', 'person', 'customer', 'counted', 'approval'] });
      expect(table(r).sort()).toEqual([
        '01-06 | Person A@North | c6 | true | NOT_NEEDED',
        '01-07 | Person C@South | e4 | true | NOT_NEEDED',
        '01-08 | Person A@North | c10 | true | NOT_NEEDED',
        '01-08 | Person A@North | c9 | false | REJECTED',
      ]);
      expect(tiles(r, 'unplanned_visits')).toEqual(['3.00']);
      expect(r.columns.find((c) => c.key === 'counted')!.helpText).toBe('Counts in the KPI');
      const columns = ['customer', 'purpose', 'counted', 'approval', 'check_in', 'minutes', 'distance_m', 'radius'];
      expect(table(await run('RPT-12', { columns, ...own() }))).toEqual([
        'Three | SALES | true | PENDING | 09:00 | 20 | 412.50 | OUTSIDE',
        'Four | - | false | APPROVED | 12:00 | - | 12.00 | INSIDE',
      ]);
      const names = async (extra: object) => table(await run('RPT-12', { columns: ['customer'], ...own(extra) }));
      expect(await names({ radius: ['OUTSIDE'] })).toEqual(['Three']);
      expect(await names({ approval: ['APPROVED'] })).toEqual(['Four']);
    });

    it('RPT-13 visits by outcome; the totals are the tiles', async () => {
      const MONEY = ['sales', 'collection', 'average'];
      const columns = ['outcome', 'visits', 'share', 'productive', 'unproductive', 'follow_ups', ...MONEY];
      const r = await run('RPT-13', { columns });
      expect(table(r)).toEqual([
        'NO_ORDER | 10 | 58.82 | 2 | 8 | 0 | 0.00 | 0.00 | (NO_BASE)',
        'ORDER | 6 | 35.29 | 6 | 0 | 0 | 4200.75 | 1500.00 | (NO_BASE)',
        'COLLECTION | 1 | 5.88 | 1 | 0 | 0 | 0.00 | 2000.00 | (NO_BASE)',
      ]);
      expect(total(r, columns.slice(1))).toBe('17 | 100.00 | 9 | 8 | 0 | 4200.75 | 3500.00 | (NO_BASE)');
      expect(tiles(r, 'completed_visits', 'productive_visit_pct', 'sales_value', 'collection_value')).toEqual([
        '17.00',
        '52.94',
        '4200.75',
        '3500.00',
      ]);
      expect(r.subject).toBe('GROUP');
      const mine = await run('RPT-13', { columns: ['outcome', 'visits', 'follow_ups', 'average'], ...own() });
      expect(table(mine).sort()).toEqual(['- | 1 | 0 | 20', 'ORDER | 1 | 1 | 30']);
      expect(total(mine, ['visits', 'average'])).toBe('2 | 25');
      expect(table(await run('RPT-13', { columns: ['outcome'], ...own({ follow_up: true }) }))).toEqual(['ORDER']);
    });

    it('RPT-13 the visits behind an outcome, with the same filters; together they are all visits', async () => {
      const behind = (groupKey: string, more: Body = {}) => run('RPT-13', { groupKey, ...more });
      const r = await behind('ORDER', { columns: ['day', 'person', 'customer', 'sales', 'collection'] });
      expect(table(r)).toEqual([
        '01-04 | Person A@North | c1 | 1200.50 | 0.00',
        '01-04 | Person B@North | b1 | 1000.00 | 0.00',
        '01-05 | Person A@North | c2 | 750.00 | 0.00',
        '01-06 | Person C@North | e3 | 500.00 | 1500.00',
        '01-07 | Person A@North | c4 | 450.25 | 0.00',
        '01-09 | Person C@South | e3 | 300.00 | 0.00',
      ]);
      expect(total(r, ['sales', 'collection'])).toBe('4200.75 | 1500.00');
      expect([r.subject, r.tiles, r.chart]).toEqual(['PERSON', [], null]);
      const sizes: number[] = [];
      for (const k of ['ORDER', 'COLLECTION', 'NO_ORDER', '-']) sizes.push((await behind(k)).pagination.total);
      expect(sizes).toEqual([6, 1, 10, 0]);
      expect(table(await behind('ORDER', { columns: ['customer', 'follow_up_on'], ...own() }))).toEqual([
        'One | 12-21',
      ]);
      expect(await refused('RPT-08', { groupKey: 'x' })).toEqual([400, 'groupKey NOT_ALLOWED']);
    });
  });

  // ───────────────────────────── what all of them share ─────────────────────────────

  it('a manager gets the rows of the own part and is told that somebody is missing', async () => {
    // C was in North until Wednesday and is in South today: out of sight, but in the figures of North
    for (const code of ['RPT-08', 'RPT-09', 'RPT-11']) {
      const r = await run(code, { columns: ['person'] }, 'north');
      expect([[...new Set(table(r))].sort(), r.hiddenPeopleWhy], code).toEqual([
        ['Person A@North', 'Person B@North'],
        ['NOT_VISIBLE'],
      ]);
    }
    const r = await run('RPT-13', { columns: ['outcome', 'visits'] }, 'north');
    expect([total(r, ['visits']), r.hiddenPeopleWhy]).toEqual(['11', ['NOT_VISIBLE']]);
  });

  it('a file holds only what lies in the scope of the view and in that of the export', async () => {
    const who = (rows: Run['rows']) => [...new Set(rows.map((x) => shown(x, 'person')))].sort();
    const file = (k: string, code: string, body: object) =>
      reportFile(h, { tenantId: org.tenantId, userId: userOf[k]! }, code, body, 5);
    for (const period of [OWN, WEEK]) {
      const body = { columns: ['person'], filters: { period } };
      const screen = who((await run('RPT-08', body, 'crossed')).rows);
      const out = await file('crossed', 'RPT-08', body);
      expect(screen).toEqual(period === OWN ? ['Bea@Trail', 'Ben@Trail'] : []);
      // the export reaches Bea by the territory alone, and that opens no node of the reporting tree: no place beside the name
      expect([who(out.rows as Run['rows']), out.narrower]).toEqual([period === OWN ? ['Bea'] : [], true]);
    }
    // the customers need a key of their own to leave the system
    expect((await post('RPT-10', {}, 'north')).status).toBe(200);
    await expect(file('north', 'RPT-10', { filters: { period: WEEK } })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { missing: ['customer.record.export'] },
    });
  });

  it('without the customers no customer is named, and their filter is gone', async () => {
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
      const r = await run('RPT-09', { columns: ['kind', 'customer'], filters: { userId: org.f.users.B } });
      expect([r.columns.map((c) => c.key), r.hiddenFields?.length]).toEqual([['kind'], 1]);
      expect(await refused('RPT-09', { filters: { customerId: org.f.customers.b1 } })).toEqual([
        400,
        'filters.customerId NOT_ALLOWED',
      ]);
      expect((await post('RPT-10')).body.error.code).toBe('MODULE_NOT_ENABLED');
    } finally {
      spy.mockRestore();
    }
  });

  it('the definitions say what a row is, what can be chosen and what stands behind a row', async () => {
    const get = async (code: string) =>
      (await h.http().get(`/api/v1/reports/${code}`).set(s.admin!.headers).expect(200)).body.data as {
        subject: string;
        pickers: string[];
        includeInactive: boolean;
        filters: { key: string; single?: true; options?: { value: string }[] }[];
        detail: { columns: { key: string }[] } | null;
      };
    const eight = await get('RPT-08');
    expect([eight.subject, ...['BEAT', 'CUSTOMER'].map((k) => eight.pickers.includes(k))]).toEqual([
      'PERSON',
      true,
      false,
    ]);
    expect(eight.filters[0]).toMatchObject({ key: 'by', single: true });
    expect(eight.filters[1]!.options!.map((x) => x.value)).toContain(live);
    const ten = await get('RPT-10');
    expect([ten.subject, ten.includeInactive]).toEqual(['CUSTOMER', false]);
    const thirteen = await get('RPT-13');
    expect([thirteen.subject, thirteen.detail!.columns.some((c) => c.key === 'follow_up_on')]).toEqual(['GROUP', true]);
    const options = async (kind: string, who: string) => {
      const q = { for: 'REPORT', key: 'RPT-09', kind, pageSize: 50 };
      const r = await h.http().get('/api/v1/insights/filter-options').query(q).set(s[who]!.headers);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return JSON.stringify(r.body);
    };
    expect(await options('BEAT', 'admin')).toContain(ids.beat);
    expect(await options('BEAT', 'north')).not.toContain(ids.beat);
    expect(await options('CUSTOMER', 'north')).toContain(org.f.customers.c1);
    expect(await options('CUSTOMER', 'admin')).toContain(ids.One);
    expect(await options('CUSTOMER', 'north')).not.toContain(ids.One);
  });

  // the last one: it closes both weeks and leaves them closed
  it('every report with each of its filters over exactly one closed week: the same values as before it was closed', async () => {
    const { tenantId } = org;
    type Def = {
      code: string;
      pickers: string[];
      filters: { key: string; kind: string; single?: true; min?: number; options?: { value: string }[] }[];
    };
    const get = async <T>(path: string) =>
      (await h.http().get(`/api/v1/${path}`).set(s.admin!.headers).expect(200)).body.data as T;
    const codes = (await get<{ reports: { code: string }[] }>('reports')).reports.map((x) => x.code).sort();
    expect(codes).toEqual(expect.arrayContaining(['RPT-01', 'RPT-08', 'RPT-13', 'RPT-22']));
    const ID: Record<string, [string, string]> = {
      NODE: ['nodeId', org.n.Root!],
      TERRITORY_NODE: ['territoryNodeId', org.f.nodes.t2],
      EMPLOYEE: ['userId', org.p.Bea!],
      CUSTOMER: ['customerId', ids.One!],
      BEAT: ['beatId', ids.beat!],
    };
    const asked: [string, object][] = [];
    for (const code of codes) {
      const d = await get<Def>(`reports/${code}`);
      const own = d.filters.flatMap((f): object[] =>
        f.kind === 'BOOLEAN'
          ? [{ [f.key]: true }]
          : f.kind === 'NUMBER'
            ? [{ [f.key]: f.min ?? 1 }]
            : (f.options ?? []).map((x) => ({ [f.key]: [x.value] })),
      );
      const picked = d.pickers.flatMap((k) => (ID[k] ? [{ [ID[k][0]]: ID[k][1] }] : []));
      // a beat also together with each of the others: it decides alone where the values come from
      const beat = d.pickers.includes('BEAT') ? own.map((x) => ({ ...x, beatId: ids.beat })) : [];
      for (const period of [WEEK, OWN])
        for (const x of [{}, ...own, ...picked, ...beat]) asked.push([code, { ...x, period }]);
    }
    const answers = async () => {
      const out: Record<string, unknown> = {};
      for (const [code, filters] of asked) {
        const name = `${code} ${JSON.stringify(filters)}`;
        const x = await post(code, { filters });
        expect(x.status, `${name} ${JSON.stringify(x.body.error)}`).toBe(200);
        const { rows, totals, pagination } = x.body.data as Run;
        // a reason says why there is no value
        for (const line of [...rows, totals])
          for (const [key, why] of Object.entries(line.reasons ?? {}))
            expect([line.cells[key] ?? null, why], `${name} ${key}`).toEqual([null, why]);
        // `changedSinceClosure` stays in: nothing has changed
        out[name] = { rows, totals, total: pagination.total };
      }
      return out;
    };
    const open = await answers();
    for (const w of [WEEK, OWN]) {
      const closed = { status: 'CLOSED', closedAt: new Date(FIX.now) };
      await h.owner.planningPeriod.upsert({
        where: { tenantId_kind_startDate: { tenantId, kind: 'WEEK', startDate: D(w.from) } },
        create: { tenantId, kind: 'WEEK', startDate: D(w.from), endDate: D(w.to), ...closed },
        update: closed,
      });
      // the copy that a closure keeps, without its paths and without the gaps, which only a living row has
      const n = await h.owner.$executeRaw`
        INSERT INTO kpi_daily_facts SELECT c.* FROM kpi_daily_facts f
          CROSS JOIN LATERAL jsonb_populate_record(f, '{"edition": "CLOSED", "tracking_gaps": null}'::jsonb) c
         WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE' AND f.date BETWEEN ${w.from}::date AND ${w.to}::date`;
      expect(n).toBeGreaterThan(0);
      await h.owner.$executeRaw`
        INSERT INTO kpi_period_facts SELECT c.* FROM kpi_period_facts f
          CROSS JOIN LATERAL jsonb_populate_record(f, jsonb_build_object('edition', 'CLOSED', 'id', gen_random_uuid())) c
         WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE'
           AND f.period_id = (SELECT p.id FROM planning_periods p WHERE p.tenant_id = ${tenantId}::uuid AND p.kind = 'WEEK'
                                 AND p.start_date = ${w.from}::date)`;
    }
    const after = await answers();
    for (const [name, x] of Object.entries(open)) expect(after[name], name).toEqual(x);

    // and as a file, by week and by day
    const admin = await h.owner.user.findFirstOrThrow({ where: { email: org.f.T.adminEmail } });
    for (const by of ['WEEK', 'DAY']) {
      const body = { filters: { period: OWN, beatId: ids.beat, by: [by] } };
      const [screen, out] = [
        await run('RPT-08', body),
        await reportFile(h, { tenantId, userId: admin.id }, 'RPT-08', body as object, 5),
      ];
      expect(screen.rows.length, by).toBeGreaterThan(0);
      expect([out.rows, out.totals.cells], by).toEqual([screen.rows, screen.totals.cells]);
    }
  }, 300_000);
});
