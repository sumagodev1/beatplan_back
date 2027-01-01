import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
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

type Cell = string | null | { id: string; code: string | null; name: string; level?: { code: string } };
type Line = { cells: Record<string, Cell>; reasons?: Record<string, string>; changedSinceClosure?: true };
type Run = {
  subject: string;
  columns: { key: string; type: string }[];
  rows: ({ key: string } & Line)[];
  totals: Line;
  pagination: { total: number };
  tilesIgnore?: string[];
  hiddenPeople?: true;
  incomplete?: string;
};
type Value = {
  code: string;
  value: string | null;
  reason?: string;
  numerator?: string;
  denominator?: string;
  hiddenPeople?: true;
};
type Parts = {
  rows: { key: { kind: string; id: string; name: string }; values: Value[] }[];
  totals: Value[];
  pagination: { total: number };
  hiddenPeople?: true;
};
const STANDARD = ['portal.org.access', 'report.standard.view'];
const VIEW = ['visit.record.view', 'att.record.view', 'customer.record.view', 'task.record.view'];
const WEEK = { from: FIX.from, to: FIX.to };
const CODES = ['planned_visits', 'completed_visits', 'visit_adherence_pct', 'attendance_pct', 'coverage_pct'];

/**
 * RPT-14, 16 and 17 (§4.2c) on the week of KPI-FIX: their rows ARE /kpis/breakdown, so every row, every total and the
 * hidden people are compared with what the breakdown answers to the same caller for the same question.
 */
describeDb('Phase 11 B6c — reports made of figures (RPT-14, 16, 17)', () => {
  let h: Harness;
  let org: FigureOrg;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  /** Level keys of each tree, top first */
  const levels: Record<'ORG_REPORTING' | 'TERRITORY', string[]> = { ORG_REPORTING: [], TERRITORY: [] };

  beforeAll(async () => {
    h = await createHarness();
    org = await figureOrg(h, 'RPF');
    const { f } = org;
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      north: {
        name: 'Viewer north',
        mobile: '9000007841',
        places: [['ORG_REPORTING', f.nodes.north]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...STANDARD, ...VIEW] }],
      },
      // the whole organization with everything the reports need, files too
      filer: {
        name: 'Viewer filer',
        mobile: '9000007844',
        places: [['ORG_REPORTING', f.nodes.root]],
        grants: [{ scope: 'ORG', keys: [...STANDARD, ...VIEW, 'plan.record.view', 'report.export.run'] }],
      },
      // sees Root and one step below it, never deeper (§4.2c: levels within the depth only)
      shallow: {
        name: 'Viewer shallow',
        mobile: '9000007843',
        places: [['ORG_REPORTING', f.nodes.root]],
        grants: [{ scope: 'REPORTING_SUBTREE', depth: 1, keys: [...STANDARD, ...VIEW] }],
      },
      // sees the whole organization, may export only North (a key of two roles has the wider scope: the export key
      // is in the role of North only)
      exporter: {
        name: 'Viewer exporter',
        mobile: '9000007842',
        places: [['ORG_REPORTING', f.nodes.north]],
        grants: [
          { scope: 'ORG', keys: [...STANDARD, ...VIEW] },
          { scope: 'REPORTING_SUBTREE', keys: ['report.export.run'] },
        ],
      },
      // §4.1: a scope of the territory only, of the reporting line only, and one role of each with the same keys
      territorial: {
        name: 'Viewer territory',
        mobile: '9000007846',
        places: [['TERRITORY', f.nodes.area]],
        grants: [{ scope: 'TERRITORY_SUBTREE', keys: [...STANDARD, ...VIEW, 'report.export.run'] }],
      },
      lined: {
        name: 'Viewer line',
        mobile: '9000007847',
        places: [['ORG_REPORTING', f.nodes.north]],
        grants: [{ scope: 'REPORTING_SUBTREE', keys: [...STANDARD, ...VIEW, 'report.export.run'] }],
      },
      twofold: {
        name: 'Viewer twofold',
        mobile: '9000007848',
        places: [
          ['ORG_REPORTING', f.nodes.north],
          ['TERRITORY', f.nodes.area],
        ],
        grants: [
          { scope: 'REPORTING_SUBTREE', keys: [...STANDARD, ...VIEW, 'report.export.run'] },
          { scope: 'TERRITORY_SUBTREE', keys: [...STANDARD, ...VIEW, 'report.export.run'] },
        ],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, f, v);
    // a node of the third level below North, without people: the levels may lie in each other
    org.n.North = f.nodes.north;
    await org.node('NorthEast', 'North');
    for (const tree of ['ORG_REPORTING', 'TERRITORY'] as const)
      levels[tree] = (
        await h.owner.hierarchyLevel.findMany({
          where: { tenantId: org.tenantId, treeKey: tree, removedAt: null },
          orderBy: { levelOrder: 'asc' },
        })
      ).map((l) => l.key);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, f.T.code, v.mobile, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h.close();
  });

  const post = (code: string, body: { filters?: object; [k: string]: unknown } = {}, who = 'admin') =>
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
  const parts = async (body: object, who = 'admin'): Promise<Parts> => {
    const r = await h
      .http()
      .post('/api/v1/kpis/breakdown')
      .set(s[who]!.headers)
      .send({ codes: CODES, period: WEEK, pageSize: 100, ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Parts;
  };
  /** A line as `name: value(reason) ...`, from the report or from the breakdown */
  const shown = (c: Cell | undefined) => (typeof c === 'object' && c !== null ? c.name : String(c));
  const ofReport = (r: Run, name: string) => [
    ...r.rows.map((x) => {
      const who = x.cells[name] as { name: string };
      return `${who.name}: ${CODES.map((c) => `${shown(x.cells[c])}${x.reasons?.[c] ? `(${x.reasons[c]})` : ''}`).join(' ')}`;
    }),
    `total: ${CODES.map((c) => `${shown(r.totals.cells[c])}${r.totals.reasons?.[c] ? `(${r.totals.reasons[c]})` : ''}`).join(' ')}`,
  ];
  const ofParts = (p: Parts) => {
    const line = (vs: Value[]) =>
      CODES.map((c) => {
        const v = vs.find((x) => x.code === c);
        return v ? `${String(v.value)}${v.reason ? `(${v.reason})` : ''}` : 'undefined';
      }).join(' ');
    return [...p.rows.map((r) => `${r.key.name}: ${line(r.values)}`), `total: ${line(p.totals)}`];
  };

  it('RPT-14: one row per person, the rows and totals of the breakdown by PEOPLE', async () => {
    const asked = { columns: ['person', ...CODES], sort: { key: 'person', dir: 'ASC' } };
    for (const who of ['admin', 'north']) {
      const r = await run('RPT-14', asked, who);
      expect(r.subject).toBe('PERSON');
      const p = await parts({ by: 'PEOPLE', sort: { by: 'NAME', dir: 'ASC' } }, who);
      expect(ofReport(r, 'person'), who).toEqual(ofParts(p));
      expect([r.pagination.total, r.hiddenPeople ?? false], who).toEqual([p.pagination.total, p.hiddenPeople ?? false]);
    }
    // ordered by a figure as the breakdown orders by its value
    const r = await run('RPT-14', { columns: ['person', ...CODES], sort: { key: 'completed_visits', dir: 'DESC' } });
    const p = await parts({ by: 'PEOPLE', sort: { by: 'VALUE', code: 'completed_visits', dir: 'DESC' } });
    expect(r.rows.map((x) => (x.cells.person as { name: string }).name)).toEqual(p.rows.map((x) => x.key.name));
  });

  it('RPT-14 for one person: the row of that person and nobody else, and the totals are it (P11-B214)', async () => {
    const asked = { columns: ['person', ...CODES], sort: { key: 'person', dir: 'ASC' } };
    for (const who of ['admin', 'north', 'filer']) {
      const all = await run('RPT-14', asked, who);
      expect(all.rows.length, who).toBeGreaterThan(1);
      for (const row of all.rows) {
        const { id, name } = row.cells.person as { id: string; name: string };
        const r = await run('RPT-14', { ...asked, filters: { userId: id } }, who);
        expect(r.rows, `${who} ${name}`).toEqual([row]);
        expect(r.pagination.total).toBe(1);
        // the figures of one person are those of their row
        for (const c of CODES) expect(r.totals.cells[c], `${who} ${name} ${c}`).toEqual(row.cells[c]);
        if (who !== 'filer') continue;
        const body = { ...asked, filters: { period: WEEK, userId: id } } as object;
        const file = await reportFile(h, { tenantId: org.tenantId, userId: ids.filer! }, 'RPT-14', body, 5);
        expect(file.rows.map((x) => x.cells)).toEqual([row.cells]);
        expect(file.totals.cells).toMatchObject(Object.fromEntries(CODES.map((c) => [c, row.cells[c]])));
      }
    }
    // together with the other filters of the report: both must hold
    const all = await run('RPT-14', asked);
    const planned = (x: Line) => Number(x.cells.planned_visits);
    const most = all.rows.reduce((a, b) => (planned(b) > planned(a) ? b : a));
    const userId = (most.cells.person as { id: string }).id;
    const keys = async (body: { filters?: object; [k: string]: unknown }) =>
      (await run('RPT-14', { ...asked, ...body, filters: { userId, ...body.filters } })).rows.map((x) => x.key);
    expect(planned(most)).toBeGreaterThan(0);
    expect(await keys({ filters: { min_planned: planned(most) } })).toEqual([most.key]);
    expect(await keys({ filters: { min_planned: planned(most) + 1 } })).toEqual([]);
    expect(await keys({ q: (most.cells.person as { name: string }).name })).toEqual([most.key]);
    expect(await keys({ q: 'nobody has this name' })).toEqual([]);
  });

  it('RPT-14: a saved view keeps the person, and is closed to whoever may not see them (P11-B214)', async () => {
    const api = (who: string, path: string, body: object) =>
      h
        .http()
        .post(`/api/v1${path}`)
        .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const inside = (await run('RPT-14', {}, 'north')).rows;
    const hidden = (await run('RPT-14')).rows.find((x) => !inside.some((y) => y.key === x.key))!;
    for (const [row, open] of [
      [inside[0]!, true],
      [hidden, false],
    ] as const) {
      const { id, name } = row.cells.person as { id: string; name: string };
      const saved = await api('admin', '/reports/views', {
        view: {
          source: 'STANDARD',
          name: `View of ${name}`,
          report: 'RPT-14',
          query: { filters: { period: WEEK, userId: id } },
        },
        share: { visibility: 'SHARED', roleIds: [] },
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      const view = saved.body.data as { id: string };
      const kept = await h.http().get(`/api/v1/reports/views/${view.id}`).set(s.admin!.headers);
      expect((kept.body.data as { query: { filters: object } }).query.filters).toMatchObject({ userId: id });
      const seen = async (who: string) => {
        const r = await api(who, `/reports/views/${view.id}/run`, { pageSize: 100 });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        const x = r.body.data as { restricted: boolean; report: Run | null };
        return [x.restricted, x.report?.rows.map((y) => y.key) ?? null];
      };
      expect(await seen('admin')).toEqual([false, [row.key]]);
      expect(await seen('north'), name).toEqual(open ? [false, [row.key]] : [true, null]);
    }
  });

  it('RPT-14: a person outside the scope answers like one who does not exist', async () => {
    const T = await seedTestTenant(h, 'RPFP');
    const other = (await h.owner.user.findFirstOrThrow({ where: { tenantId: T.tenantId } })).id;
    const inside = new Set((await run('RPT-14', {}, 'north')).rows.map((x) => x.key));
    const hidden = (await run('RPT-14')).rows.find((x) => !inside.has(x.key))!;
    const unknown = '00000000-0000-4000-8000-000000000001';
    const answers = [];
    for (const userId of [(hidden.cells.person as { id: string }).id, other, unknown]) {
      const r = await post('RPT-14', { filters: { userId } }, 'north');
      expect(r.status).toBe(404);
      answers.push((r.body as { error: { code: string; message: string } }).error);
    }
    const said = answers.map(({ code, message }) => `${code} ${message}`);
    expect(new Set(said).size).toBe(1);
  });

  it('RPT-16: child nodes with their level; with a chosen node the totals are its own figures and name it', async () => {
    const top = await run('RPT-16', { columns: ['node', ...CODES] });
    expect(top.subject).toBe('NODE');
    expect(ofReport(top, 'node')).toEqual(ofParts(await parts({ by: 'CHILD_NODES', tree: 'ORG_REPORTING' })));
    const root = await run('RPT-16', { columns: ['node', 'people', ...CODES], filters: { nodeId: org.f.nodes.root } });
    const p = await parts({ by: 'CHILD_NODES', subject: { kind: 'NODE', id: org.f.nodes.root } });
    expect(ofReport(root, 'node')).toEqual(ofParts(p));
    expect(root.totals.cells.node).toMatchObject({ id: org.f.nodes.root, name: 'Root' });
    expect((root.rows[0]!.cells.node as { level: { code: string } }).level.code).toBeTruthy();
    // people of a node: those placed below it today, as far as the caller sees them
    const north = root.rows.find((x) => (x.cells.node as { name: string }).name === 'North')!;
    const placed = await h.owner.nodeUserAssignment.findMany({
      where: {
        tenantId: org.tenantId,
        nodeId: org.f.nodes.north,
        treeKey: 'ORG_REPORTING',
        isPrimary: true,
        effectiveTo: null,
      },
      select: { userId: true },
    });
    expect(north.cells.people).toBe(String(new Set(placed.map((x) => x.userId)).size));
  });

  it('RPT-17: territory nodes, Coverage % by the territory of the customer', async () => {
    const r = await run('RPT-17', { columns: ['node', 'customers', 'coverage_pct', 'completed_visits'] });
    const p = await parts({ by: 'CHILD_NODES', tree: 'TERRITORY', codes: ['coverage_pct', 'completed_visits'] });
    expect(
      r.rows.map((x) => [(x.cells.node as { name: string }).name, x.cells.coverage_pct, x.cells.completed_visits]),
    ).toEqual(p.rows.map((x) => [x.key.name, x.values[0]!.value, x.values[1]!.value]));
    expect(r.rows.every((x) => x.cells.customers !== null)).toBe(true);
  });

  it('a file of figures follows the scope of the export key: the rows and the totals', async () => {
    const input: object = {
      filters: { period: WEEK },
      columns: ['person', ...CODES],
      sort: { key: 'person', dir: 'ASC' },
    };
    const screen = await run(
      'RPT-14',
      { columns: ['person', ...CODES], sort: { key: 'person', dir: 'ASC' } },
      'exporter',
    );
    const file = await reportFile(h, { tenantId: org.tenantId, userId: ids.exporter! }, 'RPT-14', input, 2);
    const north = await parts({ by: 'PEOPLE', sort: { by: 'NAME', dir: 'ASC' } }, 'north');
    expect(file.rows.map((x) => (x.cells.person as { name: string }).name)).toEqual(north.rows.map((x) => x.key.name));
    expect(screen.rows.length).toBeGreaterThan(file.rows.length);
    // the totals line of the file is the one North's own breakdown has (a figure it has no total of stays empty)
    const of = (c: string) => north.totals.find((v) => v.code === c);
    expect(CODES.map((c) => [file.totals.cells[c] ?? null, file.totals.reasons?.[c] ?? null])).toEqual(
      CODES.map((c) => [of(c)?.value ?? null, of(c)?.reason ?? null]),
    );
  });

  /** The figures of one subject as /kpis/values answers them to the same caller, as a line like `ofReport` */
  const valuesOf = async (subject: object | null, who = 'admin', codes = CODES) => {
    const r = await h
      .http()
      .post('/api/v1/kpis/values')
      .set(s[who]!.headers)
      .send({ codes, period: WEEK, ...(subject ? { subject } : {}) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const items = (r.body.data as { items: Value[] }).items;
    return codes
      .map((c) => {
        const v = items.find((x) => x.code === c);
        return v ? `${String(v.value)}${v.reason ? `(${v.reason})` : ''}` : 'undefined';
      })
      .join(' ');
  };
  const nodeName = (x: { cells: Record<string, Cell> }) => (x.cells.node as { name: string }).name;
  const lineOf = (x: Line) =>
    CODES.map((c) => `${shown(x.cells[c])}${x.reasons?.[c] ? `(${x.reasons[c]})` : ''}`).join(' ');
  const node = (id: string) => ({ kind: 'NODE', id });
  const idOf = (x: { cells: Record<string, Cell> }) => (x.cells.node as { id: string }).id;
  /**
   * Nodes of these levels in tree order, written here apart from the server: depth first from the top, children by
   * name. `under`: strict descendants of that node only; `depth`: at most so many steps below `under`'s own top node.
   */
  const inTreeOrder = async (
    tree: 'ORG_REPORTING' | 'TERRITORY',
    keys: string[],
    o: { under?: string; within?: { top: string; depth: number } } = {},
  ) => {
    const { tenantId } = org;
    const nodes = await h.owner.hierarchyNode.findMany({
      where: { tenantId, treeKey: tree, deletedAt: null },
      select: { id: true, name: true, parentId: true, levelId: true },
    });
    const level = new Map(
      (await h.owner.hierarchyLevel.findMany({ where: { tenantId, treeKey: tree } })).map((l) => [l.id, l.key]),
    );
    const out: string[] = [];
    const walk = (parent: string | null, above: string[]) => {
      const kids = nodes
        .filter((n) => n.parentId === parent)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
      for (const n of kids) {
        const path = [...above, n.id];
        const below = o.under ? path.indexOf(o.under) >= 0 && n.id !== o.under : true;
        const near = o.within
          ? path.indexOf(o.within.top) >= 0 && path.length - 1 - path.indexOf(o.within.top) <= o.within.depth
          : true;
        if (below && near && keys.includes(level.get(n.levelId)!)) out.push(n.name);
        walk(n.id, path);
      }
    };
    walk(null, []);
    return out;
  };

  describe('RPT-14 smallest number of planned visits (§4.2c)', () => {
    const asked = { columns: ['person', ...CODES], sort: { key: 'person', dir: 'ASC' } };
    /** People by the breakdown, with their planned visits: the expected rows come from it, not from the report */
    const planned = async (who = 'admin') =>
      (await parts({ by: 'PEOPLE', sort: { by: 'NAME', dir: 'ASC' } }, who)).rows.map((r) => {
        const v = r.values.find((x) => x.code === 'planned_visits')!;
        return { name: r.key.name, planned: v.value, reason: v.reason ?? null };
      });
    const names = (r: { rows: { cells: Record<string, unknown> }[] }) =>
      r.rows.map((x) => (x.cells.person as { name: string }).name);
    const kept = (all: Awaited<ReturnType<typeof planned>>, min: number) =>
      all.filter((x) => x.planned !== null && Number(x.planned) >= min).map((x) => x.name);
    const file = (filters: object, who = 'filer', batch = 2) =>
      reportFile(
        h,
        { tenantId: org.tenantId, userId: ids[who]! },
        'RPT-14',
        {
          ...asked,
          filters: { period: WEEK, ...filters },
        } as object,
        batch,
      );

    it('a row below it is no row: not in the list, the order or the count; the totals stay those of the subject', async () => {
      const all = await planned();
      const counts = [...new Set(all.flatMap((x) => (x.planned === null ? [] : [Number(x.planned)])))].sort(
        (a, b) => a - b,
      );
      expect(counts.length, JSON.stringify(all)).toBeGreaterThan(1);
      const whole = await run('RPT-14', asked);
      for (const min of [0, counts[1]!, counts.at(-1)!, counts.at(-1)! + 1]) {
        const r = await run('RPT-14', { ...asked, filters: { min_planned: min } });
        expect(names(r), `min ${min}`).toEqual(kept(all, min));
        expect(r.pagination.total, `min ${min}`).toBe(kept(all, min).length);
        expect(lineOf(r.totals), `min ${min}`).toBe(lineOf(whole.totals));
        // the tiles are the figures of everybody, and the answer says so
        expect([whole.tilesIgnore, r.tilesIgnore], `min ${min}`).toEqual([undefined, ['min_planned']]);
        // people left out by the limit are not hidden people, and no row is missing for want of a value
        expect([r.hiddenPeople ?? false, r.incomplete], `min ${min}`).toEqual([whole.hiddenPeople ?? false, undefined]);
      }
      // the order by a figure goes over the rows that are left
      const min = counts[1]!;
      const byValue = { columns: ['person', 'completed_visits'], sort: { key: 'completed_visits', dir: 'DESC' } };
      const r = await run('RPT-14', { ...byValue, filters: { min_planned: min } });
      const left = new Set(kept(all, min));
      const order = (await parts({ by: 'PEOPLE', sort: { by: 'VALUE', code: 'completed_visits', dir: 'DESC' } })).rows
        .map((x) => x.key.name)
        .filter((n) => left.has(n));
      expect(names(r)).toEqual(order);
    });

    it('the file has the same rows and totals, also when read one row at a time', async () => {
      const all = await planned('filer');
      const counts = all.flatMap((x) => (x.planned === null ? [] : [Number(x.planned)]));
      for (const min of [Math.min(...counts) + 1, Math.max(...counts)]) {
        const screen = await run('RPT-14', { ...asked, filters: { min_planned: min } }, 'filer');
        expect(names(screen), `min ${min}`).toEqual(kept(all, min));
        const f = await file({ min_planned: min }, 'filer', 1);
        expect(names(f), `min ${min}`).toEqual(names(screen));
        expect(lineOf(f.totals as Line), `min ${min}`).toBe(lineOf(screen.totals));
        expect(f.totals.incomplete ?? undefined).toBeUndefined();
      }
    });

    it('a row left out because its value is still being calculated: the answer and the file say BUILDING', async () => {
      // somebody placed in North from Thursday on, beside the people of the week
      const late = await h.owner.user.create({
        data: {
          tenantId: org.tenantId,
          employeeCode: 'RPF-LATE',
          name: 'Late joiner',
          mobile: '9000007845',
          status: 'ACTIVE',
          createdAt: new Date('2026-01-01T06:00:00Z'),
        },
      });
      await h.owner.nodeUserAssignment.create({
        data: {
          tenantId: org.tenantId,
          treeKey: 'ORG_REPORTING',
          nodeId: org.f.nodes.north,
          userId: late.id,
          isPrimary: true,
          effectiveFrom: new Date('2027-01-07T00:00:00.000Z'),
        },
      });
      const v = await h.owner.kpiVersion.findFirstOrThrow({
        where: { tenantId: org.tenantId },
        orderBy: { createdAt: 'asc' },
      });
      const tenant = await h.owner.tenant.findUniqueOrThrow({
        where: { id: org.tenantId },
        select: { createdAt: true },
      });
      await h.owner.tenant.update({
        where: { id: org.tenantId },
        data: { createdAt: new Date('2026-01-01T06:00:00Z') },
      });
      // upgraded on Thursday 7 January: the days before Wednesday are filled later (as phase11-reports-figures)
      await h.owner.kpiVersion.update({
        where: { id: v.id },
        data: {
          createdAt: new Date('2027-01-07T06:00:00Z'),
          definition: { ...(v.definition as object), release: 'phase-11' },
        },
      });
      try {
        const all = await planned('filer');
        // the expected answer comes from the breakdown: who is empty, and why
        const empty = all.filter((x) => x.planned === null);
        expect(empty.length, JSON.stringify(all)).toBeGreaterThan(0);
        expect(new Set(empty.map((x) => x.reason)), JSON.stringify(all)).toEqual(new Set(['BUILDING']));
        const whole = await run('RPT-14', asked, 'filer');
        for (const min of [0, 1]) {
          const r = await run('RPT-14', { ...asked, filters: { min_planned: min } }, 'filer');
          expect([names(r), r.incomplete], `min ${min}`).toEqual([kept(all, min), 'BUILDING']);
          for (const x of empty) expect(names(r), x.name).not.toContain(x.name);
          expect(lineOf(r.totals), `min ${min}`).toBe(lineOf(whole.totals));
          const f = await file({ min_planned: min });
          expect([names(f), f.totals.incomplete], `file, min ${min}`).toEqual([kept(all, min), 'BUILDING']);
        }
        // without the limit no row is left out, so nothing is said about missing rows
        expect(whole.incomplete).toBeUndefined();
      } finally {
        await h.owner.kpiVersion.update({
          where: { id: v.id },
          data: { createdAt: v.createdAt, definition: v.definition as object },
        });
        await h.owner.tenant.update({ where: { id: org.tenantId }, data: { createdAt: tenant.createdAt } });
        await h.owner.nodeUserAssignment.deleteMany({ where: { tenantId: org.tenantId, userId: late.id } });
      }
    });

    it('a whole number from 0; refused to whoever may not read the planned visits', async () => {
      for (const min of [1.5, -1]) {
        const r = await post('RPT-14', { ...asked, filters: { min_planned: min } });
        expect(r.status, JSON.stringify(r.body)).toBe(400);
        expect(r.body.error.details, String(min)).toEqual([expect.objectContaining({ path: 'filters.min_planned' })]);
      }
      // without plan.record.view the column of planned visits is closed: the filter is refused, never ignored
      const north = await post(
        'RPT-14',
        // sorted by a column North may see: the default order is by a figure that needs plan.record.view too
        { columns: ['person'], sort: { key: 'person', dir: 'ASC' }, filters: { min_planned: 1 } },
        'north',
      );
      expect(north.status, JSON.stringify(north.body)).toBe(403);
      expect(north.body.error.details).toMatchObject({ reason: 'FIELD_NOT_ALLOWED', field: 'planned_visits' });
    });
  });

  describe('RPT-16 and RPT-17 level (§4.2c)', () => {
    const asked = (filters: object, columns = ['node', ...CODES]) => ({ columns, filters });
    /** Every row has the figures /kpis/values gives its node, for the same caller */
    const ownFigures = async (r: Run, who = 'admin', codes = CODES) => {
      for (const x of r.rows)
        expect(
          codes.map((c) => `${shown(x.cells[c])}${x.reasons?.[c] ? `(${x.reasons[c]})` : ''}`).join(' '),
          nodeName(x),
        ).toBe(await valuesOf(node(idOf(x)), who, codes));
    };

    it('RPT-16: every node of the levels below the chosen node, in tree order, each with its own figures', async () => {
      const [head, region, area] = levels.ORG_REPORTING as [string, string, string];
      const r = await run('RPT-16', asked({ nodeId: org.f.nodes.root, level: [head, region, area] }));
      const expected = await inTreeOrder('ORG_REPORTING', [head, region, area], { under: org.f.nodes.root });
      // without the chosen node itself; North before the node below it, then South
      expect(r.rows.map(nodeName)).toEqual(expected);
      expect(expected.indexOf('NorthEast')).toBe(expected.indexOf('North') + 1);
      expect(expected.indexOf('South')).toBeGreaterThan(expected.indexOf('NorthEast'));
      await ownFigures(r);
      const ne = r.rows.find((x) => nodeName(x) === 'NorthEast')!;
      expect((ne.cells.node as { level: { code: string } }).level.code).toBe(area);
      // nothing is added up: the totals are Root's own figures, and they name Root
      expect(lineOf(r.totals)).toBe(await valuesOf(node(org.f.nodes.root)));
      expect(r.totals.cells.node).toMatchObject({ id: org.f.nodes.root });
      // the organization: nodes of the level wherever they are, the totals are the organization's
      const top = await run('RPT-16', asked({ level: [region] }));
      expect(top.rows.map(nodeName)).toEqual(await inTreeOrder('ORG_REPORTING', [region]));
      expect(lineOf(top.totals)).toBe(await valuesOf(null));
      // the reverse order, and the same rows in a file read one row at a time
      const both = { nodeId: org.f.nodes.root, level: [region, area] };
      const desc = await run('RPT-16', { ...asked(both), sort: { key: 'node', dir: 'DESC' } });
      expect(desc.rows.map(nodeName)).toEqual(
        [...(await inTreeOrder('ORG_REPORTING', [region, area], { under: org.f.nodes.root }))].reverse(),
      );
      const f = await reportFile(
        h,
        { tenantId: org.tenantId, userId: ids.filer! },
        'RPT-16',
        { ...asked({ period: WEEK, ...both }), sort: { key: 'node', dir: 'DESC' } } as object,
        1,
      );
      expect(f.rows.map((x) => [nodeName(x as Line), lineOf(x as Line)])).toEqual(
        desc.rows.map((x) => [nodeName(x), lineOf(x)]),
      );
    });

    it('RPT-16: only nodes the caller may open, within the depth of the scope', async () => {
      const [, region, area] = levels.ORG_REPORTING as [string, string, string];
      // North's own people: North itself and what lies below it, without choosing a node
      const north = await run('RPT-16', asked({ level: [region, area] }), 'north');
      expect(north.rows.map(nodeName)).toEqual(
        await inTreeOrder('ORG_REPORTING', [region, area], { within: { top: org.f.nodes.north, depth: 99 } }),
      );
      expect(north.rows.map(nodeName)).toEqual(['North', 'NorthEast']);
      await ownFigures(north, 'north');
      // and their children as before, without levels
      const kids = await run('RPT-16', asked({}), 'north');
      expect(kids.rows.map(nodeName)).toEqual(['NorthEast']);
      // depth 1 below Root: never the nodes two steps down
      const shallow = await run('RPT-16', asked({ level: [region, area] }), 'shallow');
      const near = await inTreeOrder('ORG_REPORTING', [region, area], { within: { top: org.f.nodes.root, depth: 1 } });
      expect(shallow.rows.map(nodeName)).toEqual(near);
      expect(near).not.toContain('NorthEast');
      await ownFigures(shallow, 'shallow');
    });

    it('a level of the other tree or of another organization: 400', async () => {
      const other = levels.TERRITORY.filter((k) => !levels.ORG_REPORTING.includes(k));
      const ownTerritory = levels.ORG_REPORTING.filter((k) => !levels.TERRITORY.includes(k));
      const T = await seedTestTenant(h, 'RPFL');
      const foreign = 'RPFL_ONLY_LEVEL';
      await h.owner.hierarchyLevel.create({
        data: { tenantId: T.tenantId, treeKey: 'ORG_REPORTING', levelOrder: 9, key: foreign, labels: { en: foreign } },
      });
      const cases: [string, string][] = [
        ...other.map((k): [string, string] => ['RPT-16', k]),
        ...ownTerritory.map((k): [string, string] => ['RPT-17', k]),
        ['RPT-16', foreign],
        ['RPT-17', foreign],
      ];
      expect(cases.length).toBeGreaterThan(2);
      for (const [code, key] of cases) {
        const r = await post(code, asked({ level: [key] }, ['node']));
        expect(r.status, `${code} ${key}`).toBe(400);
        expect(r.body.error.details, `${code} ${key}`).toEqual([
          expect.objectContaining({ path: 'filters.level', code: 'NOT_IN_LIST' }),
        ]);
      }
    });

    it('RPT-17: territory levels, in the file as on the screen', async () => {
      const [country, state] = levels.TERRITORY as [string, string];
      const codes = ['coverage_pct', 'completed_visits'];
      const columns = ['node', ...codes];
      const r = await run('RPT-17', asked({ level: [country, state] }, columns));
      const expected = await inTreeOrder('TERRITORY', [country, state]);
      expect(r.rows.map(nodeName)).toEqual(expected);
      expect(expected).toEqual(expect.arrayContaining(['Area', 'T1', 'T2']));
      await ownFigures(r, 'admin', codes);
      const f = await reportFile(
        h,
        { tenantId: org.tenantId, userId: ids.filer! },
        'RPT-17',
        { columns, filters: { period: WEEK, level: [country, state] }, sort: { key: 'node', dir: 'ASC' } } as object,
        1,
      );
      expect(f.rows.map((x) => [nodeName(x as Line), ...codes.map((c) => x.cells[c] ?? null)])).toEqual(
        r.rows.map((x) => [nodeName(x), ...codes.map((c) => x.cells[c] ?? null)]),
      );
    });
  });

  describe('RPT-17 due and covered (§4.2c)', () => {
    const columns = ['node', 'due', 'covered', 'coverage_pct'];

    it('the two sides of Coverage %, of the same figure: covered ÷ due is the percentage beside them', async () => {
      const r = await run('RPT-17', { columns, filters: { territoryNodeId: org.f.nodes.area } });
      const p = await parts({ by: 'CHILD_NODES', subject: node(org.f.nodes.area), codes: ['coverage_pct'] });
      const side = (v: Value | undefined) => [v?.denominator ?? null, v?.numerator ?? null, v?.value ?? null];
      expect(r.rows.map((x) => [nodeName(x), x.cells.due, x.cells.covered, x.cells.coverage_pct])).toEqual(
        p.rows.map((x) => [x.key.name, ...side(x.values[0])]),
      );
      expect([r.totals.cells.due, r.totals.cells.covered, r.totals.cells.coverage_pct]).toEqual(side(p.totals[0]));
      let some = false;
      for (const x of [...r.rows, r.totals]) {
        const num = (c: Cell | undefined) => (typeof c === 'string' ? Number(c) : null);
        const [due, covered, pct] = [num(x.cells.due), num(x.cells.covered), num(x.cells.coverage_pct)];
        if (pct === null || due === null || covered === null) continue;
        some = true;
        expect(Math.abs((100 * covered) / due - pct), JSON.stringify(x.cells)).toBeLessThan(0.01);
      }
      expect(some).toBe(true);
      // the same in the file
      const f = await reportFile(
        h,
        { tenantId: org.tenantId, userId: ids.filer! },
        'RPT-17',
        {
          columns,
          filters: { period: WEEK, territoryNodeId: org.f.nodes.area },
          sort: { key: 'node', dir: 'ASC' },
        } as object,
        1,
      );
      expect(f.rows.map((x) => columns.slice(1).map((c) => x.cells[c] ?? null))).toEqual(
        r.rows.map((x) => columns.slice(1).map((c) => x.cells[c] ?? null)),
      );
      expect(columns.slice(1).map((c) => f.totals.cells[c] ?? null)).toEqual(
        columns.slice(1).map((c) => r.totals.cells[c] ?? null),
      );
    });

    it('never a column to sort by', async () => {
      const r = await post('RPT-17', { columns, sort: { key: 'due', dir: 'ASC' } });
      expect(r.status).toBe(400);
      expect(r.body.error.details).toEqual([expect.objectContaining({ path: 'sort.key' })]);
    });
  });

  it('a search finds nobody outside the scope: the rows come from the breakdown of the caller (review of c47bf95)', async () => {
    const c = await h.owner.user.findUniqueOrThrow({ where: { id: org.f.users.C } });
    // North may not see the planned visits, and the default order is by a figure that needs them
    const byName = { columns: ['person'], sort: { key: 'person', dir: 'ASC' } };
    const named = (r: { rows: { cells: Record<string, Cell> }[] }) =>
      r.rows.map((x) => (x.cells.person as { name: string }).name);
    expect(named(await run('RPT-14', { ...byName, q: c.name }))).toContain(c.name);
    // C belongs to South: north sees neither the row nor, in a file, anything of it
    expect(named(await run('RPT-14', { ...byName, q: c.name }, 'north'))).toEqual([]);
    expect(named(await run('RPT-16', { columns: ['node'], q: 'South' }, 'north'))).toEqual([]);
    const file = await reportFile(
      h,
      { tenantId: org.tenantId, userId: ids.exporter! },
      'RPT-14',
      {
        filters: { period: WEEK },
        ...byName,
        q: c.name,
      } as object,
      25,
    );
    expect(file.rows).toEqual([]);
    // a NUL character is a wrong request, never a failing statement
    const nul = await post('RPT-14', { columns: ['person'], q: 'a\u0000b' });
    expect(nul.status, JSON.stringify(nul.body)).toBe(400);
  });

  describe('§4.1 a report of nodes needs a scope that opens nodes of its tree', () => {
    const NODE_REPORTS = { 'RPT-16': 'ORG_REPORTING', 'RPT-17': 'TERRITORY' } as const;
    const PICKER = { 'RPT-16': 'NODE', 'RPT-17': 'TERRITORY_NODE' } as const;
    /** What the caller gets of the report: listed, its definition, a run, a file and the options of its filters */
    const ways = async (code: keyof typeof NODE_REPORTS, who: string) => {
      const http = h.http();
      const listed = (await http.get('/api/v1/reports').set(s[who]!.headers)).body.data.reports.some(
        (r: { code: string }) => r.code === code,
      );
      const def = await h.http().get(`/api/v1/reports/${code}`).set(s[who]!.headers);
      const ran = await post(code, { columns: ['node', 'completed_visits'] }, who);
      const options = await h
        .http()
        .get('/api/v1/insights/filter-options')
        .query({ for: 'REPORT', key: code, kind: PICKER[code], pageSize: '50' })
        .set(s[who]!.headers);
      const file = await reportFile(
        h,
        { tenantId: org.tenantId, userId: ids[who]! },
        code,
        {
          filters: { period: WEEK },
          columns: ['node', 'completed_visits'],
        } as object,
        25,
      ).then(
        () => 'file',
        (e: { code?: string; details?: unknown }) => `${e.code} ${JSON.stringify(e.details)}`,
      );
      return { listed, def: def.status, ran: ran.status, options: options.status, file, body: ran.body };
    };
    const shut = (tree: string) => ({
      listed: false,
      def: 403,
      ran: 403,
      options: 403,
      file: `FORBIDDEN ${JSON.stringify({ tree })}`,
    });
    const open = { listed: true, def: 200, ran: 200, options: 200, file: 'file' };

    it('a scope of one tree opens the report of that tree only; the refusal names the tree', async () => {
      for (const [who, opens] of [
        ['territorial', 'RPT-17'],
        ['lined', 'RPT-16'],
      ] as const)
        for (const code of ['RPT-16', 'RPT-17'] as const) {
          const { body, ...got } = await ways(code, who);
          expect(got, `${who} ${code}`).toEqual(code === opens ? open : shut(NODE_REPORTS[code]));
          if (code !== opens)
            expect(body.error, who).toMatchObject({ code: 'FORBIDDEN', details: { tree: NODE_REPORTS[code] } });
        }
    });

    it('one role of each tree with the same keys: the broader grant counts, and the figures agree', async () => {
      // authz keeps the broadest grant of a key (TERRITORY_SUBTREE before REPORTING_SUBTREE)
      const { body: _b, ...line } = await ways('RPT-16', 'twofold');
      expect(line).toEqual(shut('ORG_REPORTING'));
      const { body: _c, ...territory } = await ways('RPT-17', 'twofold');
      expect(territory).toEqual(open);
      const r = await run('RPT-17', { columns: ['node', 'completed_visits'] }, 'twofold');
      const p = await parts(
        { by: 'CHILD_NODES', subject: node(org.f.nodes.area), codes: ['completed_visits'] },
        'twofold',
      );
      expect(r.rows.map((x) => [(x.cells.node as { name: string }).name, x.cells.completed_visits])).toEqual(
        p.rows.map((x) => [x.key.name, x.values[0]!.value]),
      );
      expect(r.rows.length).toBeGreaterThan(0);
      // the breakdown of the reporting tree refuses them as well: the report says what the figures say
      const b = await h
        .http()
        .post('/api/v1/kpis/breakdown')
        .set(s.twofold!.headers)
        .send({ codes: ['completed_visits'], period: WEEK, by: 'CHILD_NODES', nodeId: org.f.nodes.north });
      expect(b.status, JSON.stringify(b.body)).not.toBe(200);
    });
  });

  it('another organization sees none of it', async () => {
    const T = await seedTestTenant(h, 'RPFF');
    s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const r = await run('RPT-14', { columns: ['person', 'planned_visits'] }, 'foreign');
    expect(r.rows.map((x) => (x.cells.person as { id: string }).id)).not.toContain(org.f.users.A);
    expect((await post('RPT-16', { filters: { nodeId: org.f.nodes.north } }, 'foreign')).status).toBe(404);
  });
});
