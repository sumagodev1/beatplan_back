import { vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.schema.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { ReportDatasets } from '../../src/insights/reports/report-datasets.js';
import { ReportReader } from '../../src/insights/reports/report-reader.js';
import { type PreparedRun, ReportsService } from '../../src/insights/reports/reports.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { ist, RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { reportFile } from '../support/report-file.js';

type Coded = { code: string; label: string };
type Cell =
  string | boolean | null | Coded | Coded[] | { id: string; name: string; node: string | null; inactive?: true };
type Run = {
  title: string;
  columns: { key: string; label: string }[];
  rows: { key: string; cells: Record<string, Cell>; reasons?: Record<string, string> }[];
  totals: { cells: Record<string, string | null>; reasons?: Record<string, string> };
  tiles: { code: string; value: string | null; reason?: string }[];
  chart: { points: { key: string; label: string; values: (string | null)[] }[] } | null;
  pagination: { page: number; pageSize: number; total: number };
  hiddenPeople?: true;
  hiddenPeopleWhy?: string[];
  hiddenFields?: string[];
};
const WEEK = { from: RPT.from, to: RPT.to };
const BOTH = { from: RPT.before, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const STANDARD = ['portal.org.access', 'report.standard.view'];

/** A cell as one word: codes, names with their node, lists joined; `-` = nothing. */
const word = (c: Cell | undefined): string => {
  if (c === null || c === undefined) return '-';
  if (Array.isArray(c)) return c.map((x) => x.code).join('+') || '-';
  if (typeof c === 'object') return 'name' in c ? `${c.name}@${c.node ?? '-'}` : c.code;
  if (typeof c === 'boolean') return c ? 'yes' : 'no';
  // an instant as the organization's clock, a day of this month as its number
  if (/T/.test(c)) return new Date(Date.parse(c) + 330 * 60_000).toISOString().slice(8, 16).replace('T', '/');
  return /^2026-12-\d\d$/.test(c) ? c.slice(8) : c;
};
const table = (r: Run, keys = r.columns.map((c) => c.key)) =>
  r.rows.map((x) => keys.map((k) => word(x.cells[k])).join(' '));

/** Standard reports (PHASE11_CONTRACT §4, §8.2). Every number is typed from the table in `rpt-fix.ts`. */
describeDb('Phase 11 B6a — standard reports on RPT-FIX', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let admin: WebSession;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'RPX');
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // sees RX1 today: P1 and P2, not Moved who was there in December
      lead: {
        name: 'Viewer lead',
        mobile: '9000007801',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...STANDARD, 'att.record.view', 'visit.record.view', 'gps.timeline.view'] }],
      },
      auditor: {
        name: 'Viewer auditor',
        mobile: '9000007802',
        places: [],
        grants: [{ scope: 'ORG', keys: [...STANDARD, 'report.data.view'] }],
      },
      // the whole organization, but locations only of RX1
      narrow: {
        name: 'Viewer narrow',
        mobile: '9000007803',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, 'att.record.view', 'visit.record.view', 'report.export.run'] },
          { scope: sub, keys: ['gps.timeline.view'] },
        ],
      },
      // sees the whole organization on the screen, but may take only the own team out of the system
      exporter: {
        name: 'Viewer exporter',
        mobile: '9000007807',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, 'att.record.view'] },
          { scope: sub, keys: ['report.export.run'] },
        ],
      },
      bare: {
        name: 'Viewer bare',
        mobile: '9000007804',
        places: [],
        grants: [{ scope: 'ORG', keys: STANDARD }],
      },
      self: {
        name: 'Viewer self',
        mobile: '9000007805',
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: 'OWN', keys: [...STANDARD, 'att.record.view'] }],
      },
      settings: {
        name: 'Viewer settings',
        mobile: '9000007806',
        places: [],
        grants: [{ scope: 'ORG', keys: ['portal.org.access', 'dashboard.template.manage'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    admin = await org.start();
    s.admin = admin;
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const get = (who: string, path: string) => h.http().get(`/api/v1${path}`).set(s[who]!.headers);
  const post = (code: string, body: { filters?: object; [k: string]: unknown } = {}, who = 'admin') =>
    h
      .http()
      .post(`/api/v1/reports/${code}/run`)
      .set(s[who]!.headers)
      .send({ ...body, filters: { period: WEEK, nodeId: who === 'admin' ? org.n.RX : undefined, ...body.filters } });
  const run = async (code: string, body: Parameters<typeof post>[1] = {}, who = 'admin'): Promise<Run> => {
    const r = await post(code, body, who);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Run;
  };

  // ───────────────────────────── the seven reports ─────────────────────────────

  it('RPT-01 daily attendance: a row per register day, totals, figure and chart', async () => {
    const r = await run('RPT-01');
    const keys = [
      'day',
      'person',
      'shift',
      'status',
      'check_in',
      'check_out',
      'worked',
      'late',
      'early',
      'source',
      'flags',
    ];
    expect(table(r, keys)).toEqual([
      '14 P1@RX1 Day shift PRESENT 14/09:00 14/18:00 540 0 - SYNC OFFLINE',
      '14 P2@RX1 Day shift PRESENT 14/09:00 14/17:00 480 0 60 SYNC -',
      '14 P3@RX2 Day shift PRESENT 14/09:00 14/18:00 540 0 - SYNC -',
      '15 P1@RX1 Day shift LATE 15/09:40 15/18:00 500 40 - SYNC -',
      '15 P2@RX1 Day shift LEAVE - - - - - LEAVE -',
      '16 P1@RX1 Day shift HALF_DAY 16/09:00 16/13:00 240 0 300 SYNC -',
      '17 P1@RX1 Day shift ABSENT - - - - - SYNC -',
      '19 P1@RX1 Day shift PRESENT 19/09:00 - - 0 - SYNC -',
      '20 P1@RX1 Day shift WEEKLY_OFF - - - - - CALENDAR -',
    ]);
    expect(r.totals.cells).toEqual({ worked: '2300', late: '40', early: '360' });
    expect(r.pagination).toEqual({ page: 1, pageSize: 25, total: 9 });
    // 6 attended of 24 working days (P1, P2, P3 and Moved, six each)
    expect(r.tiles).toEqual([expect.objectContaining({ code: 'attendance_pct', value: '25.00' })]);
    expect(Object.fromEntries(r.chart!.points.map((x) => [x.key, x.values[0]]))).toEqual({
      PRESENT: '4',
      LATE: '1',
      HALF_DAY: '1',
      ABSENT: '1',
      LEAVE: '1',
      WEEKLY_OFF: '1',
    });
    const more = await run('RPT-01', {
      columns: ['person', 'statuses', 'correction'],
      filters: { status: ['EARLY_EXIT', 'ABSENT'] },
    });
    expect(table(more)).toEqual(['P2@RX1 EARLY_EXIT no', 'P1@RX1 - yes']);
    expect(table(await run('RPT-01', { columns: ['day'], filters: { flag: ['OFFLINE'] } }))).toEqual(['14']);
  });

  it('RPT-02 attendance summary: one row per person and month, days without a record, the KPI itself', async () => {
    const r = await run('RPT-02');
    expect(r.columns.map((c) => c.key).slice(0, 8)).toEqual([
      'person',
      'month',
      'working_days',
      'attended',
      'half_days',
      'absent',
      'leave',
      'no_record',
    ]);
    expect(table(r)).toEqual([
      'Moved@RX1 14 6.00 0.00 0.00 0.00 0.00 6.00 0.00 0.00 0.00 0.00 0.00 0 0.00',
      'P1@RX1 14 6.00 4.00 1.00 1.00 0.00 1.00 1.00 0.00 0.00 1.00 0.00 1280 66.67',
      'P2@RX1 14 6.00 1.00 0.00 0.00 1.00 4.00 0.00 0.00 0.00 0.00 1.00 480 16.67',
      'P3@RX2 14 6.00 1.00 0.00 0.00 0.00 5.00 0.00 0.00 0.00 0.00 0.00 540 16.67',
    ]);
    expect(r.totals.cells).toMatchObject({
      working_days: '24.00',
      attended: '6.00',
      no_record: '16.00',
      attendance_pct: '25.00',
    });
    // two months make two rows per person; every percentage is the one of /kpis/values for these days
    const two = await run('RPT-02', {
      filters: { period: { from: '2026-12-14', to: '2027-01-10' }, userId: org.f.users.A, nodeId: undefined },
    });
    expect(two.rows.map((x) => word(x.cells.month))).toEqual(['14', '2027-01-01']);
    for (const [i, period] of [
      { from: '2026-12-14', to: '2026-12-31' },
      { from: '2027-01-01', to: '2027-01-10' },
    ].entries()) {
      const k = await org.ask(admin, 'values', {
        codes: ['attendance_pct'],
        subject: { kind: 'USER', id: org.f.users.A },
        period,
      });
      expect(two.rows[i]!.cells.attendance_pct).toBe(k.body.data.items[0].value);
    }
  });

  it('RPT-03 exceptions: late, early, short, no check-out, and working days without any record', async () => {
    const r = await run('RPT-03');
    const all = table(r, ['day', 'person', 'exception', 'planned', 'actual', 'minutes', 'grace', 'correction']);
    expect(all.filter((x) => !x.includes('NO_CHECK_IN'))).toEqual([
      '14 P2@RX1 EARLY_EXIT 14/18:00 14/17:00 60 10 -',
      '15 P1@RX1 LATE 15/09:00 15/09:40 40 10 -',
      '16 P1@RX1 SHORT_HOURS - - 300 10 -',
      '19 P1@RX1 NO_CHECK_OUT 19/18:00 - - 10 -',
    ]);
    // the ABSENT day is a record with a planned time; the others have no record at all, and leave is none of them
    expect(all.filter((x) => x.includes('Moved'))).toEqual(
      ['14', '15', '16', '17', '18', '19'].map((d) => `${d} Moved@RX1 NO_CHECK_IN - - - - -`),
    );
    expect(all.filter((x) => x.includes('NO_CHECK_IN') && !x.includes('Moved'))).toEqual([
      '15 P3@RX2 NO_CHECK_IN - - - - -',
      ...['16 P2@RX1', '16 P3@RX2'].map((x) => `${x} NO_CHECK_IN - - - - -`),
      '17 P1@RX1 NO_CHECK_IN 17/09:00 - - 10 PENDING',
      ...['17 P2@RX1', '17 P3@RX2', '18 P1@RX1', '18 P2@RX1', '18 P3@RX2', '19 P2@RX1', '19 P3@RX2'].map(
        (x) => `${x} NO_CHECK_IN - - - - -`,
      ),
    ]);
    expect(r.totals.cells).toEqual({ minutes: '400' });
    expect(table(await run('RPT-03', { filters: { min_minutes: 60 } }), ['exception'])).toEqual([
      'EARLY_EXIT',
      'SHORT_HOURS',
    ]);
  });

  it('RPT-04 leave: requests that touch the period, who decided, the balance of today', async () => {
    const r = await run('RPT-04');
    expect(table(r, ['person', 'from', 'to', 'days', 'part', 'state', 'applied_on', 'decided_on', 'balance'])).toEqual([
      'P2@RX1 15 15 1.00 FULL APPROVED 14/10:00 14/12:00 11.00',
      'P3@RX2 19 21 1.50 HALF PENDING 18/10:00 - -',
    ]);
    expect(r.rows[0]!.cells.decided_by).toEqual(expect.any(String));
    expect(r.totals.cells).toEqual({ days: '2.50' });
    // the second one reaches into the week after
    const next = await run('RPT-04', { filters: { period: { from: '2026-12-21', to: '2026-12-21' } } });
    expect(table(next, ['person', 'days'])).toEqual(['P3@RX2 1.50']);
    expect((await run('RPT-04', { filters: { state: ['REJECTED'] } })).rows).toEqual([]);
  });

  it('RPT-05 activity: visits, joint visits, forms, distance; totals are the figures above', async () => {
    const columns = [
      'day',
      'person',
      'first_at',
      'last_at',
      'status',
      'done',
      'unplanned',
      'joint',
      'forms',
      'distance',
      'stops',
      'no_visits',
    ];
    const r = await run('RPT-05', { columns });
    expect(table(r).slice(0, 6)).toEqual([
      '14 Moved@RX1 - - - 0 0 0 0 0.00 0 no',
      '14 P1@RX1 14/09:00 14/18:00 PRESENT 1 1 0 1 12.50 2 no',
      '14 P2@RX1 14/09:00 14/17:00 PRESENT 0 0 0 0 7.25 1 yes',
      // joined the visit of P1, so not "present without visits"
      '14 P3@RX2 14/09:00 14/18:00 PRESENT 0 0 1 0 0.00 0 no',
      '15 Moved@RX1 - - - 0 0 0 0 0.00 0 no',
      '15 P1@RX1 15/09:40 15/18:00 LATE 0 0 0 0 0.00 0 yes',
    ]);
    expect(r.totals.cells).toEqual({
      done: '1',
      unplanned: '1',
      joint: '1',
      forms: '1',
      distance: '19.75',
      stops: '3',
    });
    const tile = Object.fromEntries(r.tiles.map((t) => [t.code, t.value]));
    expect(tile).toMatchObject({ completed_visits: '1.00', unplanned_visits: '1.00', planned_visits: '0.00' });
    expect(table(await run('RPT-05', { columns: ['day', 'person'], filters: { no_visits: true } }))).toEqual([
      '14 P2@RX1',
      '15 P1@RX1',
      '16 P1@RX1',
      '19 P1@RX1',
    ]);
  });

  it('RPT-06 movement: names of places, never a position', async () => {
    const r = await run('RPT-06');
    const keys = ['day', 'person', 'first_at', 'last_at', 'distance', 'moving', 'idle', 'stops', 'mock'];
    expect(table(r, keys)).toEqual([
      '14 P1@RX1 14/09:00 14/18:00 12.50 200 280 2 0',
      '14 P2@RX1 14/09:00 14/17:00 7.25 100 380 1 2',
    ]);
    // 55 m from the shop in the morning, 1.1 km away in the evening
    expect(r.rows[0]!.cells.first_place).toBe('Shop of P1');
    expect(r.rows[0]!.cells.last_place).not.toBe('Shop of P1');
    expect(r.rows[1]!.cells.first_place).not.toBe('Shop of P1');
    expect(r.totals.cells).toEqual({ distance: '19.75', moving: '300', idle: '660', stops: '3', mock: '2' });
    expect(r.tiles).toEqual([expect.objectContaining({ code: 'distance_travelled', value: '19.75' })]);
    expect(JSON.stringify(r)).not.toMatch(/19\.10|74\.5|"lat|"lng/);
    expect(table(await run('RPT-06', { columns: ['person'], filters: { mock: true } }))).toEqual(['P2@RX1']);
  });

  it('RPT-06: a customer the caller may not open gives no name', async () => {
    // the lead has gps.timeline.view but not customer.record.view
    const r = await run('RPT-06', { columns: ['person', 'first_place'] }, 'lead');
    expect(r.rows.map((x) => x.cells.first_place)).not.toContain('Shop of P1');
  });

  it('RPT-07 compliance: gaps as the timeline shows them, percentages as the figures have them', async () => {
    const r = await run('RPT-07');
    const keys = ['day', 'person', 'consent', 'expected', 'gaps', 'longest_gap', 'gap_reasons', 'gps_off', 'mock'];
    expect(table(r, keys)).toEqual([
      '14 P1@RX1 yes 540 1 60 GPS_OFF 45 0',
      '14 P2@RX1 no 480 0 0 - 0 2',
      '14 P3@RX2 no 540 1 540 NO_DATA 0 0',
      '15 P1@RX1 yes 500 1 500 NO_DATA 0 0',
      '16 P1@RX1 yes 240 1 240 NO_DATA 0 0',
      '19 P1@RX1 yes 900 1 900 NO_DATA 0 0',
    ]);
    const kpi = async (body: object) =>
      (await org.values(admin, { codes: ['tracking_compliance_pct'], ...body })).items[0]!.value;
    for (const x of r.rows) {
      const { id } = x.cells.person as { id: string };
      const day = x.cells.day as string;
      expect(x.cells.compliance).toBe(await kpi({ subject: { kind: 'USER', id }, period: { from: day, to: day } }));
    }
    expect(r.rows[1]!.cells.compliance).toBe('100.00');
    // tracked 510 + 480 of 3 200 minutes. The figure also has the 540 minutes of Old, who left (P11-C4), and says so
    expect(r.totals.cells.compliance).toBe('30.94');
    expect([r.hiddenPeople, r.hiddenPeopleWhy]).toEqual([true, ['LEFT']]);
    const node = await kpi({ subject: { kind: 'NODE', id: org.n.RX }, period: WEEK });
    expect([node, r.tiles[0]!.value]).toEqual(['26.47', '26.47']);
    const all = await run('RPT-07', { filters: { includeInactive: true } });
    expect(all.totals.cells.compliance).toBe('26.47');
    expect(all.hiddenPeople).toBeUndefined();
    // the timeline of phase 9 has the same gaps
    const t = await get('admin', `/admin/tracking/timeline?userId=${org.p.P1}&date=${RPT.mon}`);
    expect(t.status, JSON.stringify(t.body)).toBe(200);
    expect(t.body.data.gaps).toEqual([
      { from: ist(RPT.mon, '11:00').toISOString(), to: ist(RPT.mon, '12:00').toISOString(), reason: 'GPS_OFF' },
    ]);
    expect(table(await run('RPT-07', { columns: ['person'], filters: { reason: ['GPS_OFF'] } }))).toEqual(['P1@RX1']);
    const below = await run('RPT-07', { columns: ['day', 'person', 'compliance'], filters: { below: 50 } });
    expect(table(below, ['day', 'person'])).toEqual(['14 P3@RX2', '15 P1@RX1', '16 P1@RX1', '19 P1@RX1']);
    // the total is that of the rows that are shown
    expect(below.totals.cells.compliance).toBe('0.00');
  });

  // ───────────────────────────── who sees what ─────────────────────────────

  const codes = async (who: string) =>
    ((await get(who, '/reports')).body.data as { reports: { code: string }[] }).reports.map((r) => r.code);

  it('the list has only what the caller may open now', async () => {
    const days = ['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04', 'RPT-05'];
    const planning = ['RPT-08', 'RPT-09', 'RPT-10', 'RPT-11', 'RPT-12', 'RPT-13', 'RPT-22'];
    // B6c: figures (14, 16, 17), tasks (15), approvals (18), claims (24), targets (23); the audit trail (21)
    const work = ['RPT-14', 'RPT-15', 'RPT-16', 'RPT-17', 'RPT-18', 'RPT-23', 'RPT-24'];
    const sorted = (list: string[]) => [...list].sort();
    expect(await codes('admin')).toEqual(sorted([...days, 'RPT-06', 'RPT-07', ...planning, ...work, 'RPT-21']));
    // report.data.view opens every report without locations, never the audit trail
    expect(await codes('auditor')).toEqual(sorted([...days, ...planning, ...work]));
    expect(await codes('self')).toEqual(['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04']);
    expect(await codes('bare')).toEqual([]);
    expect((await get('settings', '/reports')).status).toBe(403);
  });

  it('without its keys a report answers 403 everywhere, an unknown or unavailable one 404', async () => {
    for (const code of ['RPT-01', 'RPT-06']) {
      expect((await get('bare', `/reports/${code}`)).status).toBe(403);
      expect((await post(code, {}, 'bare')).status).toBe(403);
    }
    expect((await post('RPT-07', {}, 'auditor')).body.error).toMatchObject({
      code: 'FORBIDDEN',
      details: { missing: ['gps.timeline.view'] },
    });
    for (const code of ['RPT-30', 'RPT-98', 'x']) {
      expect((await get('admin', `/reports/${code}`)).status).toBe(404);
      expect((await post(code)).status).toBe(404);
    }
  });

  it('report.data.view opens the rows, never a column with keys of its own', async () => {
    const def = (await get('auditor', '/reports/RPT-05')).body.data as {
      columns: { key: string }[];
      hiddenFields: string[];
    };
    const keys = def.columns.map((c) => c.key);
    expect(keys).toContain('done');
    for (const k of ['distance', 'stops', 'tasks', 'expenses']) expect(keys).not.toContain(k);
    expect(def.hiddenFields).toContain('Distance');
    const r = await run(
      'RPT-05',
      { columns: ['person', 'done', 'distance'], filters: { nodeId: org.n.RX } },
      'auditor',
    );
    expect(r.columns.map((c) => c.key)).toEqual(['person', 'done']);
    expect(r.hiddenFields).toEqual(['Distance']);
    expect(JSON.stringify(r)).not.toContain('12.50');
    const sorted = await post('RPT-05', { sort: { key: 'distance', dir: 'DESC' } }, 'auditor');
    expect([sorted.status, sorted.body.error.details.reason]).toEqual([403, 'FIELD_NOT_ALLOWED']);
    // the KPI column of the summary is part of the report
    const m = await run('RPT-02', { filters: { nodeId: org.n.RX } }, 'auditor');
    expect(m.totals.cells.attendance_pct).toBe('25.00');
    expect(m.tiles).toEqual([]);
  });

  it('people are those of today, with a notice about work of others in the own part of the structure', async () => {
    const mine = await run('RPT-01', { filters: { period: BOTH } }, 'lead');
    expect(new Set(mine.rows.map((x) => word(x.cells.person)))).toEqual(new Set(['P1@RX1', 'P2@RX1']));
    // Moved worked in RX1 in December and is in RX2 today
    // … and Old is not active any more, but still has the place in RX1
    expect([mine.hiddenPeople, mine.hiddenPeopleWhy]).toEqual([true, ['LEFT', 'NOT_VISIBLE']]);
    // once the place has ended too, the lead can't see Old: nothing says that Old left (P11-C64)
    const place = { where: { userId: org.p.Old!, effectiveTo: null }, data: { effectiveTo: new Date(RPT.sun) } };
    const ids = (await h.owner.nodeUserAssignment.findMany({ where: place.where, select: { id: true } })).map(
      (x) => x.id,
    );
    await h.owner.nodeUserAssignment.updateMany(place);
    try {
      const monday = { period: { from: RPT.mon, to: RPT.mon } };
      expect((await run('RPT-01', { filters: monday }, 'lead')).hiddenPeopleWhy).toEqual(['NOT_VISIBLE']);
      expect((await run('RPT-01', { filters: monday })).hiddenPeopleWhy).toEqual(['LEFT']);
    } finally {
      await h.owner.nodeUserAssignment.updateMany({ where: { id: { in: ids } }, data: { effectiveTo: null } });
    }
    expect(JSON.stringify(mine)).not.toContain('Moved');
    const tuesday = { period: { from: RPT.tue, to: RPT.tue } };
    expect((await run('RPT-01', { filters: tuesday }, 'lead')).hiddenPeople).toBeUndefined();
    expect((await run('RPT-01', { filters: { period: BOTH } }, 'self')).hiddenPeople).toBeUndefined();
    expect((await run('RPT-01', { filters: { period: BOTH } }, 'self')).rows).toEqual([]);
    const all = await run('RPT-01', { filters: { period: BOTH, nodeId: org.n.RX1 } });
    expect(all.rows.map((x) => word(x.cells.person))).toContain('Moved@RX1');
    // Old left: in the figures, not in the list; with everybody listed nothing is missing
    expect([all.hiddenPeople, all.hiddenPeopleWhy]).toEqual([true, ['LEFT']]);
    const everybody = { period: BOTH, nodeId: org.n.RX1, includeInactive: true };
    expect((await run('RPT-01', { filters: everybody })).hiddenPeople).toBeUndefined();
    expect((await run('RPT-01', { filters: tuesday })).hiddenPeople).toBeUndefined();
  });

  it('columns that are read for the page only are closed to the caller like every other one', async () => {
    const late = ['first_at', 'last_at', 'status'];
    const where = { code: 'RPT-05' };
    const { columns } = await h.owner.reportDefinition.findUniqueOrThrow({ where });
    const body = {
      columns: ['person', ...late],
      filters: { period: { from: RPT.before, to: RPT.before }, nodeId: org.n.RX1 },
    };
    const open = await run('RPT-05', body, 'narrow');
    expect(open.rows).toHaveLength(3);
    expect(open.rows[0]!.cells.first_at).not.toBeNull();
    await h.owner.reportDefinition.update({
      where,
      data: {
        columns: (columns as { key: string }[]).map((c) =>
          late.includes(c.key) ? { ...c, requires: ['gps.timeline.view'] } : c,
        ),
      },
    });
    try {
      const r = await run('RPT-05', body, 'narrow');
      expect(r.rows.map((x) => word(x.cells.person))).toEqual(['Moved@RX1', 'P1@RX1', 'P2@RX1']);
      expect(late.map((k) => r.rows[0]!.cells[k])).toEqual([null, null, null]);
      expect(r.rows[0]!.reasons).toEqual(Object.fromEntries(late.map((k) => [k, 'SCOPE'])));
      // who is open to the caller with that key has the same cells as before
      expect(r.rows.slice(1).map((x) => x.cells)).toEqual(open.rows.slice(1).map((x) => x.cells));
    } finally {
      await h.owner.reportDefinition.update({ where, data: { columns: columns as object[] } });
    }
  });

  it('a column with a smaller scope is empty with a reason, and its total holds only what is shown', async () => {
    const body = {
      columns: ['person', 'distance'],
      filters: { period: { from: RPT.before, to: RPT.before }, nodeId: org.n.RX1 },
    };
    const r = await run('RPT-05', body, 'narrow');
    expect(table(r)).toEqual(['Moved@RX1 -', 'P1@RX1 5.00', 'P2@RX1 0.00']);
    expect(r.rows.map((x) => x.reasons)).toEqual([{ distance: 'SCOPE' }, undefined, undefined]);
    expect(r.totals.cells.distance).toBe('5.00');
    expect(r.hiddenPeople).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/30\.00|35\.00/);
    // the chart of the distance is not the sum of everybody either
    expect((await run('RPT-05', body)).totals.cells.distance).toBe('35.00');
  });

  it('ids outside the scope answer 404, for the run as for the choices', async () => {
    expect((await post('RPT-01', { filters: { nodeId: org.n.RX2 } }, 'lead')).status).toBe(404);
    expect((await post('RPT-01', { filters: { userId: org.p.P3 } }, 'lead')).status).toBe(404);
    expect((await post('RPT-01', { filters: { userId: org.p.P1 } }, 'lead')).status).toBe(200);
    const options = (who: string, key: string) =>
      get(who, `/insights/filter-options?for=REPORT&key=${key}&kind=EMPLOYEE&pageSize=50`);
    const names = ((await options('lead', 'RPT-01')).body.data.items as { name: string }[]).map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(['P1', 'P2']));
    expect(names).not.toContain('P3');
    expect((await options('auditor', 'RPT-01')).status).toBe(200);
    expect((await options('auditor', 'RPT-06')).status).toBe(403);
    expect((await options('admin', 'RPT-98')).status).toBe(404);
  });

  it('people who left only with the whole organization in scope', async () => {
    expect(
      table(
        await run('RPT-01', {
          columns: ['person'],
          filters: { includeInactive: true, period: { from: RPT.mon, to: RPT.mon } },
        }),
      ),
    ).toEqual(['Old@RX1', 'P1@RX1', 'P2@RX1', 'P3@RX2']);
    const r = await post('RPT-01', { filters: { includeInactive: true } }, 'lead');
    expect([r.status, r.body.error.details[0]]).toEqual([
      400,
      expect.objectContaining({ path: 'filters.includeInactive' }),
    ]);
  });

  it('another organization sees none of it', async () => {
    const T = await seedTestTenant(h, 'RPXF');
    s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const r = await run('RPT-01', {}, 'foreign');
    expect(r.rows).toEqual([]);
    expect((await post('RPT-01', { filters: { nodeId: org.n.RX } }, 'foreign')).status).toBe(404);
  });

  // ───────────────────────────── the request ─────────────────────────────

  it('names every wrong part of a request', async () => {
    const r = await post('RPT-01', {
      columns: ['person', 'nope'],
      sort: { key: 'flags', dir: 'ASC' },
      filters: { status: ['NOPE'], unknown: true },
    });
    expect(r.status).toBe(400);
    expect((r.body.error.details as { path: string }[]).map((x) => x.path).sort()).toEqual([
      'columns.1',
      'filters.status',
      'filters.unknown',
      'sort.key',
    ]);
    const long = await post('RPT-06', { filters: { period: { from: '2026-09-01', to: '2026-12-31' } } });
    expect(long.body.error.details[0]).toMatchObject({ path: 'filters.period', params: { maxDays: 92 } });
    // a year of RPT-05 is a file: the page would run out of time
    const year = await post('RPT-05', { filters: { period: { from: '2026-01-01', to: '2026-12-31' } } });
    expect([year.status, year.body.error.details]).toEqual([
      400,
      [{ path: 'filters.period', code: 'OUT_OF_RANGE', params: { maxDays: 92, fileMaxDays: 366 } }],
    ]);
    // the same answer beyond the longest period of any figure; what else is wrong with a period has its field of the request
    const wrong = async (code: string, from: string, to: string) =>
      (await post(code, { filters: { period: { from, to } } })).body.error.details as unknown;
    for (const code of ['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04'])
      expect(await wrong(code, '2025-12-30', '2026-12-31'), code).toEqual([
        { path: 'filters.period', code: 'OUT_OF_RANGE', params: { maxDays: 366, fileMaxDays: 366 } },
      ]);
    expect(await wrong('RPT-01', '2026-12-02', '2026-12-01')).toEqual([
      { path: 'filters.period.to', code: 'WRONG_ORDER' },
    ]);
    const days = async (code: string) => {
      const { data } = (await get('admin', `/reports/${code}`)).body as { data: Record<string, number> };
      return [data.maxDays, data.fileMaxDays];
    };
    expect([await days('RPT-05'), await days('RPT-01'), await days('RPT-07')]).toEqual([
      [92, 366],
      [366, 366],
      [92, 92],
    ]);
  });

  it('searches names and codes as written', async () => {
    expect(table(await run('RPT-01', { columns: ['person'], q: 'p3' }))).toEqual(['P3@RX2']);
    expect((await run('RPT-01', { q: '%' })).rows).toEqual([]);
  });

  it('pages of any order hold every row once', async () => {
    const def = (await get('admin', '/reports/RPT-05')).body.data as { columns: { key: string; sortable: boolean }[] };
    const sortable = def.columns.filter((c) => c.sortable).map((c) => c.key);
    expect(sortable.length).toBeGreaterThan(5);
    for (const key of sortable)
      for (const dir of ['ASC', 'DESC'] as const) {
        const body = {
          sort: { key, dir },
          filters: { period: BOTH },
          columns: ['person', 'day', key].filter((x, i, a) => a.indexOf(x) === i),
        };
        const first = await run('RPT-05', body);
        const second = await run('RPT-05', { ...body, page: 2 });
        const keys = [...first.rows, ...second.rows].map((x) => x.key);
        expect(first.rows).toHaveLength(25);
        expect(new Set(keys).size, `${key} ${dir}`).toBe(first.pagination.total);
      }
  });

  // ───────────────────────────── audit ─────────────────────────────

  it('asking the sources only for the people concerned changes no answer', async () => {
    type Few = { few: () => Promise<string[] | null> };
    const seen: (string[] | null)[] = [];
    const few = (ReportReader.prototype as unknown as Few).few;
    let off = false;
    const spy = vi.spyOn(ReportReader.prototype as unknown as Few, 'few').mockImplementation(async function (
      this: Few,
      ...args
    ) {
      const list = off ? null : await few.apply(this, args);
      seen.push(list);
      return list;
    });
    const filters = [
      {},
      { includeInactive: true },
      { nodeId: org.n.RX1 },
      { nodeId: org.n.RX2 },
      { userId: org.p.P1 },
      { nodeId: org.n.RX2, includeInactive: true },
    ];
    let compared = 0;
    try {
      for (const code of ['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04', 'RPT-05', 'RPT-06', 'RPT-07'])
        for (const who of ['admin', 'lead', 'narrow'])
          for (const f of filters)
            for (const q of [undefined, 'P']) {
              const answers: unknown[] = [];
              for (off of [false, true]) {
                const r = await h
                  .http()
                  .post(`/api/v1/reports/${code}/run`)
                  .set(s[who]!.headers)
                  .send({ filters: { period: BOTH, ...f }, ...(q ? { q } : {}), pageSize: 100 });
                const { generatedAt: _g, asOf: _a, ...data } = (r.body.data ?? {}) as Record<string, unknown>;
                answers.push([r.status, data]);
              }
              expect(answers[0], `${code} ${who} ${JSON.stringify(f)} ${q}`).toEqual(answers[1]);
              if ((answers[0] as [number])[0] === 200) compared++;
            }
    } finally {
      spy.mockRestore();
    }
    expect(compared).toBeGreaterThan(150);
    expect(seen.some((x) => x && x.length > 0)).toBe(true);
    expect(seen.some((x) => x?.length === 0)).toBe(true);
  }, 240_000);

  it('is noted once per run, and locations once per page', async () => {
    const views = () => h.owner.auditLog.count({ where: { tenantId: org.tenantId, action: 'report.viewed' } });
    const seen = () =>
      h.owner.locationAccessAudit.findMany({ where: { tenantId: org.tenantId }, orderBy: { at: 'asc' } });
    const [v0, s0] = [await views(), (await seen()).length];
    await run('RPT-06');
    await run('RPT-06', { page: 2 });
    expect(await views()).toBe(v0 + 1);
    const rows = (await seen()).slice(s0);
    expect(rows[0]!.subjectUserIds.sort()).toEqual([org.p.P1, org.p.P2].sort());
    await run('RPT-01');
    expect(await seen()).toHaveLength(s0 + rows.length);
    // a total that comes from one person tells about that person
    const s1 = (await seen()).length;
    await run('RPT-06', { q: 'P2', page: 2 });
    expect((await seen()).slice(s1).flatMap((x) => [...x.subjectUserIds, x.subjectUserId])).toContain(org.p.P2);
  });

  it('stops after the longest time and says so', async () => {
    const config = h.app.get<AppConfig>(APP_CONFIG);
    const before = config.REPORT_TIMEOUT_MS;
    config.REPORT_TIMEOUT_MS = 1;
    try {
      const r = await post('RPT-05', {
        filters: { period: { from: '2026-12-01', to: '2027-01-10' }, nodeId: undefined },
      });
      expect([r.status, r.body.error.code]).toEqual([503, 'REPORT_TIMEOUT']);
    } finally {
      config.REPORT_TIMEOUT_MS = before;
    }
  });

  it('a limit that falls between two statements is the same to PostgreSQL as a cancelled one: 503, not 500', async () => {
    const waiting = () => h.owner.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_locks WHERE relation = 'attendance_days'::regclass AND NOT granted`;
    const r = await h.owner.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE attendance_days IN ACCESS EXCLUSIVE MODE`;
        const answer = Promise.resolve(post('RPT-01', {}));
        await expect.poll(async () => (await waiting()).length, { timeout: 10_000 }).toBeGreaterThan(0);
        // "canceling statement due to user request", code 57014
        for (const { pid } of await waiting()) await h.owner.$queryRaw`SELECT pg_cancel_backend(${pid}::int)`;
        return answer;
      },
      { timeout: 25_000 },
    );
    expect([r.status, r.body.error.code]).toEqual([503, 'REPORT_TIMEOUT']);
  });

  // ───────────────────────────── words and settings ─────────────────────────────

  it('speaks the language of the person and the words of the organization', async () => {
    const { tenantId } = org;
    await h.owner.tenantTerminology.create({
      data: { tenantId, key: 'employee', labels: { en: 'Field officer', mr: 'क्षेत्र अधिकारी' } },
    });
    const label = async () => (await run('RPT-01', { columns: ['person', 'status'] })).columns.map((c) => c.label);
    expect(await label()).toEqual(['Field officer', 'Status']);
    await h.owner.user.updateMany({ where: { tenantId, email: org.f.T.adminEmail }, data: { language: 'mr' } });
    try {
      expect(await label()).toEqual(['क्षेत्र अधिकारी', 'स्थिती']);
      expect((await run('RPT-01')).title).toBe('दैनंदिन उपस्थिती');
    } finally {
      await h.owner.user.updateMany({ where: { tenantId, email: org.f.T.adminEmail }, data: { language: null } });
      await h.owner.tenantTerminology.deleteMany({ where: { tenantId, key: 'employee' } });
    }
  });

  it('the organization hides a report and chooses its columns and period, with a version', async () => {
    const patch = (code: string, body: object, who = 'settings') =>
      org.send('patch', `/admin/reports/${code}`, body, s[who]!);
    expect((await patch('RPT-03', { version: 0, hidden: true }, 'lead')).status).toBe(403);
    const list = (await get('settings', '/admin/reports')).body.data as { code: string; version: number }[];
    expect(list.map((x) => x.code)).toHaveLength(22);
    const hid = await patch('RPT-03', { version: 0, hidden: true });
    expect([hid.status, hid.body.data.version, hid.body.data.hidden]).toEqual([200, 1, true]);
    for (const version of [0, 2]) {
      const r = await patch('RPT-03', { version, hidden: false });
      expect([r.status, r.body.error.code, r.body.error.details.currentVersion]).toEqual([409, 'CONFLICT', 1]);
    }
    // hidden is 404 for everybody and by every way, but stays in the settings
    expect(await codes('admin')).not.toContain('RPT-03');
    expect((await get('admin', '/reports/RPT-03')).status).toBe(404);
    expect((await post('RPT-03')).status).toBe(404);
    expect((await get('admin', '/insights/filter-options?for=REPORT&key=RPT-03&kind=EMPLOYEE')).status).toBe(404);
    expect(((await get('settings', '/admin/reports')).body.data as { code: string }[]).map((x) => x.code)).toContain(
      'RPT-03',
    );
    expect((await patch('RPT-03', { version: 1, hidden: false })).status).toBe(200);
    expect(await codes('admin')).toContain('RPT-03');

    expect((await patch('RPT-01', { version: 0, defaultColumns: ['nope'] })).status).toBe(400);
    const own = await patch('RPT-01', {
      version: 0,
      defaultColumns: ['person', 'worked'],
      defaultPeriod: 'THIS_MONTH',
    });
    expect(own.body.data).toMatchObject({
      defaultColumns: ['person', 'worked'],
      defaultPeriod: 'THIS_MONTH',
      changed: true,
    });
    expect((await run('RPT-01')).columns.map((c) => c.key)).toEqual(['person', 'worked']);
    const back = await patch('RPT-01', { version: 1, defaultColumns: null, defaultPeriod: null });
    expect(back.body.data).toMatchObject({ changed: false, defaultPeriod: 'THIS_WEEK' });
    expect(await h.owner.auditLog.count({ where: { tenantId: org.tenantId, action: 'report.settings_updated' } })).toBe(
      4,
    );
  });

  // ───────────────────────────── the frame for later modules ─────────────────────────────

  describe('RPT-03 and RPT-05 without statistics, as right after a large import', () => {
    const setting = async (tx: Tx) =>
      (await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('enable_nestloop') AS v`)[0]!.v;
    const inTx = <T>(fn: (tx: Tx) => Promise<T>) => h.app.get(PrismaService).withTenant(org.tenantId, fn);

    it('the setting holds for one statement: it is gone after an answer, an error and a timeout', async () => {
      const reader = h.app.get(ReportReader);
      for (const key of ['attendance.exceptions', 'activity.days'])
        expect(h.app.get(ReportDatasets).get(key)!.once).toBe(true);
      await inTx(async (tx) => {
        await tx.$executeRaw`SELECT set_config('statement_timeout', '300', true)`;
        const after = async () => [
          await setting(tx),
          (await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('statement_timeout') AS v`)[0]!.v,
        ];
        expect(await reader.hashed(tx, true, () => setting(tx))).toBe('off');
        expect(await after()).toEqual(['on', '300ms']);
        await expect(reader.hashed(tx, true, () => tx.$queryRaw`SELECT 1 / 0`)).rejects.toThrow(/division by zero/);
        expect(await after()).toEqual(['on', '300ms']);
        await expect(reader.hashed(tx, true, () => tx.$queryRaw`SELECT 1 FROM pg_sleep(3)`)).rejects.toThrow();
        expect(await after()).toEqual(['on', '300ms']);
        expect(await reader.hashed(tx, false, () => setting(tx))).toBe('on');
      });
      // and a transaction that ends in the error leaves nothing on its connection
      await expect(inTx((tx) => reader.hashed(tx, true, () => tx.$queryRaw`SELECT 1 / 0`))).rejects.toThrow();
      expect(await Promise.all(Array.from({ length: 12 }, () => inTx(setting)))).toEqual(Array(12).fill('on'));
    });

    it('two results made on the way are never joined row by row', async () => {
      type Plan = { 'Node Type': string; Plans?: Plan[]; 'Index Cond'?: string; [k: string]: unknown };
      const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
      /**
       * Nested loops whose inner side is no lookup in an index: they read all of it once per row of the outer side. The
       * elements of a list that the outer row itself holds (a function in FROM) and a list written in the statement
       * (VALUES) are no such result. Side plans come first in the list, so the inner side is found by its name.
       */
      const inner = (p: Plan) => p.Plans!.find((s) => s['Parent Relationship'] === 'Inner')!;
      const loops = (p: Plan) =>
        nodes(p).filter(
          (x) =>
            x['Node Type'] === 'Nested Loop' &&
            !['Function Scan', 'Values Scan'].includes(inner(x)['Node Type']) &&
            !nodes(inner(x)).some((y) => y['Index Cond']),
        );
      const tables = [
        'visits',
        'attendance_days',
        'location_daily_summaries',
        'visit_participants',
        'form_submissions',
      ];
      await h.owner.$executeRaw`DELETE FROM pg_statistic WHERE starelid IN (SELECT oid FROM pg_class
        WHERE relname = ANY(${tables}::text[]) OR relname LIKE 'kpi_daily_facts%')`;
      await h.owner.$executeRaw`UPDATE pg_class SET reltuples = -1, relpages = 0
        WHERE relkind = 'r' AND (relname = ANY(${tables}::text[]) OR relname LIKE 'kpi_daily_facts%')`;
      const seen: { now: string[]; before: string[] }[] = [];
      const reader = h.app.get(ReportReader);
      const read = reader.read.bind(reader);
      const spy = vi.spyOn(reader, 'read').mockImplementation((tx, ...rest) => {
        const plan = async (sql: Prisma.Sql) => {
          const [x] = await tx.$queryRaw<{ 'QUERY PLAN': { Plan: Plan }[] }[]>`EXPLAIN (FORMAT JSON) ${sql}`;
          return loops(x!['QUERY PLAN'][0]!.Plan).map((l) => {
            const said = (n: Plan) => [n['Node Type'], n['Relation Name'], n['CTE Name'], n['Alias'], n['Plan Rows']];
            return JSON.stringify([l['Join Type'], ...l.Plans!.map((s) => nodes(s).map(said))]);
          });
        };
        const watched = new Proxy(tx, {
          get(target, key) {
            const v: unknown = Reflect.get(target, key);
            if (key !== '$queryRaw') return typeof v === 'function' ? (v.bind(target) as unknown) : v;
            return async (text: TemplateStringsArray, ...values: unknown[]) => {
              const sql = Prisma.sql(text, ...values);
              const now = await plan(sql);
              await target.$executeRaw`SET LOCAL enable_nestloop = on`;
              seen.push({ now, before: await plan(sql) });
              await target.$executeRaw`SET LOCAL enable_nestloop = off`;
              return target.$queryRaw(text, ...values);
            };
          },
        });
        return read(watched, ...rest);
      });
      try {
        for (const code of ['RPT-03', 'RPT-05']) {
          expect((await run(code, { filters: { period: BOTH } })).rows.length).toBeGreaterThan(0);
          const { now, before } = seen.pop()!;
          expect(now, code).toEqual([]);
          // without the setting it would be planned that way
          expect(before.length, code).toBeGreaterThan(0);
        }
      } finally {
        spy.mockRestore();
        await h.owner.$executeRaw`ANALYZE`;
      }
    });
  });

  const file = async (who: string, code: string, input: object, limit: number) => {
    const userId =
      who === 'admin' ? (await h.owner.user.findFirstOrThrow({ where: { email: org.f.T.adminEmail } })).id : ids[who]!;
    const out = await reportFile(h, { tenantId: org.tenantId, userId }, code, input, limit);
    return { ...out, rows: out.rows as Run['rows'] };
  };

  it('a file gets the rows of the screen, in its order, batch by batch', async () => {
    const columns = ['day', 'person', 'status', 'first_at', 'distance', 'no_visits'];
    const byDay = { key: 'day', dir: 'ASC' };
    for (const [period, sort, shown] of [
      [BOTH, byDay, byDay],
      [BOTH, { key: 'day', dir: 'DESC' }, { key: 'day', dir: 'DESC' }],
      // read in parts, a file has the order of the report when another one than by day is asked for
      [BOTH, { key: 'distance', dir: 'DESC' }, byDay],
      [WEEK, { key: 'first_at', dir: 'DESC' }, { key: 'first_at', dir: 'DESC' }],
      [WEEK, { key: 'status', dir: 'ASC' }, { key: 'status', dir: 'ASC' }],
      [WEEK, { key: 'distance', dir: 'DESC' }, { key: 'distance', dir: 'DESC' }],
    ] as const) {
      const body = { columns, filters: { period, nodeId: org.n.RX } };
      const first = await run('RPT-05', { ...body, sort: shown });
      const screen = [...first.rows, ...(await run('RPT-05', { ...body, sort: shown, page: 2 })).rows];
      const out = await file('admin', 'RPT-05', { ...body, sort }, 7);
      const name = JSON.stringify([period, sort]);
      expect(out.batches, name).toBeGreaterThan(3);
      expect([out.parts.length > 1, out.reordered], name).toEqual([
        period === BOTH,
        sort.key !== 'day' && period === BOTH,
      ]);
      expect(out.rows, name).toEqual(screen);
    }
  });

  it('the totals of a file are those of the screen, whatever its order', async () => {
    for (const code of ['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04', 'RPT-05', 'RPT-06', 'RPT-07'])
      // the last one is added up in two parts
      for (const period of [WEEK, BOTH, { from: '2026-11-01', to: RPT.to }]) {
        const body = { filters: { period, nodeId: org.n.RX } };
        const screen = await run(code, body);
        const { totals, rows } = await file('admin', code, body, 50);
        const name = `${code} ${JSON.stringify(period)}`;
        expect({ cells: totals.cells, reasons: totals.reasons }, name).toEqual({
          cells: screen.totals.cells,
          reasons: screen.totals.reasons,
        });
        expect([totals.count, rows.length], name).toEqual([screen.pagination.total, screen.pagination.total]);
        const said = [totals.hidden, totals.hiddenWhy, totals.incomplete, totals.structureChanged];
        expect(said, name).toEqual([
          screen.hiddenPeople === true,
          screen.hiddenPeopleWhy ?? [],
          (screen as { incomplete?: string }).incomplete ?? null,
          false,
        ]);
        const people = rows.flatMap((r) => (r.cells.person as { id: string } | undefined)?.id ?? []);
        expect([...(totals.people ?? ['not said'])].sort(), name).toEqual([...new Set(people)].sort());
      }
  });

  it('a file of RPT-05 may hold a year, the page 92 days: the same rows and sums as its quarters on the page', async () => {
    const body = (from: string, to: string) => ({
      columns: ['day', 'person', 'done', 'distance'],
      sort: { key: 'day', dir: 'ASC' },
      filters: { period: { from, to }, nodeId: org.n.RX },
    });
    const year = await file('admin', 'RPT-05', body('2026-01-01', '2026-12-31'), 50);
    const quarters: Run[] = [];
    for (const [from, to] of [
      ['01-01', '03-31'],
      ['04-01', '06-30'],
      ['07-01', '09-30'],
      ['10-01', '12-31'],
    ])
      // how many days have a record depends on the day the test runs: every page of the quarter
      for (let page = 1, more = true; more; page++) {
        const x = await run('RPT-05', { ...body(`2026-${from}`, `2026-${to}`), pageSize: 100, page });
        if (page === 1) quarters.push(x);
        else quarters.at(-1)!.rows.push(...x.rows);
        more = page * 100 < x.pagination.total;
      }
    expect(year.rows.length).toBeGreaterThan(5);
    expect(year.rows).toEqual(quarters.flatMap((x) => x.rows));
    expect(year.totals.count).toBe(year.rows.length);
    const done = quarters.map((x) => Number(x.totals.cells.done ?? 0)).reduce((x, y) => x + y, 0);
    expect(year.totals.cells.done).toBe(String(done));
    await expect(file('admin', 'RPT-05', body('2025-12-30', '2026-12-31'), 50)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ path: 'filters.period', code: 'OUT_OF_RANGE', params: { maxDays: 92, fileMaxDays: 366 } }],
    });
  });

  it('RPT-05 shows the same of a row, whatever orders the rows: start, end, status and stops are read late', async () => {
    const LATE = ['first_at', 'last_at', 'status', 'stops'];
    const columns = ['day', 'person', ...LATE, 'distance'];
    for (const who of ['admin', 'narrow', 'auditor']) {
      const by = async (key: string) => {
        const all: Run['rows'] = [];
        for (let page = 1; ; page++) {
          const r = await run('RPT-05', { columns, sort: { key, dir: 'ASC' }, filters: { period: BOTH }, page }, who);
          all.push(...r.rows);
          if (all.length >= r.pagination.total) break;
        }
        return all.sort((a, b) => (a.key < b.key ? -1 : 1));
      };
      const rows = await by('day');
      expect(rows.length, who).toBeGreaterThan(0);
      for (const key of LATE) {
        const open = await post('RPT-05', { columns, sort: { key, dir: 'ASC' }, filters: { period: BOTH } }, who);
        if (open.status === 403) expect([who, key]).toEqual(['auditor', 'stops']);
        else expect(await by(key), `${who} by ${key}`).toEqual(rows);
      }
      // something is really there to compare
      const filled = (k: string) => rows.some((r) => r.cells[k] !== null && r.cells[k] !== undefined);
      expect(
        LATE.filter((k) => !filled(k)),
        who,
      ).toEqual(who === 'auditor' ? ['stops'] : []);
    }
  });

  it('totals, their reasons and the chart are the same in every order, and the sums are those of the rows', async () => {
    type Def = { columns: { key: string; sortable: boolean }[] };
    const SUMS: Record<string, string[]> = {
      'RPT-05': ['planned', 'done', 'unplanned', 'joint', 'tasks', 'forms', 'distance', 'stops', 'expenses'],
      'RPT-06': ['distance', 'moving', 'idle', 'stops', 'mock'],
    };
    const seen = new Set<string>();
    const check = async (who: string, code: string, period: { from: string; to: string }) => {
      const def = (await get(who, `/reports/${code}`).expect(200)).body.data as Def;
      const columns = def.columns.map((c) => c.key);
      const body = { columns, filters: { period } };
      const first = await run(code, { ...body, pageSize: 100 }, who);
      const name = `${who} ${code} ${JSON.stringify(period)}`;
      expect(first.rows.length, name).toBe(first.pagination.total);
      for (const key of SUMS[code] ?? []) {
        if (!(key in first.totals.cells)) continue;
        const why = new Set(first.rows.map((r) => r.reasons?.[key]));
        const sum = first.rows.reduce((n, r) => n.plus((r.cells[key] as string | null) ?? 0), new Prisma.Decimal(0));
        const reason =
          ['RETENTION', 'BUILDING'].find((x) => why.has(x)) ?? (sum.isZero() && why.has('SCOPE') && 'SCOPE');
        const total = [first.totals.cells[key], first.totals.reasons?.[key]];
        const wanted = [
          reason ? null : sum.toFixed(['distance', 'expenses'].includes(key) ? 2 : 0),
          reason || undefined,
        ];
        expect(total, `${name} ${key}`).toEqual(wanted);
        if (key === 'stops') seen.add(`${code} ${reason || (sum.isZero() ? 'nothing' : 'sum')}`);
      }
      const same = ({ totals, chart, pagination }: Run) => ({ totals, chart, total: pagination.total });
      for (const { key } of def.columns.filter((c) => c.sortable))
        for (const dir of ['ASC', 'DESC'])
          expect(
            same(await run(code, { ...body, sort: { key, dir }, pageSize: 100 }, who)),
            `${name} by ${key}`,
          ).toEqual(same(first));
    };
    const codes = ['RPT-01', 'RPT-02', 'RPT-03', 'RPT-04', 'RPT-05', 'RPT-06', 'RPT-07'];
    for (const who of ['admin', 'narrow', 'lead'])
      for (const code of codes) for (const period of [WEEK, BOTH]) await check(who, code, period);
    // a day with a distance whose record of the stops is gone: their total is not known, whatever orders the rows
    const at = { tenantId: org.tenantId, userId: org.p.P1!, date: new Date(`${RPT.before}T00:00:00Z`) };
    const { id } = await h.owner.locationDailySummary.findFirstOrThrow({ where: at });
    const move = (date: Date) => h.owner.locationDailySummary.update({ where: { id }, data: { date } });
    await move(new Date('2020-01-01T00:00:00Z'));
    try {
      for (const who of ['admin', 'narrow']) for (const code of ['RPT-05', 'RPT-06']) await check(who, code, BOTH);
    } finally {
      await move(at.date);
    }
    expect([...seen].sort()).toEqual(['RPT-05 RETENTION', 'RPT-05 sum', 'RPT-06 RETENTION', 'RPT-06 sum']);
  }, 300_000);

  it('the totals of a file hold the stops too, in every order', async () => {
    const columns = ['day', 'person', 'done', 'distance', 'stops'];
    for (const key of columns) {
      const body = { columns, sort: { key, dir: 'ASC' }, filters: { period: BOTH, nodeId: org.n.RX } };
      const [screen, out] = [await run('RPT-05', body), await file('admin', 'RPT-05', body, 5)];
      expect(out.totals.cells, key).toEqual(screen.totals.cells);
      expect(out.totals.cells.stops, key).toBe('3');
    }
  });

  it('the rights of the file are those of the screen', async () => {
    const body = {
      columns: ['person', 'distance'],
      filters: { period: { from: RPT.before, to: RPT.before }, nodeId: org.n.RX1 },
    };
    expect((await file('narrow', 'RPT-05', body, 2)).rows).toEqual((await run('RPT-05', body, 'narrow')).rows);
    await expect(file('auditor', 'RPT-06', {}, 2)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('a file holds no more than the scope of the export, whatever the screen shows', async () => {
    const body = { filters: { period: WEEK } };
    const screen = await run('RPT-01', body, 'exporter');
    const own = screen.rows.filter((x) => /^P[12]@/.test(word(x.cells.person)));
    const out = await file('exporter', 'RPT-01', body, 2);
    expect([screen.rows.length, own.length, out.narrower]).toEqual([9, 8, true]);
    const scope = async (who: string) => (await get(who, '/reports/RPT-01')).body.data.exportNarrower as unknown;
    expect([await scope('exporter'), await scope('narrow'), await scope('lead')]).toEqual([true, false, undefined]);
    expect(out.rows).toEqual(own);
    // 2300 on the screen without the 540 of P3
    expect([screen.totals.cells.worked, out.totals.cells.worked, out.totals.count]).toEqual(['2300', '1760', 8]);
    // a filter outside of it is unknown to the file
    const other = { filters: { period: WEEK, nodeId: org.n.RX2 } };
    expect((await run('RPT-01', other, 'exporter')).rows).toHaveLength(1);
    await expect(file('exporter', 'RPT-01', other, 2)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(file('lead', 'RPT-01', body, 2)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { missing: ['report.export.run'] },
    });
    expect(() => h.app.get(ReportsService).file({ purpose: 'VIEW' } as PreparedRun)).toThrow(/not prepared for a file/);
  });

  it('a report on own records of an organization needs a dataset and a definition, nothing else (§4.3)', async () => {
    const { tenantId } = org;
    h.app.get(ReportDatasets).register({
      key: 'test.samples',
      columns: ['shop', 'pieces', 'state'],
      filters: ['state'],
      source: (r) => Prisma.sql`
        SELECT e.id::text AS key, e.owner_user_id AS user_id, (e.data ->> 'on')::date AS day, e.title AS shop,
               (e.data ->> 'pieces')::numeric AS pieces, e.state_key AS state
          FROM entity_records e
         WHERE e.entity_key = 'x_sample' AND e.deleted_at IS NULL
           AND (e.data ->> 'on')::date BETWEEN ${r.days.from}::date AND ${r.days.to}::date
           ${r.own.state ? Prisma.sql`AND e.state_key = ANY(${r.own.state}::text[])` : Prisma.empty}`,
    });
    const label = (en: string) => ({ en, hi: en, mr: en });
    const values = [
      { code: 'OPEN', labels: label('Open') },
      { code: 'DONE', labels: label('Finished') },
    ];
    await h.owner.reportDefinition.create({
      data: {
        code: 'RPT-90',
        labels: label('Samples'),
        groupKey: 'test',
        groupLabels: label('Test'),
        module: 'visits',
        viewKeys: ['visit.record.view'],
        dataset: 'test.samples',
        columns: [
          { key: 'day', labels: label('Date'), type: 'DATE', sortable: true },
          { key: 'person', labels: label('Employee'), term: 'employee', type: 'PERSON', sortable: true },
          { key: 'shop', labels: label('Shop'), type: 'TEXT', sortable: true },
          { key: 'pieces', labels: label('Pieces'), type: 'NUMBER', sortable: true, total: 'SUM' },
          { key: 'state', labels: label('State'), type: 'LABEL', values, sortable: true },
        ],
        defaultColumns: ['person', 'shop', 'pieces', 'state'],
        defaultSort: { key: 'day', dir: 'ASC' },
        filters: [{ key: 'state', labels: label('State'), kind: 'SELECT', values }],
        pickers: ['NODE', 'EMPLOYEE'],
        chart: { kind: 'BAR', by: 'state', series: ['pieces'] },
        available: true,
      },
    });
    try {
      for (const [who, title, pieces, stateKey] of [
        ['P1', 'North', 3, 'OPEN'],
        ['P2', 'South', 4.5, 'DONE'],
        ['P3', 'West', 10, 'DONE'],
      ] as const)
        await h.owner.entityRecord.create({
          data: {
            tenantId,
            entityKey: 'x_sample',
            entityVersion: 1,
            title,
            ownerUserId: org.p[who]!,
            stateKey,
            data: { on: RPT.tue, pieces },
          },
        });
      const all = await run('RPT-90');
      expect(table(all)).toEqual(['P1@RX1 North 3.00 OPEN', 'P2@RX1 South 4.50 DONE', 'P3@RX2 West 10.00 DONE']);
      expect(all.totals.cells).toEqual({ pieces: '17.50' });
      expect(all.chart!.points).toEqual([
        { key: 'OPEN', label: 'Open', values: ['3.00'] },
        { key: 'DONE', label: 'Finished', values: ['14.50'] },
      ]);
      expect((await run('RPT-90', {}, 'lead')).totals.cells).toEqual({ pieces: '7.50' });
      expect((await run('RPT-90', { filters: { state: ['OPEN'] } })).pagination.total).toBe(1);
      expect((await file('narrow', 'RPT-90', { filters: { period: WEEK } }, 1)).rows).toHaveLength(3);
      // report.data.view does not open a report that was not released for it
      expect((await post('RPT-90', {}, 'auditor')).status).toBe(403);
      // … and a location report can never be released for it
      const release = (viewKeys: string[]) =>
        h.owner.reportDefinition.update({ where: { code: 'RPT-90' }, data: { viewKeys, openWithDataView: true } });
      for (const key of ['gps.timeline.view', 'gps.live.view', 'audit.log.view'])
        await expect(release(['visit.record.view', key]), key).rejects.toThrow(/data_view_check/);
      await release(['visit.record.view']);
      expect((await post('RPT-90', {}, 'auditor')).status).toBe(200);
    } finally {
      await h.owner.reportDefinition.delete({ where: { code: 'RPT-90' } });
    }
  });
});
