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
  hiddenPeople?: true;
};
type Value = { code: string; value: string | null; reason?: string };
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
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, f, v);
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

  it('another organization sees none of it', async () => {
    const T = await seedTestTenant(h, 'RPFF');
    s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const r = await run('RPT-14', { columns: ['person', 'planned_visits'] }, 'foreign');
    expect(r.rows.map((x) => (x.cells.person as { id: string }).id)).not.toContain(org.f.users.A);
    expect((await post('RPT-16', { filters: { nodeId: org.f.nodes.north } }, 'foreign')).status).toBe(404);
  });
});
