import { vi } from 'vitest';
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

  it('a level names nodes only; a search finds a subject by name', async () => {
    const { levelId } = await h.owner.hierarchyNode.findUniqueOrThrow({ where: { id: o.f.nodes.north } });
    const level = await h.owner.hierarchyLevel.findUniqueOrThrow({ where: { id: levelId } });
    const r = await run({ filters: { level: [level.key] } });
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.every((x) => (x.cells.subject as Subject).kind === 'NODE')).toBe(true);
    const found = await run({ q: 'Nort' });
    expect(new Set(found.rows.map((x) => (x.cells.subject as Subject).name))).toEqual(new Set(['North']));
  });

  it('the scope of the caller: a viewer of North sees North and its people, with their values', async () => {
    const r = await run({}, 'north');
    const names = new Set(r.rows.map((x) => (x.cells.subject as Subject).name));
    expect(names.has('North')).toBe(true);
    expect(names.has('South')).toBe(false);
    await sameAsRoute(r, 'north');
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
    const bad = await post({ filters: { period: { from: FIX.from, to: FIX.days[2] } } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('filters.period');
    // a month without targets: no rows
    expect((await run({ filters: { period: { from: '2027-02-01', to: '2027-02-28' } } })).rows).toEqual([]);
    const T = await seedTestTenant(h, 'RPTTF');
    s.foreign = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    expect((await run({}, 'foreign')).rows).toEqual([]);
    expect((await post({ filters: { nodeId: o.f.nodes.north } }, 'foreign')).status).toBe(404);
  });
});
