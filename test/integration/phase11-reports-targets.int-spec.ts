import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixTargets, addFixViewer, FIX } from '../fixtures/kpi-fix.js';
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

type Subject = { kind: 'NODE' | 'USER'; id: string; code: string | null; name: string };
type Line = { cells: Record<string, unknown>; reasons?: Record<string, string> };
type Run = { subject: string; rows: ({ key: string } & Line)[]; totals: Line; pagination: { total: number } };
type Item = {
  typeCode: string;
  target: number | null;
  planned: number | null;
  actual: number | null;
  gap: number | null;
  achievementPct: number | null;
  plannedReason?: string;
  reason?: string;
};
const STANDARD = ['portal.org.access', 'report.standard.view'];
const WEEK = { from: FIX.from, to: FIX.to };
const VALUES = ['target', 'planned', 'actual', 'gap', 'achievement_pct'] as const;
const two = (v: number | null) => (v === null ? null : v.toFixed(2));

/**
 * RPT-23 (PHASE11_CONTRACT §4.2c) on the week of KPI-FIX with the targets of `addFixTargets`: its rows ARE the
 * achievement route, so every row is compared with what the route answers the same caller for the same subject.
 */
describeDb('Phase 11 B6c — RPT-23 Target vs Planned vs Actual vs Gap', () => {
  let h: Harness;
  let o: FigureOrg;
  let types: Awaited<ReturnType<typeof addFixTargets>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'RPTT');
    types = await addFixTargets(h, o.f);
    const { f } = o;
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      north: {
        name: 'Target viewer north',
        mobile: '9000007861',
        places: [['ORG_REPORTING', f.nodes.north]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...STANDARD, 'target.record.view', 'visit.record.view'] }],
      },
      // one level below the root only (depth 1): North and South, not what lies deeper
      shallow: {
        name: 'Target viewer shallow',
        mobile: '9000007863',
        places: [['ORG_REPORTING', f.nodes.root]],
        grants: [
          { scope: 'REPORTING_SUBTREE', depth: 1, keys: [...STANDARD, 'target.record.view', 'visit.record.view'] },
        ],
      },
      // sees the targets of everybody, but none of the figures behind them
      blind: {
        name: 'Target viewer blind',
        mobile: '9000007862',
        places: [['ORG_REPORTING', f.nodes.root]],
        grants: [{ scope: 'ORG', keys: [...STANDARD, 'target.record.view'] }],
      },
    };
    for (const v of Object.values(viewers)) await addFixViewer(h, f, v);
    s.admin = await o.start();
    ids.admin = (await h.owner.user.findFirstOrThrow({ where: { tenantId: o.tenantId, email: f.T.adminEmail } })).id;
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, f.T.code, v.mobile, DEMO_PASSWORD);
    const night = { rolloverDay: D(FIX.today) };
    await h.owner.kpiFactState.upsert({
      where: { tenantId: o.tenantId },
      create: { tenantId: o.tenantId, ...night },
      update: night,
    });
    // a monthly commitment of North for sales: a week has no base for it (WHOLE_MONTHS)
    const live = await h.owner.plan.findFirstOrThrow({ where: { tenantId: o.tenantId, kind: 'WEEK' } });
    const month = { tenantId: o.tenantId, kind: 'MONTH', startDate: D('2027-01-01') };
    const jan =
      (await h.owner.planningPeriod.findFirst({ where: month })) ??
      (await h.owner.planningPeriod.create({ data: { ...month, endDate: D('2027-01-31') } }));
    const plan = await h.owner.plan.create({
      data: {
        tenantId: o.tenantId,
        periodId: jan.id,
        kind: 'MONTH',
        nodeId: f.nodes.north,
        ownerUserId: live.ownerUserId,
        status: live.status,
        workflowVersion: live.workflowVersion,
      },
    });
    await h.owner.planItem.create({
      data: { tenantId: o.tenantId, planId: plan.id, itemType: 'COMMITMENT', metricCode: types.sales, value: 4000 },
    });
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const post = (body: { filters?: object; [k: string]: unknown } = {}, who = 'admin') =>
    h
      .http()
      .post('/api/v1/reports/RPT-23/run')
      .set(s[who]!.headers)
      .send({ pageSize: 100, ...body, filters: { period: WEEK, ...body.filters } });
  /** Files are made with the rights of the organization's admin, the caller of `run` */
  const exporter = () => ({ tenantId: o.tenantId, userId: ids.admin! });
  const run = async (...a: Parameters<typeof post>): Promise<Run> => {
    const r = await post(...a);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Run;
  };
  const route = async (sub: Subject, who = 'admin') => {
    const owner = sub.kind === 'NODE' ? `nodeId=${sub.id}` : `userId=${sub.id}`;
    const r = await h
      .http()
      .get(`/api/v1/admin/targets/achievement?periodId=${o.f.periods.week}&periodKind=WEEK&${owner}`)
      .set(s[who]!.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.items as Item[];
  };
  /** A row of the report as `name type: target planned actual gap % (reasons)` */
  const ofRow = (r: Line) => {
    const who = r.cells.subject as Subject;
    const t = (r.cells.target_type as { code: string }).code;
    const why = Object.entries(r.reasons ?? {}).map(([k, v]) => `${k}=${v}`);
    return `${who.name} ${t}: ${VALUES.map((k) => String(r.cells[k])).join(' ')}${why.length ? ` (${why.sort().join(' ')})` : ''}`;
  };
  /** The same line from the route */
  const ofItem = (name: string, i: Item) => {
    const why = [
      ...(i.plannedReason === 'NO_BASE' ? ['planned=WHOLE_MONTHS'] : []),
      ...(i.reason === 'PARTIAL'
        ? ['achievement_pct=PARTIAL', 'gap=PARTIAL']
        : i.reason
          ? (['achievement_pct', 'actual', 'gap'] as const)
              .filter((k) => (k === 'actual' ? i.actual : k === 'gap' ? i.gap : i.achievementPct) === null)
              .map((k) => `${k}=${i.reason}`)
          : []),
    ];
    const v = [i.target, i.planned, i.actual, i.gap, i.achievementPct].map((x) => String(two(x)));
    return `${name} ${i.typeCode}: ${v.join(' ')}${why.length ? ` (${why.sort().join(' ')})` : ''}`;
  };
  /** Every row compared with the route for its subject, for this caller */
  const sameAsRoute = async (r: Run, who = 'admin') => {
    const lines: string[] = [];
    for (const row of r.rows) {
      const sub = row.cells.subject as Subject;
      const t = (row.cells.target_type as { code: string }).code;
      lines.push(
        ofItem(
          sub.name,
          (await route(sub, who)).find((i) => i.typeCode === t)!,
        ),
      );
    }
    expect(r.rows.map(ofRow), who).toEqual(lines);
  };

  it('one row per subject and target type in tree order, the values of the achievement route', async () => {
    const r = await run();
    expect(r.subject).toBe('NODE');
    await sameAsRoute(r);
    const keys = r.rows.map((x) => {
      const sub = x.cells.subject as Subject;
      return `${sub.kind === 'NODE' ? sub.name : `  ${sub.name}`} ${(x.cells.target_type as { code: string }).code}`;
    });
    // North with its targets, then its people with their shares, then South and its people
    const of = (name: string) => keys.filter((k) => k.trim().startsWith(`${name} `));
    const north = keys.indexOf(of('North')[0]!);
    const south = keys.indexOf(of('South')[0]!);
    expect(north).toBeLessThan(south);
    expect(keys.slice(north, south).some((k) => k.startsWith('  '))).toBe(true);
    // a week has no base for a monthly commitment: planned is empty with WHOLE_MONTHS, never NO_BASE
    const sales = r.rows.find((x) => x.key === `NODE:${o.f.nodes.north}:${types.sales}`)!;
    expect([sales.cells.planned, sales.reasons?.planned]).toEqual([null, 'WHOLE_MONTHS']);
    expect(r.rows.every((x) => x.cells.frozen === false)).toBe(true);
    expect(r.pagination.total).toBe(r.rows.length);
  });

  it('with a chosen node and one type the totals are the node own figures, and they name it', async () => {
    const r = await run({ filters: { nodeId: o.f.nodes.north, target_type: [types.visits] } });
    const own = (await route({ kind: 'NODE', id: o.f.nodes.north } as Subject)).find(
      (i) => i.typeCode === types.visits,
    )!;
    expect(r.totals.cells).toMatchObject({
      subject: { kind: 'NODE', id: o.f.nodes.north },
      target: two(own.target),
      actual: two(own.actual),
      achievement_pct: two(own.achievementPct),
    });
    // the rows are North itself and the people below it, all of this type
    expect(new Set(r.rows.map((x) => (x.cells.target_type as { code: string }).code))).toEqual(new Set([types.visits]));
    // two types: no total over different units
    const both = await run({ filters: { nodeId: o.f.nodes.north, target_type: [types.visits, types.sales] } });
    expect(both.totals.cells.actual ?? null).toBeNull();
  });

  it('totals: only one type with a chosen node; none without a node, none over two types', async () => {
    const values = (r: Run) => VALUES.map((k) => r.totals.cells[k] ?? null);
    const empty = VALUES.map(() => null);
    // no node: never a total, whatever the types
    for (const t of [undefined, [types.visits], [types.visits, types.sales]]) {
      const r = await run({ filters: t ? { target_type: t } : {} });
      expect(values(r), JSON.stringify(t)).toEqual(empty);
      expect(r.totals.cells.subject ?? null).toBeNull();
    }
    // a node: with one type its own figures; with none chosen only when its rows have a single type; never over two
    const one = await run({ filters: { nodeId: o.f.nodes.north, target_type: [types.visits] } });
    expect(values(one)).not.toEqual(empty);
    const none = await run({ filters: { nodeId: o.f.nodes.north } });
    const kinds = new Set(none.rows.map((x) => (x.cells.target_type as { code: string }).code));
    expect(kinds.size).toBeGreaterThan(1);
    expect(values(none)).toEqual(empty);
    const two_ = await run({ filters: { nodeId: o.f.nodes.north, target_type: [types.visits, types.sales] } });
    expect(values(two_)).toEqual(empty);
    // "one type among the rows" means all rows of the list, never those of a page: a file reads its rows one at a time
    // and its totals from a page of one row (pages of the screen are 25 rows at least)
    const file = await reportFile(
      h,
      exporter(),
      'RPT-23',
      { filters: { period: WEEK, nodeId: o.f.nodes.north } } as object,
      1,
    );
    expect(file.batches).toBeGreaterThan(1);
    const typeOf = (x: { cells: Record<string, unknown> }) => (x.cells.target_type as { code: string }).code;
    expect(new Set(file.rows.map(typeOf)).size).toBeGreaterThan(1);
    expect(VALUES.map((k) => file.totals.cells[k] ?? null)).toEqual(empty);
    // South's rows have one type only: its own figures without choosing the type
    const south = await run({ filters: { nodeId: o.f.nodes.south } });
    expect(new Set(south.rows.map((x) => (x.cells.target_type as { code: string }).code))).toEqual(
      new Set([types.sales]),
    );
    const own = (await route({ kind: 'NODE', id: o.f.nodes.south } as Subject)).find(
      (i) => i.typeCode === types.sales,
    )!;
    expect(south.totals.cells).toMatchObject({
      subject: { kind: 'NODE', id: o.f.nodes.south },
      target: two(own.target),
      actual: two(own.actual),
    });
  });

  it('node, type and level filter together; the order of the tree both ways and over several pages', async () => {
    const { levelId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: o.f.nodes.north } });
    const level = await h.owner.hierarchyLevel.findUniqueOrThrow({ where: { id: levelId } });
    const all = await run({ filters: { nodeId: o.f.nodes.north } });
    const both = await run({ filters: { nodeId: o.f.nodes.north, target_type: [types.visits], level: [level.key] } });
    expect(both.rows.map((x) => x.key)).toEqual(
      all.rows
        .filter((x) => (x.cells.target_type as { code: string }).code === types.visits)
        .filter((x) => (x.cells.subject as Subject).kind === 'NODE')
        .map((x) => x.key),
    );
    expect(both.rows.map((x) => x.key)).toEqual([`NODE:${o.f.nodes.north}:${types.visits}`]);
    // DESC is ASC turned round; pages of three are the whole list in order
    const asc = (await run({ sort: { key: 'subject', dir: 'ASC' } })).rows.map((x) => x.key);
    const desc = (await run({ sort: { key: 'subject', dir: 'DESC' } })).rows.map((x) => x.key);
    const bySubject = (keys: string[]) => keys.map((k) => k.split(':').slice(0, 2).join(':'));
    expect(bySubject(desc)).toEqual(
      bySubject(asc)
        .filter((k, i, l) => l.indexOf(k) === i)
        .reverse()
        .flatMap((k) => bySubject(asc).filter((x) => x === k)),
    );
    for (const dir of ['ASC', 'DESC'] as const) {
      const whole = (await run({ sort: { key: 'subject', dir } })).rows.map((x) => x.key);
      expect(whole.length).toBeGreaterThan(6);
      // the pages of the screen hold 25 rows at least: the batches of a file go over the same order, 3 rows at a time
      const file = await reportFile(
        h,
        exporter(),
        'RPT-23',
        { filters: { period: WEEK }, sort: { key: 'subject', dir } } as object,
        3,
      );
      expect(file.batches, dir).toBeGreaterThan(2);
      expect(
        file.rows.map((x) => x.key),
        dir,
      ).toEqual(whole);
    }
  });

  it('a level names nodes only; a search finds a subject by name', async () => {
    const { levelId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: o.f.nodes.north } });
    const level = await h.owner.hierarchyLevel.findUniqueOrThrow({ where: { id: levelId } });
    const r = await run({ filters: { level: [level.key] } });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => (x.cells.subject as Subject).kind === 'NODE')).toBe(true);
    const found = await run({ q: 'Nort' });
    expect(new Set(found.rows.map((x) => (x.cells.subject as Subject).name))).toEqual(new Set(['North']));
  });

  it('for one person: the targets of that person, no node, no totals; the file is the same (P11-B214)', async () => {
    const all = await run();
    const of = (x: Line) => x.cells.subject as Subject;
    const people = [...new Map(all.rows.filter((x) => of(x).kind === 'USER').map((x) => [of(x).id, of(x)])).values()];
    expect(people.length).toBeGreaterThan(1);
    const empty = VALUES.map(() => null);
    for (const { id, name } of people) {
      const own = all.rows.filter((x) => of(x).id === id);
      const filters = { userId: id };
      const r = await run({ filters });
      expect(r.rows, name).toEqual(own);
      expect(r.pagination.total).toBe(own.length);
      // one type only would be a total of a chosen node: a person has none
      expect(VALUES.map((k) => r.totals.cells[k] ?? null)).toEqual(empty);
      const file = await reportFile(h, exporter(), 'RPT-23', { filters: { period: WEEK, ...filters } } as object, 1);
      expect(file.rows.map((x) => x.cells)).toEqual(own.map((x) => x.cells));
      // in their own node, where the totals of the node would stand; in the other one nobody
      const nodes = await Promise.all(
        [o.f.nodes.north, o.f.nodes.south].map((nodeId) => run({ filters: { ...filters, nodeId } })),
      );
      expect(nodes.map((x) => x.rows.length).sort()).toEqual([0, own.length].sort());
      for (const x of nodes) {
        expect(VALUES.map((k) => x.totals.cells[k] ?? null)).toEqual(empty);
        expect(x.totals.cells.subject ?? null).toBeNull();
      }
    }
    // a level names nodes: together with a person there is no row
    const { levelId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: o.f.nodes.north } });
    const level = await h.owner.hierarchyLevel.findUniqueOrThrow({ where: { id: levelId } });
    expect((await run({ filters: { userId: people[0]!.id, level: [level.key] } })).rows).toEqual([]);
    // somebody outside the scope is not there
    const inside = new Set((await run({}, 'north')).rows.map((x) => of(x).id));
    const hidden = people.find((x) => !inside.has(x.id))!;
    expect((await post({ filters: { userId: hidden.id } }, 'north')).status).toBe(404);
  });

  it('RPT-14 for one person keeps the achievement of their own target, in the row and the totals (P11-B214)', async () => {
    const ask = async (filters: object) => {
      const r = await h
        .http()
        .post('/api/v1/reports/RPT-14/run')
        .set(s.admin!.headers)
        .send({
          columns: ['person', 'completed_visits', 'target_achievement_pct'],
          sort: { key: 'person', dir: 'ASC' },
          filters: { period: WEEK, target_type: [types.visits], ...filters },
          pageSize: 100,
        });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.data as Run;
    };
    const all = await ask({});
    const reached = all.rows.filter((x) => x.cells.target_achievement_pct !== null);
    expect(reached.length).toBeGreaterThan(0);
    for (const row of all.rows) {
      const r = await ask({ userId: (row.cells.person as Subject).id });
      expect(r.rows).toEqual([row]);
      expect(r.totals.cells.target_achievement_pct).toEqual(row.cells.target_achievement_pct);
    }
  });

  it('the scope of the caller: a viewer of North sees North and its people, with their values', async () => {
    const r = await run({}, 'north');
    const names = new Set(r.rows.map((x) => (x.cells.subject as Subject).name));
    expect(names.has('North')).toBe(true);
    expect(names.has('South')).toBe(false);
    await sameAsRoute(r, 'north');
    // a limited depth: every row is what the route answers the same caller, and nothing deeper is a row
    const shallow = await run({}, 'shallow');
    expect(shallow.rows.length).toBeGreaterThan(0);
    await sameAsRoute(shallow, 'shallow');
    expect(shallow.rows.length).toBeLessThanOrEqual((await run()).rows.length);
  });

  it('a target whose figures are not open: the target with NOT_OPEN beside it, never a value', async () => {
    const r = await run({}, 'blind');
    expect(r.rows.length).toBeGreaterThan(0);
    for (const x of r.rows) {
      expect(x.cells.target).not.toBeNull();
      expect([x.cells.actual, x.reasons?.actual]).toEqual([null, 'NOT_OPEN']);
    }
    await sameAsRoute(r, 'blind');
  });

  it('the period is one week or one month; another organization sees none of it', async () => {
    // 3, 6 and 8 days, 31 days across two months, seven days from the wrong weekday: never a week or a month
    for (const period of [
      { from: FIX.from, to: FIX.days[2] },
      { from: FIX.from, to: FIX.days[5] },
      { from: FIX.from, to: '2027-01-11' },
      { from: '2027-01-15', to: '2027-02-14' },
      { from: FIX.days[1], to: '2027-01-11' },
    ]) {
      const bad = await post({ filters: { period } });
      expect([bad.status, bad.body.error?.details], JSON.stringify(period)).toEqual([
        400,
        [{ path: 'filters.period', code: 'NOT_ALLOWED' }],
      ]);
    }
    // a week that is not stored: no rows, nothing made
    const periods = await h.owner.planningPeriod.count({ where: { tenantId: o.tenantId } });
    expect((await run({ filters: { period: { from: '2027-03-01', to: '2027-03-07' } } })).rows).toEqual([]);
    expect(await h.owner.planningPeriod.count({ where: { tenantId: o.tenantId } })).toBe(periods);
    // a month without targets: no rows
    expect((await run({ filters: { period: { from: '2027-02-01', to: '2027-02-28' } } })).rows).toEqual([]);
    const T = await seedTestTenant(h, 'RPTTF');
    s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    expect((await run({}, 'foreign')).rows).toEqual([]);
    expect((await post({ filters: { nodeId: o.f.nodes.north } }, 'foreign')).status).toBe(404);
  });

  // closes the week of the fixture: keep it last
  it('a closed week: frozen, and the values stay when late work comes in', async () => {
    const live = await run();
    await h.app
      .get(PrismaService)
      .withTenant(
        o.tenantId,
        (t) => h.app.get(WeekClosureService).closeIn(t, o.tenantId, o.f.periods.week, null, FIX.today),
        {
          timeoutMs: 120_000,
        },
      );
    const closed = await run();
    expect(closed.rows.map((x) => x.key)).toEqual(live.rows.map((x) => x.key));
    expect(closed.rows.some((x) => x.cells.frozen === true)).toBe(true);
    await sameAsRoute(closed);
    // late: one more completed visit of A in the closed week, its day recalculated
    const v = await h.owner.visit.findFirstOrThrow({
      where: { tenantId: o.tenantId, userId: o.f.users.A, plannedDate: { gte: D(FIX.from), lte: D(FIX.to) } },
    });
    await h.owner.visit.create({
      data: { ...v, id: randomUUID(), sequence: 96, syncXid: undefined } as Parameters<
        typeof h.owner.visit.create
      >[0]['data'],
    });
    await h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
    const late = await run();
    const frozenRows = (r: Run) => r.rows.filter((x) => x.cells.frozen === true).map(ofRow);
    expect(frozenRows(late)).toEqual(frozenRows(closed));
    await sameAsRoute(late);
  });
});
