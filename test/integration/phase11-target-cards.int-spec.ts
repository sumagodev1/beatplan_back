import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixTargets, addFixViewer, FIX, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Line = {
  typeCode: string;
  target: number | null;
  actual: number | null;
  gap: number | null;
  achievementPct: number | null;
  reason?: string;
  hiddenPeople?: true;
  direction?: string;
  level?: string;
};
type Achievement = {
  of: { kind: string; id?: string; name?: string };
  periodKind: string;
  from: string;
  to: string;
  closed: boolean;
  count?: number;
  items: Line[];
};
type Trend = { of: Achievement['of']; type: { code: string } | null; points: (Line & { from: string; to: string })[] };
type Card = { id: string; widget: string; usesPeriod: boolean; usesFilters: string[] };

const WEB = 'portal.org.access';
const TEAM = 'dashboard.team.view';
const TARGET = 'target.record.view';
const WORK = ['visit.record.view', 'plan.record.view'];
const GPS = 'gps.timeline.view';
const WEEK = { from: FIX.from, to: FIX.to };

/**
 * The cards target_achievement and target_trend (PHASE11_CONTRACT §3.2, §3.3). Reporting tree: Root > Region > Team T, Team
 * U; Root > Other. Territory tree: Area > TerrEast, TerrWest. Tina (Team T, TerrEast), Uma (Team U, TerrEast), Omar (Other,
 * TerrWest), Gone (Team T until Thursday, then Other). Week 4 to 10 January, all work on Tuesday, typed here:
 *   visits: Tina 8 of 10, Uma 12 of 16, Omar 5 of 4, Solo 2 of 3; Region 20 of 30
 *   distance: Tina 30 of 60, Uma 10 of 40, Gone 20; Region of 100
 */
describeDb('Phase 11 — the cards of targets', () => {
  let h: Harness;
  let o: FigureOrg;
  let visits: string;
  let coverage: string;
  const s: Record<string, WebSession | Session> = {};
  const id: Record<string, string> = {};
  const card: Record<string, string> = {};
  const team: Record<string, string> = {};
  const month: Record<string, string> = {};

  const get = (who: string, path: string, q: Record<string, string> = {}) =>
    h.http().get(`/api/v1${path}`).query(q).set(s[who]!.headers);
  const ask = (who: string, key: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1/dashboards/widgets/${card[key]}/data`)
      .set(s[who]!.headers)
      .send({ period: WEEK, ...body });
  const answer = async (who: string, key: string, body: object = {}) => {
    const r = await ask(who, key, body);
    expect(r.status, `${who} ${key} ${JSON.stringify(body)} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data as { filterIgnored: string[]; targetType?: unknown; data: unknown };
  };
  const shown = async (who: string, key: string, body: object = {}) =>
    (await answer(who, key, body)).data as Achievement;
  /** [target, actual, gap, achievement or its reason] of one type */
  const line = (a: Achievement, type: string) => {
    const i = a.items.find((x) => x.typeCode === type);
    return i && [i.target, i.actual, i.gap, i.achievementPct ?? i.reason];
  };
  const route = async (who: string, owner: string) => {
    const q = `periodId=${o.f.periods.week}&periodKind=WEEK&${owner}`;
    const r = await h.http().get(`/api/v1/admin/targets/achievement?${q}`).set(s[who]!.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.items as Line[];
  };
  /** The route has the same lines, without the judgement (its own spec: phase11-achievement-level) */
  const byType = (items: Line[]) =>
    items.map(({ direction: _, level: __, ...i }) => i).sort((a, b) => a.typeCode.localeCompare(b.typeCode));
  const target = async (
    periodId: string,
    node: string,
    typeCode: string,
    value: number,
    shares: { userId?: string; nodeId?: string; value: number }[],
  ) => {
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId: o.tenantId, key: 'target', isPublished: true },
    });
    const t = await h.owner.target.create({
      data: {
        ...{ tenantId: o.tenantId, periodId, workflowVersion: w.version, nodeId: o.n[node]!, typeCode, value },
        ...{ status: 'PUBLISHED', publishedAt: D('2027-01-02') },
      },
    });
    for (const x of shares)
      await h.owner.targetAllocation.create({ data: { tenantId: o.tenantId, targetId: t.id, ...x } });
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'TCA');
    const { tenantId } = o;
    o.n.North = o.f.nodes.north;
    for (const [name, parent] of [
      ['Region', 'Root'],
      ['Team T', 'Region'],
      ['Team U', 'Region'],
      ['Other', 'Root'],
      ['TerrEast', 'Area'],
      ['TerrWest', 'Area'],
    ] as const)
      await o.node(name, parent);
    await o.person('Tina', 'Team T');
    await o.person('Uma', 'Team U');
    await o.person('Omar', 'Other');
    await o.person('Gone', 'Team T', { to: '2027-01-07' });
    await h.owner.nodeUserAssignment.create({
      data: {
        ...{ tenantId, treeKey: 'ORG_REPORTING', nodeId: o.n.Other!, userId: o.p.Gone!, isPrimary: true },
        effectiveFrom: D('2027-01-08'),
      },
    });
    for (const [who, at] of [
      ['Tina', 'TerrEast'],
      ['Uma', 'TerrEast'],
      ['Omar', 'TerrWest'],
    ] as const)
      await o.place(o.p[who]!, at);
    for (const [name, member] of [
      ['Alpha', 'Tina'],
      ['Beta', 'Omar'],
    ] as const) {
      const t = await h.owner.team.create({ data: { tenantId, code: `TM-${name}`, name } });
      team[name] = t.id;
      await h.owner.teamMembership.create({
        data: { tenantId, teamId: t.id, userId: o.p[member]!, effectiveFrom: D('2026-11-01') },
      });
    }

    const sub = 'REPORTING_SUBTREE' as const;
    const at = (name: string): [string, string][] => [['ORG_REPORTING', o.n[name]!]];
    const all = [...FIX_MANAGER_KEYS, 'portal.mobile.access'];
    const viewers: Record<string, Omit<Parameters<typeof addFixViewer>[2], 'name' | 'mobile'>> = {
      head: { places: [], grants: [{ scope: 'ORG', keys: [...all, 'dashboard.org.view'] }] },
      manager: { places: at('Region'), grants: [{ scope: sub, keys: all }] },
      regional: { places: [['TERRITORY', o.n.TerrEast!]], grants: [{ scope: 'TERRITORY_SUBTREE', keys: all }] },
      shallow: { places: at('Region'), grants: [{ scope: sub, depth: 1, keys: all }] },
      // sees everybody's targets, but this dashboard only for the own region; no location data of others
      wide: {
        places: at('Region'),
        grants: [
          { scope: sub, keys: [WEB, TEAM] },
          { scope: 'ORG', keys: [TARGET, ...WORK] },
          { scope: 'OWN', keys: [GPS] },
        ],
      },
      solo: {
        places: at('Other'),
        grants: [
          { scope: sub, keys: [WEB, TEAM] },
          { scope: 'OWN', keys: [TARGET, ...WORK] },
        ],
      },
      // the same without a place: no node to filter
      loose: {
        places: [],
        grants: [
          { scope: sub, keys: [WEB, TEAM] },
          { scope: 'OWN', keys: [TARGET, ...WORK] },
        ],
      },
      blind: { places: at('Region'), grants: [{ scope: sub, keys: [WEB, TEAM, ...WORK] }] },
    };
    for (const [i, [who, v]] of Object.entries(viewers).entries())
      id[who] = await addFixViewer(h, o.f, { name: who, mobile: `900000790${i}`, ...v });
    o.p.solo = id.solo!;

    const types = await h.owner.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } });
    const meta = (x: (typeof types)[number]) => x.metadata as { kpiKey?: string; aggregation?: string };
    visits = types.find((x) => meta(x).kpiKey === 'completed_visits')!.code;
    coverage = types.find((x) => meta(x).aggregation === 'AVG')!.code;
    await h.owner.masterValue.create({
      data: {
        ...{ tenantId, listId: types[0]!.listId, code: 'KM', labels: { en: 'Distance' }, sortOrder: 99 },
        metadata: { kpiKey: 'distance_travelled', unit: 'KM', aggregation: 'SUM' },
      },
    });
    const week = o.f.periods.week;
    const { Tina, Uma, Omar, solo } = o.p;
    await target(week, 'Root', visits, 50, [
      { nodeId: o.n.Region, value: 30 },
      { userId: Tina, value: 10 },
      { userId: Uma, value: 16 },
      { userId: Omar, value: 4 },
      { userId: solo, value: 3 },
    ]);
    await target(week, 'Region', coverage, 85, [
      { userId: Tina, value: 80 },
      { userId: Uma, value: 90 },
    ]);
    await target(week, 'Region', 'KM', 100, [
      { userId: Tina, value: 60 },
      { userId: Uma, value: 40 },
    ]);
    for (const [start, end, value] of [
      ['2026-12-01', '2026-12-31', 40],
      ['2027-01-01', '2027-01-31', 60],
    ] as const) {
      const known = { tenantId, kind: 'MONTH', startDate: D(start) };
      const p =
        (await h.owner.planningPeriod.findFirst({ where: known })) ??
        (await h.owner.planningPeriod.create({ data: { ...known, endDate: D(end) } }));
      month[start] = p.id;
      await target(p.id, 'Region', visits, value, []);
    }
    for (const [key, widget] of [
      ['MANAGER', 'target_achievement'],
      ['REGIONAL', 'target_achievement'],
      ['BUSINESS_HEAD', 'target_achievement'],
      ['BUSINESS_HEAD', 'target_trend'],
    ] as const) {
      const w = await h.owner.dashboardWidget.findFirstOrThrow({
        where: { tenantId, widgetKey: widget, template: { key } },
      });
      card[widget === 'target_trend' ? 'TREND' : key] = w.id;
      const config = widget === 'target_trend' ? { type: visits, months: 3 } : { types: [], periodKind: 'WEEK' };
      await h.owner.dashboardWidget.update({ where: { id: w.id }, data: { config } });
    }
    const m = await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId, key: 'MANAGER' } });
    const own = await h.owner.dashboardWidget.create({
      data: {
        ...{ tenantId, templateId: m.id, widgetKey: 'target_trend', sortOrder: 900 },
        config: { type: visits, months: 3 },
      },
    });
    card.MANAGER_TREND = own.id;

    s.admin = await o.start();
    const DAY = '2027-01-05';
    await o.fact('Tina', 'Team T', '2026-12-10', { completedVisits: 30 });
    await o.fact('Tina', 'Team T', DAY, { completedVisits: 8, distanceKm: 30 });
    await o.fact('Uma', 'Team U', DAY, { completedVisits: 12, distanceKm: 10 });
    await o.fact('Omar', 'Other', DAY, { completedVisits: 5 });
    await o.fact('Gone', 'Team T', DAY, { distanceKm: 20 });
    await o.fact('solo', 'Other', DAY, { completedVisits: 2 });
    for (const [i, who] of Object.keys(viewers).entries())
      s[who] = await webLogin(h, o.f.T.code, `900000790${i}`, DEMO_PASSWORD);
    s.phone = await login(h, o.f.T.code, '9000007901');
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('they are on the default dashboards of whoever holds the key of targets, and only there', async () => {
    const cards = async (who: string, key: string) => {
      const r = await get(who, `/dashboards/${key}`);
      expect(r.status).toBe(200);
      return (r.body.data.widgets as Card[]).filter((w) => w.widget.startsWith('target_'));
    };
    expect((await cards('head', 'BUSINESS_HEAD')).map((w) => w.widget)).toEqual(['target_achievement', 'target_trend']);
    expect((await cards('regional', 'REGIONAL')).map((w) => w.widget)).toEqual(['target_achievement']);
    const mine = await cards('manager', 'MANAGER');
    expect(mine.map((w) => [w.widget, w.usesPeriod])).toEqual([
      ['target_achievement', true],
      ['target_trend', false],
    ]);
    expect(mine[0]!.usesFilters).toEqual(['nodeId', 'territoryNodeId', 'teamId', 'userId']);
    expect(await cards('blind', 'MANAGER')).toEqual([]);
    for (const key of ['MANAGER', 'MANAGER_TREND']) expect((await ask('blind', key)).status).toBe(404);
  });

  it('the module of targets takes them away', async () => {
    const bump = () =>
      h.owner.tenant.update({ where: { id: o.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const off = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: o.tenantId, featureKey: 'targets', enabled: false },
    });
    await bump();
    try {
      for (const key of ['MANAGER', 'MANAGER_TREND']) expect((await ask('manager', key)).status).toBe(404);
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
      await bump();
    }
    await shown('manager', 'MANAGER');
  });

  it('a manager: the target of the own node, as on the achievement route', async () => {
    const a = await shown('manager', 'MANAGER');
    expect(a).toMatchObject({ of: { kind: 'NODE', id: o.n.Region, name: 'Region' }, periodKind: 'WEEK', ...WEEK });
    expect([a.closed, a.count]).toEqual([false, undefined]);
    expect(line(a, visits)).toEqual([30, 20, 10, 66.67]);
    expect(byType(a.items)).toEqual(byType(await route('manager', `nodeId=${o.n.Region}`)));
  });

  it('the organization: the target of the top node', async () => {
    const a = await shown('head', 'BUSINESS_HEAD');
    expect(a.of).toEqual({ kind: 'ORG' });
    expect(line(a, visits)![0]).toBe(50);
    expect(byType(a.items)).toEqual(byType(await route('head', `nodeId=${o.n.Root}`)));
  });

  it('a territory has no target of its own: the sum of its people; percentages are not added', async () => {
    const a = await shown('regional', 'REGIONAL');
    expect([a.of, a.count]).toEqual([{ kind: 'PEOPLE' }, 2]);
    expect(line(a, visits)).toEqual([26, 20, 6, 76.92]);
    expect(line(a, 'KM')).toEqual([100, 40, 60, 40]);
    expect(line(a, coverage)).toEqual([null, null, null, 'NO_BASE']);
    // the head of the organization gets the same for this territory
    const b = await shown('head', 'BUSINESS_HEAD', { territoryNodeId: o.n.TerrEast });
    expect([b.of, b.count, line(b, visits)]).toEqual([{ kind: 'PEOPLE' }, 2, [26, 20, 6, 76.92]]);
  });

  it('filters: a node, a person, a team, two together; one outside the scope is 404', async () => {
    const tina = await shown('manager', 'MANAGER', { userId: o.p.Tina });
    expect([tina.of, line(tina, visits)]).toEqual([{ kind: 'USER', id: o.p.Tina, name: 'Tina' }, [10, 8, 2, 80]]);
    expect(byType(tina.items)).toEqual(byType(await route('manager', `userId=${o.p.Tina}`)));
    const region = await shown('head', 'BUSINESS_HEAD', { nodeId: o.n.Region });
    expect([region.of.kind, line(region, visits)]).toEqual(['NODE', [30, 20, 10, 66.67]]);
    // Team T has no target: no line, never a 0
    expect((await shown('manager', 'MANAGER', { nodeId: o.n['Team T'] })).items).toEqual([]);
    const alpha = await shown('manager', 'MANAGER', { teamId: team.Alpha });
    expect([alpha.of, alpha.count, line(alpha, visits)]).toEqual([{ kind: 'PEOPLE' }, 1, [10, 8, 2, 80]]);
    const both = await shown('head', 'BUSINESS_HEAD', { nodeId: o.n['Team U'], territoryNodeId: o.n.TerrEast });
    expect([both.count, line(both, visits)]).toEqual([1, [16, 12, 4, 75]]);
    const omar = await shown('head', 'BUSINESS_HEAD', { userId: o.p.Omar });
    expect(line(omar, visits)).toEqual([4, 5, -1, 125]);

    const outside = [
      { nodeId: o.n.Other },
      { userId: o.p.Omar },
      { userId: o.p.Gone },
      { teamId: team.Beta },
      { territoryNodeId: o.n.TerrWest },
      { userId: randomUUID() },
    ];
    for (const key of ['MANAGER', 'MANAGER_TREND'])
      for (const filter of outside)
        for (const who of ['manager', 'wide'])
          expect((await ask(who, key, filter)).status, `${who} ${key} ${JSON.stringify(filter)}`).toBe(404);
  });

  it('a wider key of targets does not widen the dashboard, and closed figures say so', async () => {
    const a = await shown('wide', 'MANAGER');
    expect([a.of.id, line(a, visits)]).toEqual([o.n.Region, [30, 20, 10, 66.67]]);
    expect(line(a, 'KM')).toEqual([100, null, null, 'NOT_OPEN']);
    const sum = await shown('wide', 'MANAGER', { teamId: team.Alpha });
    expect(line(sum, 'KM')).toEqual([60, null, null, 'NOT_OPEN']);
  });

  it('a depth never shows a node as complete; the people who can be seen are added', async () => {
    const a = await shown('shallow', 'MANAGER');
    expect(line(a, visits)).toEqual([30, 20, null, 'PARTIAL']);
    expect(a.items.find((i) => i.typeCode === visits)).not.toHaveProperty('hiddenPeople');
    expect(byType(a.items)).toEqual(byType(await route('shallow', `nodeId=${o.n.Region}`)));
  });

  it('location data: hidden people are said, and whoever stands alone behind a figure is in the log, once', async () => {
    const log = () =>
      h.owner.locationAccessAudit.findMany({
        where: { tenantId: o.tenantId, actorUserId: { in: [id.manager!, id.regional!] } },
        orderBy: { at: 'asc' },
      });
    const before = (await log()).length;
    const a = await shown('manager', 'MANAGER');
    // Gone drove 20 km for the region and is not the manager's any more
    expect(line(a, 'KM')).toEqual([100, 40, null, 'PARTIAL']);
    expect(a.items.find((i) => i.typeCode === 'KM')).toMatchObject({ hiddenPeople: true });
    // several people behind a figure: it is nobody's (§2.8b)
    await shown('regional', 'REGIONAL');
    expect((await log()).length).toBe(before);
    // one person: asked for, or alone behind the sum of a team (the visits of the others say nothing of where they were)
    await shown('manager', 'MANAGER', { teamId: team.Alpha });
    const [one, ...more] = (await log()).slice(before);
    expect([one!.kind, one!.subjectUserId, one!.subjectUserIds, more]).toEqual(['DISTANCE_VIEW', null, [o.p.Tina], []]);
    await shown('manager', 'MANAGER', { userId: o.p.Tina });
    expect((await log()).at(-1)).toMatchObject({ subjectUserId: o.p.Tina, subjects: 1 });
  });

  it('only my own targets are open to me: they are shown, never with a filter as if it had been used', async () => {
    const a = await shown('solo', 'MANAGER');
    expect([a.of.kind, a.of.id, line(a, visits)]).toEqual(['ME', id.solo, [3, 2, 1, 66.67]]);
    // as on every card with figures: with a node of one's own the filter is refused, without one it is named
    expect((await ask('solo', 'MANAGER', { nodeId: o.n.Other })).status).toBe(404);
    const r = await answer('loose', 'MANAGER', { nodeId: o.n.Other });
    expect([(r.data as Achievement).of.kind, r.filterIgnored]).toEqual(['ME', ['nodeId']]);
    expect((r.data as Achievement).items).toEqual([]);
  });

  it('the settings choose the types and their order; the month of the dashboard has its own targets', async () => {
    const set = (config: object) => h.owner.dashboardWidget.update({ where: { id: card.MANAGER! }, data: { config } });
    try {
      await set({ types: ['KM', visits, 'NOT_A_TYPE'], periodKind: 'WEEK' });
      expect((await shown('manager', 'MANAGER')).items.map((i) => i.typeCode)).toEqual(['KM', visits]);
      await set({ types: [], periodKind: 'MONTH' });
      const a = await shown('manager', 'MANAGER');
      expect([a.from, a.to, a.items.map((i) => i.typeCode)]).toEqual(['2027-01-01', '2027-01-31', [visits]]);
      expect(line(a, visits)).toEqual([60, 20, 40, 33.33]);
      const past = await shown('manager', 'MANAGER', { period: { from: '2026-12-05', to: '2026-12-20' } });
      expect([past.from, line(past, visits)]).toEqual(['2026-12-01', [40, 30, 10, 75]]);
      // a month that nobody planned: no target, and reading makes no period
      const periods = () => h.owner.planningPeriod.count({ where: { tenantId: o.tenantId } });
      const n = await periods();
      const none = await shown('manager', 'MANAGER', { period: { from: '2026-10-05', to: '2026-10-20' } });
      expect([none.from, none.items, await periods()]).toEqual(['2026-10-01', [], n]);
    } finally {
      await set({ types: [], periodKind: 'WEEK' });
    }
  });

  it('the trend: one point for each month, the running one last, an empty one says why', async () => {
    const r = await answer('manager', 'MANAGER_TREND');
    const t = r.data as Trend;
    expect(r.targetType).toMatchObject({ code: visits });
    expect([t.of.id, t.type!.code]).toEqual([o.n.Region, visits]);
    expect(t.points.map((p) => [p.from, p.to, p.target, p.actual, p.achievementPct ?? p.reason])).toEqual([
      ['2026-11-01', '2026-11-30', null, null, 'NO_BASE'],
      ['2026-12-01', '2026-12-31', 40, 30, 75],
      ['2027-01-01', '2027-01-31', 60, 20, 33.33],
    ]);
    const region = (await answer('head', 'TREND', { nodeId: o.n.Region })).data as Trend;
    expect(region.points).toEqual(t.points);
  });

  it('the phone gets both cards with its page', async () => {
    const r = await get('phone', '/mobile/dashboard', { key: 'MANAGER' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data as { data: { id: string; data: { widget: string } | null; error: string | null }[] };
    for (const key of ['MANAGER', 'MANAGER_TREND']) {
      const x = d.data.find((y) => y.id === card[key])!;
      expect([x.error, x.data?.widget]).toEqual([null, key === 'MANAGER' ? 'target_achievement' : 'target_trend']);
    }
  });

  it('an organization without a type of target: no line and no point, no error', async () => {
    const where = { tenantId: o.tenantId, list: { key: 'target_type' } };
    await h.owner.masterValue.updateMany({ where, data: { active: false } });
    try {
      expect((await shown('manager', 'MANAGER')).items).toEqual([]);
      expect(await answer('manager', 'MANAGER_TREND')).toMatchObject({
        targetType: null,
        data: { type: null, points: [] },
      });
    } finally {
      await h.owner.masterValue.updateMany({ where, data: { active: true } });
    }
  });

  // last: the week stays closed. The closure calculates the week from its records, so these are the people of KPI-FIX
  it('a closed week keeps its figures, for a node and in a sum', async () => {
    const { users, visits: done, periods } = o.f;
    await addFixTargets(h, o.f);
    const north = { nodeId: o.n.North };
    const people = { ...north, territoryNodeId: o.n.Area };
    const both = async () => [
      await shown('head', 'BUSINESS_HEAD', north),
      await shown('head', 'BUSINESS_HEAD', people),
    ];
    await h.app
      .get(PrismaService)
      .withTenant(o.tenantId, (tx) =>
        h.app.get(WeekClosureService).closeIn(tx, o.tenantId, periods.week, null, FIX.today),
      );
    const closed = await both();
    expect(closed.map((a) => [a.of.kind, a.closed])).toEqual([
      ['NODE', true],
      ['PEOPLE', true],
    ]);
    expect(closed[1]!.count).toBe(2);
    for (const a of closed) expect(line(a, visits)![0]).toBe(13);
    expect(byType(closed[0]!.items)).toEqual(byType(await route('head', `nodeId=${o.n.North}`)));
    const parts = [await route('head', `userId=${users.A}`), await route('head', `userId=${users.B}`)];
    const actual = parts.map((x) => x.find((i) => i.typeCode === visits)!.actual!);
    expect(line(closed[1]!, visits)![1]).toBe(actual[0]! + actual[1]!);

    // one more visit of A is done in the closed week: the live figure moves, the cards do not
    const live = async () =>
      (await o.values(s.admin as WebSession, { codes: ['completed_visits'], subject: { kind: 'USER', id: users.A } }))
        .items[0]!;
    const before = await live();
    const v = await h.owner.visit.findFirstOrThrow({ where: { id: done['A.tue.c2']! } });
    await h.owner.visit.create({
      data: { ...v, id: randomUUID(), sequence: 95, syncXid: undefined } as Parameters<
        typeof h.owner.visit.create
      >[0]['data'],
    });
    await h.app
      .get(InsightsFactsJob)
      .runTenant(o.tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks'] });
    const after = await live();
    expect([after.value, Number(after.current)]).toEqual([before.value, Number(before.value) + 1]);
    expect(await both()).toEqual(closed);
  });
});
