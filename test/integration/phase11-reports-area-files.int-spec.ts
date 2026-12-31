import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX } from '../fixtures/kpi-fix.js';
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

type Named = { id: string; name: string };
type Line = { cells: Record<string, unknown>; reasons?: Record<string, string> };
type Run = {
  rows: ({ key: string } & Line)[];
  totals: Line;
  pagination: { total: number };
  hiddenPeople?: true;
};
type Body = { filters?: object; [k: string]: unknown };
const sub = 'REPORTING_SUBTREE' as const;
const WEEK = { from: FIX.from, to: FIX.to };
const [MON, TUE, , THU, FRI] = FIX.days as [string, string, string, string, string];
const VIEW = ['portal.org.access', 'report.standard.view', 'visit.record.view', 'plan.record.view'];
const FILES = [...VIEW, 'target.record.view', 'gps.timeline.view', 'report.export.run'];
const FIGURES = ['planned_visits', 'completed_visits', 'visit_adherence_pct'];

/**
 * RPT-14, 16 and 23 with values worked out by hand, on days on which the structure changed, and their files as the
 * export center makes them (PHASE11_CONTRACT §4.2c, §6). Own nodes and people in the week of KPI-FIX (Mon 4 January):
 *
 *   East ─ E1           Ann, Eve (left the company)   Cid is placed at East itself
 *        └ M  until Wednesday; from Thursday below West   Ben
 *   West                Dot from Thursday (at E1 until Wednesday)
 *
 *   planned/completed   Mon         Tue        Thu        Fri
 *   Ann (E1)            4/3         2/2
 *   Ben (M)             5/4                    3/1
 *   Cid (East)                                            1/1
 *   Dot                             2/1 (E1)              6/6 (West)
 *   Eve (E1)            3/0
 *
 * Below East in the week: Ann 6/5, Ben Monday 5/4, Cid 1/1, Dot Tuesday 2/1, Eve 3/0 = 17/11. Below West: 9/7.
 */
describeDb('Phase 11 B6c — reports of people and areas: hand-made values, moves and files', () => {
  let h: Harness;
  let org: FigureOrg;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  let [region, area, visits] = ['', '', ''];

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-area-files-')),
    });
    org = await figureOrg(h, 'RPA');
    const { tenantId, f } = org;
    for (const [n, parent] of [
      ['East', 'Root'],
      ['West', 'Root'],
      ['E1', 'East'],
      ['M', 'West'],
    ] as const)
      await org.node(n, parent);
    // M lay below East until Wednesday
    const key = { tenantId, treeKey: 'ORG_REPORTING', descendantId: org.n.M! };
    const above = (ancestorId: string, depth: number, from: string, to: string | null) => ({
      ...key,
      ancestorId,
      depth,
      validFrom: D(from),
      validTo: to ? D(to) : null,
    });
    await h.owner.hierarchyClosureHistory.deleteMany({ where: key });
    await h.owner.hierarchyClosureHistory.createMany({
      data: [
        above(org.n.M!, 0, '2026-11-01', null),
        above(org.n.East!, 1, '2026-11-01', THU),
        above(org.n.West!, 1, THU, null),
        above(f.nodes.root, 2, '2026-11-01', null),
      ],
    });
    await org.person('Ann', 'E1');
    await org.person('Ben', 'M');
    await org.person('Cid', 'East');
    await org.person('Dot', 'E1', { to: FIX.days[2] });
    await org.person('Eve', 'E1', { left: true });
    await h.owner.nodeUserAssignment.create({
      data: {
        tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: org.n.West!,
        userId: org.p.Dot!,
        isPrimary: true,
        effectiveFrom: D(THU),
      },
    });
    const levels = await h.owner.hierarchyLevel.findMany({
      where: { tenantId, treeKey: 'ORG_REPORTING', removedAt: null },
      orderBy: { levelOrder: 'asc' },
    });
    [region, area] = [levels[1]!.key, levels[2]!.key];

    // targets of the week: East 20 visits (Ann 6, Cid 2), West 10 (Dot 4)
    const type = (await h.owner.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } })).find(
      (x) => (x.metadata as { kpiKey?: string }).kpiKey === 'completed_visits',
    )!;
    visits = type.code;
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'target', isPublished: true },
    });
    const target = async (node: string, value: number, shares: [string, number][]) => {
      const t = await h.owner.target.create({
        data: {
          tenantId,
          periodId: f.periods.week,
          nodeId: org.n[node]!,
          typeCode: visits,
          value,
          status: 'PUBLISHED',
          workflowVersion: w.version,
        },
      });
      for (const [who, share] of shares)
        await h.owner.targetAllocation.create({
          data: { tenantId, targetId: t.id, userId: org.p[who]!, value: share },
        });
    };
    await target('East', 20, [
      ['Ann', 6],
      ['Cid', 2],
    ]);
    await target('West', 10, [['Dot', 4]]);

    // a team that Ann was in until Monday and Cid is in
    const team = await h.owner.team.create({ data: { tenantId, code: 'RPA-T', name: 'Team' } });
    ids.team = team.id;
    for (const [who, to] of [
      ['Ann', MON],
      ['Cid', null],
    ] as const)
      await h.owner.teamMembership.create({
        data: {
          tenantId,
          teamId: team.id,
          userId: org.p[who]!,
          effectiveFrom: D('2026-11-01'),
          effectiveTo: to ? D(to) : null,
        },
      });

    const line = (name: string, mobile: string, node: string, scope: 'ORG' | typeof sub) => ({
      name,
      mobile,
      places: [['ORG_REPORTING', node]] as [string, string][],
      grants: [{ scope, keys: FILES }],
    });
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      all: line('Area all', '9000007901', f.nodes.root, 'ORG'),
      east: line('Area east', '9000007902', org.n.East!, sub),
      west: line('Area west', '9000007903', org.n.West!, sub),
      // the screen of the whole organization, files only of East
      filer: {
        name: 'Area filer',
        mobile: '9000007905',
        places: [['ORG_REPORTING', org.n.East!]],
        grants: [
          { scope: 'ORG', keys: FILES.filter((k) => k !== 'report.export.run') },
          { scope: sub, keys: ['report.export.run'] },
        ],
      },
      // the screen of the whole organization, files only of Root and the nodes one step below
      flat: {
        name: 'Area flat',
        mobile: '9000007906',
        places: [['ORG_REPORTING', f.nodes.root]],
        grants: [
          { scope: 'ORG', keys: FILES.filter((k) => k !== 'report.export.run') },
          { scope: sub, depth: 1, keys: ['report.export.run'] },
        ],
      },
      // opens RPT-23 only by the key for the data of all reports: no target.record.view
      data: {
        name: 'Area data',
        mobile: '9000007904',
        places: [['ORG_REPORTING', f.nodes.root]],
        grants: [
          {
            scope: 'ORG',
            keys: ['portal.org.access', 'report.standard.view', 'report.data.view', 'visit.record.view'],
          },
        ],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, f, v);
    s.admin = await org.start();
    const fact = (who: string, at: string, day: string, planned: number, completed: number, km = 0) =>
      org.fact(who, at, day, {
        plannedVisits: planned,
        plannedToDate: planned,
        completedVisits: completed,
        completedPlannedVisits: completed,
        distanceKm: km,
      });
    await fact('Ann', 'E1', MON, 4, 3, 10);
    await fact('Ann', 'E1', TUE, 2, 2);
    await fact('Ben', 'M', MON, 5, 4);
    await fact('Ben', 'M', THU, 3, 1);
    await fact('Cid', 'East', FRI, 1, 1, 5);
    await fact('Dot', 'E1', TUE, 2, 1);
    await fact('Dot', 'West', FRI, 6, 6);
    await fact('Eve', 'E1', MON, 3, 0);
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, f.T.code, v.mobile, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const post = (code: string, body: Body = {}, who = 'all') =>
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
  /** `name planned completed adherence` */
  const line = (x: Line) => {
    const who = (x.cells.person ?? x.cells.node ?? null) as Named | null;
    const cells = x.cells as Record<string, string | null>;
    return [
      who?.name ?? 'total',
      ...FIGURES.map((c) => (cells[c] ?? '-').replace(c === FIGURES[2] ? '' : /\.00$/, '')),
    ].join(' ');
  };
  /** Without the people who only look at the reports: they are placed in the same nodes and did nothing */
  const lines = (r: { rows: Line[] }) => r.rows.map(line).filter((x) => !/^Area (all|east|west|filer|flat) /.test(x));
  const people = (node: string | null, more: Body = {}): Body => ({
    columns: ['person', ...FIGURES],
    sort: { key: 'person', dir: 'ASC' },
    ...more,
    filters: { ...(node ? { nodeId: org.n[node] } : {}), ...more.filters },
  });
  const nodes = (node: string | null, level?: string[]): Body => ({
    columns: ['node', ...FIGURES],
    filters: { ...(node ? { nodeId: org.n[node] } : {}), ...(level ? { level } : {}) },
  });

  describe('RPT-14: each person with the days on which they worked below the chosen node', () => {
    it('East: Ben only with Monday, Dot only with Tuesday, Eve although they have left', async () => {
      const r = await run('RPT-14', people('East'));
      expect(lines(r)).toEqual(['Ann 6 5 83.33', 'Ben 5 4 80.00', 'Cid 1 1 100.00', 'Dot 2 1 50.00', 'Eve 3 0 0.00']);
      expect(line(r.totals)).toBe('total 17 11 64.71');
    });

    it('West: the other days of the same two', async () => {
      const r = await run('RPT-14', people('West'));
      expect(lines(r)).toEqual(['Ben 3 1 33.33', 'Dot 6 6 100.00']);
      expect(line(r.totals)).toBe('total 9 7 77.78');
    });

    it('a team: only the days of the membership', async () => {
      const r = await run('RPT-14', people(null, { filters: { teamId: ids.team } }));
      expect(r.rows.map(line)).toEqual(['Ann 4 3 75.00', 'Cid 1 1 100.00']);
      expect(line(r.totals)).toBe('total 5 4 80.00');
    });

    it('a manager sees who is placed below them today, in the page and in the file', async () => {
      const r = await run('RPT-14', people(null), 'east');
      // Ben and Dot are West's people today: not theirs, and the answer says that people are left out
      expect(lines(r)).toEqual(['Ann 6 5 83.33', 'Cid 1 1 100.00', 'Eve 3 0 0.00']);
      expect(r.hiddenPeople).toBe(true);
      // the total adds the rows (§2.8a)
      expect(line(r.totals)).toBe('total 10 6 60.00');
      const west = await run('RPT-14', people(null), 'west');
      expect(lines(west).map((x) => x.slice(0, 3))).toEqual(['Ben', 'Dot']);
    });
  });

  describe('RPT-16: a level row counts the days on which its node lay below the chosen node (P11-B164)', () => {
    it('below East M has its Monday, below West its Thursday, below Root both', async () => {
      const east = await run('RPT-16', nodes('East', [area]));
      expect(east.rows.map(line)).toEqual(['E1 11 6 54.55', 'M 5 4 80.00']);
      expect(line(east.totals)).toBe('East 17 11 64.71');
      const west = await run('RPT-16', nodes('West', [area]));
      expect(west.rows.map(line)).toEqual(['M 3 1 33.33']);
      const root = await run('RPT-16', nodes('Root', [region, area]));
      const own = root.rows.map(line).filter((x) => /^(East|West|E1|M) /.test(x));
      expect(own.sort()).toEqual(['E1 11 6 54.55', 'East 17 11 64.71', 'M 8 5 62.50', 'West 9 7 77.78']);
    });

    it('where the levels are the children, the level rows are the child rows', async () => {
      const own = { East: 'East 17 11 64.71', West: 'West 9 7 77.78' };
      for (const node of ['East', 'West'] as const) {
        const byLevel = await run('RPT-16', nodes(node, [area]));
        const children = await run('RPT-16', nodes(node));
        expect(byLevel.rows.map(line).sort(), node).toEqual(children.rows.map(line).sort());
        // the work of Cid (East) and Dot (West) is in no child row, but in the figures of the chosen node (§4.2c)
        expect([line(byLevel.totals), line(children.totals)], node).toEqual(Array(2).fill(own[node]));
      }
    });

    it('the organization: every day, whatever lay above', async () => {
      const r = await run('RPT-16', nodes(null, [area]));
      expect(r.rows.map(line)).toEqual(expect.arrayContaining(['E1 11 6 54.55', 'M 8 5 62.50']));
    });
  });

  describe('files read their rows one after the other', () => {
    const file = (code: string, body: Body, limit: number, who = 'all') =>
      reportFile(
        h,
        { tenantId: org.tenantId, userId: ids[who]! },
        code,
        { ...body, filters: { period: WEEK, ...body.filters } } as object,
        limit,
      );

    it('equal values keep one order, and every batch size gives the rows of the page', async () => {
      // completed below East: Ann 5, Ben 4, Cid 1, Dot 1, Eve 0
      for (const dir of ['ASC', 'DESC'] as const) {
        const body = people('East', { sort: { key: 'completed_visits', dir } });
        const r = await run('RPT-14', body);
        const page = r.rows.map(line);
        // five people and the two who look at East's reports, who completed nothing: ties at 1 and at 0
        expect(lines(r)).toHaveLength(5);
        expect(page.length).toBe(7);
        for (const limit of [1, 2, 3, 100])
          expect(
            (await file('RPT-14', body, limit)).rows.map((x) => line(x as Line)),
            `${dir} ${limit}`,
          ).toEqual(page);
      }
      for (const level of [undefined, [region, area]]) {
        const body = nodes('Root', level);
        const page = (await run('RPT-16', body)).rows.map(line);
        for (const limit of [1, 2])
          expect((await file('RPT-16', body, limit)).rows.map((x) => line(x as Line))).toEqual(page);
      }
    });

    it('many subjects of RPT-23 are few questions, not one for each', async () => {
      const figures = h.app.get(FiguresService);
      const asked = vi.spyOn(figures, 'evaluate');
      const f = await file('RPT-23', { columns: ['subject', 'actual'] }, 100);
      // Ann, Cid, Dot and the nodes East and West: people together, nodes together
      expect(f.rows).toHaveLength(5);
      expect(asked.mock.calls.length).toBeLessThanOrEqual(3);
    });
  });

  describe('RPT-23: target, actual and gap worked out by hand', () => {
    const shown = (x: Line) =>
      [
        (x.cells.subject as Named | null)?.name ?? 'total',
        ...['target', 'actual', 'gap', 'achievement_pct'].map(
          (k) => (x.cells[k] as string | null) ?? x.reasons?.[k] ?? '-',
        ),
      ].join(' ');
    const EXPECTED = [
      // 11 of 20 below East in the week; Ann 5 of 6, Cid 1 of 2; Dot 7 of 4 wherever they worked
      'Ann 6.00 5.00 1.00 83.33',
      'Cid 2.00 1.00 1.00 50.00',
      'Dot 4.00 7.00 -3.00 175.00',
      'East 20.00 11.00 9.00 55.00',
      'West 10.00 7.00 3.00 70.00',
    ];

    const inFile = async (who: string) => {
      const input = { filters: { period: WEEK } } as object;
      const f = await reportFile(h, { tenantId: org.tenantId, userId: ids[who]! }, 'RPT-23', input, 2);
      return f.rows.map((x) => shown(x as Line)).sort();
    };

    it('nodes with the days below them, people with all their days', async () => {
      expect((await run('RPT-23')).rows.map(shown).sort()).toEqual(EXPECTED);
    });

    it('opened by the key for the data of all reports only: the targets, never a value beside them', async () => {
      // the list and the targets; the actual is a figure and needs its own keys, target.record.view among them
      expect((await run('RPT-23', {}, 'data')).rows.map(shown).sort()).toEqual(
        EXPECTED.map((x) => x.replace(/^(\S+ \S+) .*/, '$1 NOT_OPEN NOT_OPEN NOT_OPEN')),
      );
    });

    it('a manager: the subjects below them today', async () => {
      // the figure of the node is that of everybody who worked there (§2.8), also of Ben and Dot, West's people today
      expect((await run('RPT-23', {}, 'east')).rows.map(shown).sort()).toEqual([EXPECTED[0], EXPECTED[1], EXPECTED[3]]);
    });

    it('a file with a smaller scope of the export key: its own part, never the value of the page', async () => {
      expect((await run('RPT-23', {}, 'filer')).rows.map(shown).sort()).toEqual(EXPECTED);
      expect(await inFile('filer')).toEqual([EXPECTED[0], EXPECTED[1], EXPECTED[3]]);
      // one step below Root only: neither E1 nor M. East has Cid's Friday, West has Dot's
      expect((await run('RPT-23', {}, 'flat')).rows.map(shown).sort()).toEqual(EXPECTED);
      expect(await inFile('flat')).toEqual([
        EXPECTED[1],
        EXPECTED[2],
        'East 20.00 1.00 PARTIAL PARTIAL',
        'West 10.00 6.00 PARTIAL PARTIAL',
      ]);
      expect(await inFile('all')).toEqual(EXPECTED);
    });
  });

  // ───────────────────────────── the export center: request, file, download ─────────────────────────────
  const bump = () => h.owner.tenant.update({ where: { id: org.tenantId }, data: { authzVersion: { increment: 1 } } });
  const send = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const make = async (who: string, code: string, body: Body) => {
    const { columns, sort } = body;
    const r = await send(who, '/reports/exports', {
      source: { report: code },
      filters: { period: WEEK, ...body.filters },
      columns,
      ...(sort ? { sort } : {}),
      format: 'CSV',
      locale: 'en',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const id = r.body.data.id as string;
    await h.app.get(ExportRunner).drain();
    const job = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    expect(`${code} ${job.status} ${job.reason} ${job.error}`).toBe(`${code} READY null null`);
    return { id, job, subjects: await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } }) };
  };
  const load = async (who: string, id: string) => {
    const r = await send(who, `/reports/exports/${id}/download`);
    return r.status === 200 ? 200 : (r.body.error?.code as string);
  };
  const LOST = 'EXPORT_SCOPE_CHANGED';
  const people2 = (list: string[]) => list.map((n) => org.p[n]!).sort();

  describe('files of the export center', () => {
    it('RPT-14: its people are its subjects, and only they; one log entry of the distances shown', async () => {
      const since = await h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId } });
      const { id, job, subjects } = await make('east', 'RPT-14', {
        columns: ['person', 'planned_visits', 'distance_travelled'],
        sort: { key: 'person', dir: 'ASC' },
      });
      // Ann, Cid, Eve, and the two who look at East's reports
      expect(job.rowCount).toBe(5);
      // Ben and Dot worked below East, but they are nobody the manager may see today: in no row and not noted
      expect(subjects.userIds.filter((x) => Object.values(org.p).includes(x)).sort()).toEqual(
        people2(['Ann', 'Cid', 'Eve']),
      );
      const log = await h.owner.locationAccessAudit.findMany({
        where: { tenantId: org.tenantId, actorUserId: ids.east! },
      });
      expect((await h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId } })) - since).toBe(1);
      expect(log[0]!.subjectUserIds).toEqual(expect.arrayContaining(people2(['Ann', 'Cid'])));
      expect(log[0]!.subjectUserIds).not.toContain(org.p.Ben);
      expect(await load('east', id)).toBe(200);
    });

    it('a person who leaves the scope: a file with their row, or with their work in a node, is refused', async () => {
      const files = {
        list: await make('east', 'RPT-14', people(null)),
        targets: await make('east', 'RPT-23', { columns: ['subject', 'target', 'actual'] }),
        areas: await make('east', 'RPT-16', nodes('East', [area])),
      };
      expect(files.areas.subjects.nodeIds).toEqual(expect.arrayContaining([org.n.E1!, org.n.East!]));
      expect(files.targets.subjects.nodeIds).toEqual([org.n.East!]);
      // Cid worked at East itself: in East's totals, so noted beside the nodes
      expect(files.areas.subjects.userIds).toContain(org.p.Cid);
      for (const [k, x] of Object.entries(files)) expect(await load('east', x.id), k).toBe(200);
      const place = { tenantId: org.tenantId, userId: org.p.Cid!, treeKey: 'ORG_REPORTING' };
      await h.owner.nodeUserAssignment.updateMany({ where: place, data: { nodeId: org.n.West! } });
      await bump();
      try {
        for (const [k, x] of Object.entries(files)) expect(await load('east', x.id), k).toBe(LOST);
      } finally {
        await h.owner.nodeUserAssignment.updateMany({ where: place, data: { nodeId: org.n.East! } });
        await bump();
      }
    });

    it('a node that leaves the scope: a file with its row is refused, one without it is not', async () => {
      const [withE1, without] = [
        await make('east', 'RPT-16', nodes('East', [area])),
        await make('all', 'RPT-16', nodes('East', [area])),
      ];
      const row = { tenantId: org.tenantId, descendantId: org.n.E1! };
      const move = async (from: string, to: string) => {
        await h.owner.hierarchyClosure.updateMany({ where: { ...row, ancestorId: from }, data: { ancestorId: to } });
        await bump();
      };
      await move(org.n.East!, org.n.West!);
      try {
        expect(await load('east', withE1.id)).toBe(LOST);
        // the whole organization still sees everybody and every node
        expect(await load('all', without.id)).toBe(200);
      } finally {
        await move(org.n.West!, org.n.East!);
      }
    });

    it('the number of rows is known at the request, by the filters of the report', async () => {
      const { job } = await make('all', 'RPT-14', people('East', { filters: { min_planned: 3 } }));
      // Ann 6, Ben 5, Eve 3
      expect(job.rowCount).toBe(3);
      const rpt23 = await make('all', 'RPT-23', { columns: ['subject', 'target'] });
      expect(rpt23.job.rowCount).toBe(5);
      const rpt17 = await make('admin', 'RPT-17', { columns: ['node', 'completed_visits'] });
      expect(rpt17.job.rowCount).toBe((await run('RPT-17', { columns: ['node'] }, 'admin')).rows.length);
    });
  });

  it('another organization: no row, and nodes and people of this one do not exist for it', async () => {
    const T = await seedTestTenant(h, 'RPAF');
    s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const mine = new Set([...Object.values(org.n), ...Object.values(org.p)]);
    for (const [code, column] of [
      ['RPT-14', 'person'],
      ['RPT-16', 'node'],
      ['RPT-17', 'node'],
      ['RPT-23', 'subject'],
    ] as const) {
      const r = await run(code, { columns: [column] }, 'foreign');
      expect(
        r.rows.filter((x) => mine.has((x.cells[column] as Named).id)),
        code,
      ).toEqual([]);
    }
    expect((await post('RPT-14', people('East'), 'foreign')).status).toBe(404);
    expect((await post('RPT-14', { filters: { teamId: ids.team } }, 'foreign')).status).toBe(404);
  });

  // makes 2,000 people: keep it last
  it('2,000 people with a target: the file of RPT-23 in few questions', async () => {
    const { tenantId } = org;
    const made = await h.owner.$queryRaw<{ id: string }[]>`
      INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, status, created_at, updated_at)
      SELECT gen_random_uuid(), ${tenantId}::uuid, 'RPA-M' || i, 'Many ' || i, '91' || lpad(i::text, 8, '0'), 'ACTIVE',
             '2026-01-01'::timestamptz, now()
        FROM generate_series(1, 2000) i RETURNING id::text AS id`;
    const list = made.map((x) => x.id);
    await h.owner.nodeUserAssignment.createMany({
      data: list.map((userId) => ({
        tenantId,
        treeKey: 'ORG_REPORTING',
        nodeId: org.n.East!,
        userId,
        isPrimary: true,
        effectiveFrom: D('2026-11-01'),
      })),
    });
    const t = await h.owner.target.findFirstOrThrow({ where: { tenantId, nodeId: org.n.East!, typeCode: visits } });
    await h.owner.targetAllocation.createMany({
      data: list.map((userId) => ({ tenantId, targetId: t.id, userId, value: 1 })),
    });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId } });
    await h.owner.kpiDailyFact.createMany({
      data: list.map((userId) => ({
        tenantId,
        userId,
        date: D(FRI),
        orgNodeId: org.n.East!,
        plannedVisits: 1,
        plannedToDate: 1,
        completedVisits: 1,
        completedPlannedVisits: 1,
      })),
    });
    await bump();
    const asked = vi.spyOn(h.app.get(FiguresService), 'evaluate');
    const from = performance.now();
    const f = await reportFile(
      h,
      { tenantId, userId: ids.all! },
      'RPT-23',
      { filters: { period: WEEK }, columns: ['subject', 'target', 'actual', 'gap', 'achievement_pct'] } as object,
      2000,
    );
    process.stdout.write(
      `[RPT-23] file of 2,005 subjects: ${Math.round(performance.now() - from)} ms, ${asked.mock.calls.length} questions\n`,
    );
    expect(f.rows).toHaveLength(2005);
    expect(f.rows.find((x) => x.cells.target === '1.00')).toMatchObject({
      cells: { actual: '1.00', gap: '0.00', achievement_pct: '100.00' },
    });
    expect(f.rows.filter((x) => x.cells.actual === '1.00' && x.cells.achievement_pct === '100.00')).toHaveLength(2000);
    // two batches: people together and nodes together in each, whatever their number
    expect(asked.mock.calls.length).toBeLessThanOrEqual(6);
    await h.owner.targetAllocation.deleteMany({ where: { tenantId, userId: { in: list } } });
    await h.owner.kpiDailyFact.deleteMany({ where: { tenantId, userId: { in: list } } });
    await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId, userId: { in: list } } });
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId } });
    await bump();
  }, 300_000);

  // closes the week and corrects the structure of the past: keep it last
  it('a closed week: level rows go by the structure the closure stored, not by a later correction', async () => {
    const { tenantId } = org;
    const week = { id: org.f.periods.week };
    // what the closure keeps: a copy of the facts with the path of that day (the figures of this spec have no records)
    await h.owner.$executeRaw`
      INSERT INTO kpi_daily_facts
      SELECT (jsonb_populate_record(f, jsonb_build_object('edition', 'CLOSED', 'tracking_gaps', NULL, 'org_path', COALESCE((
               SELECT jsonb_agg(x.ancestor_id ORDER BY x.depth DESC) FROM hierarchy_closure_history x
                WHERE x.tenant_id = f.tenant_id AND x.tree_key = 'ORG_REPORTING' AND x.descendant_id = f.org_node_id
                  AND x.valid_from <= f.date AND (x.valid_to IS NULL OR x.valid_to > f.date)), '[]'::jsonb)))).*
        FROM kpi_daily_facts f
       WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE' AND f.date BETWEEN ${WEEK.from}::date AND ${WEEK.to}::date`;
    await h.owner.planningPeriod.update({ where: week, data: { status: 'CLOSED', closedAt: new Date(FIX.now) } });
    // corrected afterwards: M was below West all the time
    const key = { tenantId, treeKey: 'ORG_REPORTING', descendantId: org.n.M! };
    await h.owner.hierarchyClosureHistory.deleteMany({ where: { ...key, ancestorId: org.n.East! } });
    await h.owner.hierarchyClosureHistory.updateMany({
      where: { ...key, ancestorId: org.n.West! },
      data: { validFrom: D('2026-11-01') },
    });
    await bump();
    const east = await run('RPT-16', nodes('East', [area]));
    expect(east.rows.map(line)).toEqual(['E1 11 6 54.55', 'M 5 4 80.00']);
    expect(line(east.totals)).toBe('East 17 11 64.71');
    const west = await run('RPT-16', nodes('West', [area]));
    expect(west.rows.map(line)).toEqual(['M 3 1 33.33']);
    // the children say the same, and so does the file
    for (const node of ['East', 'West']) {
      const byLevel = (await run('RPT-16', nodes(node, [area]))).rows.map(line);
      expect((await run('RPT-16', nodes(node))).rows.map(line).sort(), node).toEqual([...byLevel].sort());
      const f = await reportFile(
        h,
        { tenantId, userId: ids.all! },
        'RPT-16',
        { ...nodes(node, [area]), filters: { period: WEEK, nodeId: org.n[node], level: [area] } } as object,
        1,
      );
      expect(
        f.rows.map((x) => line(x as Line)),
        node,
      ).toEqual(byLevel);
    }
  });
});
