import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { DASHBOARD_FILTERS, type DashboardFilter } from '../../src/contracts/dashboards.js';
import { DASHBOARD_TEMPLATES, widgetRows } from '../../src/insights/dashboards/defaults.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { D, figureOrg, type FigureOrg, type Figures, type Parts, show } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS, grantFix } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Card = {
  id: string;
  widget: string;
  title: string;
  config: Record<string, unknown>;
  usesPeriod: boolean;
  usesFilters: DashboardFilter[];
  hidden?: true;
};
type Layout = {
  key: string;
  title: string;
  version: number;
  period: { preset: string };
  filters: string[];
  widgets: Card[];
};
type Data = { id: string; widget: string; filterIgnored: string[]; data: Record<string, unknown> };
type Options = { available: boolean; items: { id: string; name: string }[] };

const TEAM = 'dashboard.team.view';
const ORG = 'dashboard.org.view';
const WEB = 'portal.org.access';
const PHONE = 'portal.mobile.access';
const WEEK = { from: FIX.from, to: FIX.to };

const PRESETS = 'TODAY YESTERDAY THIS_WEEK LAST_WEEK THIS_MONTH LAST_MONTH LAST_7_DAYS LAST_30_DAYS'.split(' ');

/**
 * Dashboards (PHASE11_CONTRACT §3, §8.2). Reporting tree: Root > Region > Team T, Team U; Root > Other. Territory tree:
 * Area > TerrEast, TerrWest. Tina (Team T, TerrEast), Uma (Team U), Omar (Other, TerrWest). Facts of the week are typed
 * here; the numbers of KPI-FIX are proved by the specs of the figures.
 */
describeDb('Phase 11 B5 — dashboards', () => {
  let h: Harness;
  let o: FigureOrg;
  let foreign: Awaited<ReturnType<typeof seedTestTenant>>;
  const s: Record<string, WebSession | Session> = {};
  const id: Record<string, string> = {};
  const team: Record<string, string> = {};
  const customer: Record<string, string> = {};

  const get = (who: string, path: string, q: Record<string, string> = {}) =>
    h.http().get(`/api/v1${path}`).query(q).set(s[who]!.headers);
  const list = async (who: string) => {
    const r = await get(who, '/dashboards');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body.data as { key: string }[]).map((x) => x.key);
  };
  const layout = async (who: string, key: string): Promise<Layout> => {
    const r = await get(who, `/dashboards/${key}`);
    expect(r.status, `${who} ${key} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data as Layout;
  };
  const card = async (who: string, key: string, widget: string, n = 0) =>
    (await layout(who, key)).widgets.filter((w) => w.widget === widget)[n]!;
  const ask = (who: string, cardId: string, body: object = {}) =>
    h.http().post(`/api/v1/dashboards/widgets/${cardId}/data`).set(s[who]!.headers).send(body);
  const data = async <T = Record<string, unknown>>(who: string, cardId: string, body: object = {}) => {
    const r = await ask(who, cardId, body);
    expect(r.status, `${who} ${JSON.stringify(body)} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data as Omit<Data, 'data'> & { data: T };
  };
  const stored = (key: string, widget: string) =>
    h.owner.dashboardWidget.findFirstOrThrow({
      where: { tenantId: o.tenantId, widgetKey: widget, template: { key } },
      orderBy: { sortOrder: 'asc' },
    });
  /** A change of the settings for one test only. */
  const with_ = async (cardId: string, change: object, run: () => Promise<void>) => {
    const before = await h.owner.dashboardWidget.findUniqueOrThrow({ where: { id: cardId } });
    await h.owner.dashboardWidget.update({ where: { id: cardId }, data: change });
    try {
      await run();
    } finally {
      const { config, enabled, surface, extraPermissions } = before;
      await h.owner.dashboardWidget.update({
        where: { id: cardId },
        data: { config: config as object, enabled, surface, extraPermissions },
      });
    }
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'DSH');
    foreign = await seedTestTenant(h, 'DSHX');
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
    await o.place(o.p.Tina!, 'TerrEast');
    await o.place(o.p.Omar!, 'TerrWest');
    for (const [name, member] of [
      ['Alpha', 'Tina'],
      ['Beta', 'Omar'],
    ] as const) {
      const t = await h.owner.team.create({ data: { tenantId: o.tenantId, code: `TM-${name}`, name } });
      team[name] = t.id;
      await h.owner.teamMembership.create({
        data: { tenantId: o.tenantId, teamId: t.id, userId: o.p[member]!, effectiveFrom: D('2026-11-01') },
      });
    }
    for (const [name, person, place] of [
      ['Cust Tina', 'Tina', 'TerrEast'],
      ['Cust Omar', 'Omar', 'TerrWest'],
      ['Cust Gone', 'Tina', 'TerrEast'],
    ] as const) {
      const c = await h.owner.customer.create({
        data: {
          id: randomUUID(),
          tenantId: o.tenantId,
          code: name.toUpperCase().replace(' ', '-'),
          name,
          status: name === 'Cust Gone' ? 'INACTIVE' : 'ACTIVE',
          source: 'SYSTEM',
          assignedUserId: o.p[person]!,
          territoryNodeId: o.n[place]!,
        },
      });
      customer[name] = c.id;
    }
    const sub = 'REPORTING_SUBTREE' as const;
    const more = ['employee', 'exception', 'issue', 'device'].map((x) => `${x}.record.view`);
    const keys = [...FIX_MANAGER_KEYS, ...more, 'gps.alert.view', PHONE];
    const places = (name: string): [string, string][] => [['ORG_REPORTING', o.n[name]!]];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      manager: { name: 'Manager', mobile: '9000007801', places: places('Region'), grants: [{ scope: sub, keys }] },
      leader: {
        name: 'Leader',
        mobile: '9000007802',
        places: places('Team T'),
        grants: [
          { scope: sub, depth: 1, keys: [WEB, TEAM, 'visit.record.view', 'plan.record.view', 'att.record.view'] },
        ],
      },
      regional: {
        name: 'Regional',
        mobile: '9000007803',
        places: [['TERRITORY', o.n.TerrEast!]],
        grants: [{ scope: 'TERRITORY_SUBTREE', keys }],
      },
      head: { name: 'Head', mobile: '9000007804', places: [], grants: [{ scope: 'ORG', keys: [...keys, ORG] }] },
      // the dashboard for everybody, visits only of the own team
      narrow: {
        name: 'Narrow',
        mobile: '9000007805',
        places: places('Team T'),
        grants: [
          { scope: 'ORG', keys: [WEB, TEAM] },
          { scope: sub, keys: ['visit.record.view', 'plan.record.view'] },
        ],
      },
      worker: {
        name: 'Worker',
        mobile: '9000007806',
        places: places('Team T'),
        grants: [{ scope: 'OWN', keys: [WEB, PHONE, 'visit.record.view', 'plan.record.view'] }],
      },
    };
    viewers.mapper = {
      name: 'Mapper',
      mobile: '9000007807',
      places: places('Region'),
      grants: [{ scope: sub, keys: [WEB, TEAM, 'gps.live.view'] }],
    };
    // attendance and visits of everybody; customers and positions only of the own region
    viewers.crossed = {
      name: 'Crossed',
      mobile: '9000007808',
      places: places('Region'),
      grants: [
        { scope: 'ORG', keys: [WEB, TEAM, 'att.record.view', 'visit.record.view'] },
        { scope: sub, keys: ['customer.record.view', 'gps.live.view'] },
      ],
    };
    for (const [who, v] of Object.entries(viewers)) id[who] = await addFixViewer(h, o.f, v);
    const visits = (planned: number, done: number) => ({
      ...{ plannedVisits: planned, plannedToDate: planned, completedVisits: done, completedPlannedVisits: done },
      ...{ missedVisits: planned - done, productiveVisits: done, unplannedVisits: 0, pendingVisits: 0 },
    });
    s.admin = await o.start();
    await o.fact('Tina', 'Team T', '2027-01-05', visits(10, 8));
    await o.fact('Uma', 'Team U', '2027-01-05', visits(10, 6));
    await o.fact('Uma', 'Team U', '2027-01-06', visits(10, 6));
    await o.fact('Omar', 'Other', '2027-01-05', visits(3, 3));
    for (const [who, v] of Object.entries(viewers)) s[who] = await webLogin(h, o.f.T.code, v.mobile, DEMO_PASSWORD);
    s.phone = await login(h, o.f.T.code, '9000007801');
    s.workerPhone = await login(h, o.f.T.code, '9000007806');
    s.foreign = await webLogin(h, foreign.code, foreign.adminEmail, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  // ───────────────────────────── who gets which dashboard ─────────────────────────────

  describe('templates', () => {
    it('a new organization has the default ones, complete', async () => {
      const rows = await h.owner.dashboardTemplate.findMany({
        where: { tenantId: foreign.tenantId },
        include: { widgets: { orderBy: { sortOrder: 'asc' } } },
        orderBy: { priority: 'asc' },
      });
      expect(rows.map((r) => [r.key, r.surface, r.priority, r.match])).toEqual(
        DASHBOARD_TEMPLATES.map((t) => [t.key, t.surface, t.priority, t.match]),
      );
      expect(rows.map((r) => r.widgets.map((w) => [w.widgetKey, w.config, w.size, w.labels]))).toEqual(
        DASHBOARD_TEMPLATES.map((t) => widgetRows(t).map((w) => [w.widgetKey, w.config, w.size, w.labels])),
      );
    });

    it('by key, scope and depth of the role; the first one is the default, nobody is without one', async () => {
      expect((await list('admin'))[0]).toBe('ORG_ADMIN');
      expect(await list('head')).toEqual(['BUSINESS_HEAD', 'MANAGER', 'EMPLOYEE']);
      expect(await list('regional')).toEqual(['REGIONAL', 'EMPLOYEE']);
      expect(await list('leader')).toEqual(['TEAM_LEADER', 'MANAGER', 'EMPLOYEE']);
      expect(await list('manager')).toEqual(['MANAGER', 'EMPLOYEE']);
      expect(await list('worker')).toEqual(['EMPLOYEE']);
    });

    it('one that does not fit answers like an unknown one', async () => {
      for (const [who, key] of [
        ['manager', 'ORG_ADMIN'],
        ['manager', 'BUSINESS_HEAD'],
        ['worker', 'MANAGER'],
        ['manager', 'NOTHING'],
      ] as const)
        expect((await get(who, `/dashboards/${key}`)).status, key).toBe(404);
    });
  });

  // ───────────────────────────── layout ─────────────────────────────

  describe('layout', () => {
    it('only cards whose keys I hold, in the order of the organization; the targets are not there yet', async () => {
      const widgets = async (who: string, key: string) => (await layout(who, key)).widgets.map((w) => w.widget);
      expect(await widgets('manager', 'MANAGER')).toEqual([
        ...['team_live', 'attendance_today', 'visits_today', 'kpi_row', 'visit_trend', 'ranking'],
        ...['approvals_waiting', 'alerts'],
      ]);
      expect(await widgets('narrow', 'MANAGER')).toEqual([
        ...['team_live', 'visits_today', 'kpi_row', 'visit_trend', 'alerts'],
      ]);
      const mine = await layout('manager', 'MANAGER');
      expect([mine.title, mine.period.preset, mine.version]).toEqual(['My team', 'THIS_MONTH', 1]);
      expect(mine.filters).toEqual([...DASHBOARD_FILTERS]);
    });

    it('settings hold no figure or alert that I may not see', async () => {
      const w = await stored('MANAGER', 'kpi_row');
      const codes = ['planned_visits', 'sales_value', 'attendance_pct'];
      await with_(w.id, { config: { codes, period: null, targetType: null } }, async () => {
        const of = async (who: string) => (await card(who, 'MANAGER', 'kpi_row')).config.codes;
        expect(await of('narrow')).toEqual(['planned_visits', 'sales_value']);
        expect(await of('manager')).toContain('attendance_pct');
        // the answer holds no more than the layout
        const { data: d } = await data<Figures>('narrow', w.id, { period: WEEK });
        expect([...d.items, ...d.omitted].map((x) => x.code)).toEqual(['planned_visits', 'sales_value']);
      });
    });

    it('the type of target is in the settings only next to a figure about targets', async () => {
      const w = await stored('MANAGER', 'kpi_row');
      const type = async (who: string, codes: string[]) => {
        let found: unknown;
        await with_(w.id, { config: { codes, period: null, targetType: 'VISITS' } }, async () => {
          found = (await card(who, 'MANAGER', 'kpi_row')).config.targetType;
        });
        return found;
      };
      const codes = ['planned_visits', 'target_achievement_pct'];
      expect(await type('manager', codes)).toBe('VISITS');
      expect(await type('narrow', codes)).toBeNull();
      expect(await type('manager', ['planned_visits'])).toBeNull();
    });

    it('a module that is off takes its cards away', async () => {
      const today = await card('manager', 'MANAGER', 'visits_today');
      const bump = () =>
        h.owner.tenant.update({ where: { id: o.tenantId }, data: { entitlementVersion: { increment: 1 } } });
      const off = await h.owner.tenantEntitlementOverride.create({
        data: { tenantId: o.tenantId, featureKey: 'visits', enabled: false },
      });
      await bump();
      try {
        expect((await layout('manager', 'MANAGER')).widgets.map((w) => w.widget)).not.toContain('visits_today');
        expect((await ask('manager', today.id)).status).toBe(404);
      } finally {
        await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
        await bump();
      }
      expect((await ask('manager', today.id)).status).toBe(200);
    });
  });

  // ───────────────────────────── data ─────────────────────────────

  describe('data of a card', () => {
    it('the figures are those of /kpis/values for the same keys', async () => {
      const w = await card('manager', 'MANAGER', 'kpi_row');
      const { data: d } = await data<Figures>('manager', w.id, { period: WEEK });
      const of = (code: string) => show(d.items.find((i) => i.code === code)!);
      expect(d.subject).toMatchObject({ kind: 'NODE', id: o.n.Region });
      expect([of('planned_visits'), of('completed_visits'), of('visit_adherence_pct')]).toEqual([
        '30.00',
        '20.00',
        '66.67',
      ]);
      const same = await o.values(s.manager as WebSession, { codes: ['completed_visits'], period: WEEK });
      expect(show(same.items[0]!)).toBe('20.00');
    });

    it('everything is checked again: not mine, switched off, other surface, an extra key, another organization', async () => {
      const w = await stored('MANAGER', 'kpi_row');
      const status = async (who: string) => (await ask(who, w.id, { period: WEEK })).status;
      expect(await status('manager')).toBe(200);
      for (const who of ['worker', 'regional', 'foreign']) expect(await status(who), who).toBe(404);
      expect((await ask('manager', randomUUID())).status).toBe(404);
      for (const change of [{ enabled: false }, { surface: 'MOBILE' }, { extraPermissions: ['audit.log.view'] }])
        await with_(w.id, change, async () => {
          expect(await status('manager'), JSON.stringify(change)).toBe(404);
          expect((await layout('manager', 'MANAGER')).widgets.some((x) => x.id === w.id)).toBe(false);
        });
      await h.owner.dashboardTemplate.updateMany({
        where: { tenantId: o.tenantId, key: 'MANAGER' },
        data: { active: false },
      });
      expect(await status('manager')).toBe(404);
      await h.owner.dashboardTemplate.updateMany({
        where: { tenantId: o.tenantId, key: 'MANAGER' },
        data: { active: true },
      });
    });

    it('settings are never taken from the request', async () => {
      const w = await card('manager', 'MANAGER', 'kpi_row');
      for (const more of [
        { config: { codes: ['sales_value'] } },
        { kpis: ['sales_value'] },
        { codes: ['sales_value'] },
      ])
        expect((await ask('manager', w.id, more)).status, JSON.stringify(more)).toBe(400);
    });

    it('a filter that the card cannot use is named, one outside the scope is 404', async () => {
      const approvals = await card('manager', 'MANAGER', 'approvals_waiting');
      expect((await data('manager', approvals.id, { nodeId: o.n['Team T'] })).filterIgnored).toEqual(['nodeId']);
      const kpis = await card('manager', 'MANAGER', 'kpi_row');
      const own = await data<Figures>('manager', kpis.id, { period: WEEK, userId: o.p.Uma });
      expect([own.filterIgnored, show(own.data.items.find((i) => i.code === 'planned_visits')!)]).toEqual([
        [],
        '20.00',
      ]);
      for (const filter of [
        { nodeId: o.n.Other },
        { userId: o.p.Omar },
        { teamId: team.Beta },
        { userId: randomUUID() },
      ])
        expect((await ask('manager', kpis.id, { period: WEEK, ...filter })).status, JSON.stringify(filter)).toBe(404);
    });

    it('the key of the dashboard for everybody does not widen the keys of the card', async () => {
      const w = await card('narrow', 'MANAGER', 'kpi_row');
      const planned = async (more: object) => {
        const { data: d } = await data<Figures>('narrow', w.id, { period: WEEK, ...more });
        return show(d.items.find((i) => i.code === 'planned_visits')!);
      };
      expect(await planned({ nodeId: o.n['Team T'] })).toBe('10.00');
      expect((await ask('narrow', w.id, { period: WEEK, nodeId: o.n['Team U'] })).status).toBe(404);
    });

    it('ranking: the setting orders and cuts, people with a small base are left out but counted', async () => {
      const w = await stored('MANAGER', 'ranking');
      const config = { code: 'visit_adherence_pct', direction: 'FIRST', length: 5, minBase: 5, period: null };
      const names = async (more: object) => {
        let out: unknown[] = [];
        await with_(w.id, { config: { ...config, ...more } }, async () => {
          const { data: d } = await data<{ rows: { key: { name: string } }[]; belowBase: number }>('manager', w.id, {
            period: WEEK,
          });
          out = [d.rows.map((r) => r.key.name), d.belowBase];
        });
        return out;
      };
      // the six viewers in the region have no planned visits at all
      expect(await names({})).toEqual([['Tina', 'Uma'], 6]);
      expect(await names({ direction: 'LAST' })).toEqual([['Uma', 'Tina'], 6]);
      expect(await names({ minBase: 15 })).toEqual([['Uma'], 7]);
    });

    it('trend: a single day is shown with the six before it, a long period in weeks', async () => {
      const w = await card('manager', 'MANAGER', 'visit_trend');
      const points = async (period: object) => {
        const { data: d } = await data<Figures>('manager', w.id, { period });
        return d.items[0]!.trend!.map((p) => p.from);
      };
      expect(await points({ from: '2027-01-06', to: '2027-01-06' })).toEqual([
        ...['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05', '2027-01-06'],
      ]);
      const long = await points({ from: '2026-09-07', to: '2027-01-10' });
      expect([long.length, long[0], long[1]]).toEqual([18, '2026-09-07', '2026-09-14']);
    });

    it('a long period: coverage is shown without a small trend, so no card is refused; the others keep theirs', async () => {
      const w = await stored('BUSINESS_HEAD', 'kpi_row');
      const period = { from: '2026-01-11', to: '2027-01-10' };
      const { data: d } = await data<Figures>('head', w.id, { period });
      const of = (code: string) => d.items.find((i) => i.code === code)!;
      expect(of('coverage_pct').trend ?? []).toEqual([]);
      expect(of('productive_visit_pct').trend!.length).toBeGreaterThan(10);
      const body = { codes: ['coverage_pct'], period, bucket: 'MONTH' };
      expect((await o.ask(s.head as WebSession, 'values', body)).status).toBe(400);
    });

    it('figures about targets on every card that can have them: about the first type, and calm without any type', async () => {
      const codes = ['target_achievement_pct', 'gap'];
      const cards = [
        ['my_kpis', 'EMPLOYEE', 'worker', { codes }],
        ['ranking', 'BUSINESS_HEAD', 'head', { code: codes[0], minBase: 0 }],
        ['node_comparison', 'BUSINESS_HEAD', 'head', { codes, tree: 'ORG_REPORTING' }],
        ['kpi_row', 'BUSINESS_HEAD', 'head', { codes, targetType: null }],
      ] as const;
      const types = await h.owner.masterValue.findMany({
        where: { tenantId: o.tenantId, list: { key: 'target_type' }, deletedAt: null, active: true },
        orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      });
      const first = types[0]!;
      const where = { id: { in: types.map((x) => x.id) } };
      const without = async <T>(run: () => Promise<T>) => {
        await h.owner.masterValue.updateMany({ where, data: { active: false } });
        try {
          return await run();
        } finally {
          await h.owner.masterValue.updateMany({ where, data: { active: true } });
        }
      };
      type Answer = Partial<Parts & Figures> & { rows?: unknown[] };
      const shown = (d: Answer) => (d.items ?? d.totals!).map((x) => x.code);
      for (const [widget, key, who, config] of cards) {
        const w = await stored(key, widget);
        const before = (await h.owner.dashboardWidget.findUniqueOrThrow({ where: { id: w.id } })).config as object;
        await with_(w.id, { config: { ...before, ...config, period: null } }, async () => {
          for (const preset of ['THIS_WEEK', 'THIS_MONTH', 'TODAY']) {
            const r = await data<Answer>(who, w.id, { period: { preset } });
            expect(shown(r.data), `${widget} ${preset}`).toContain(codes[0]);
            expect(r).toMatchObject({ targetType: { code: first.code, label: (first.labels as { en: string }).en } });
          }
          const r = await without(() => data<Answer>(who, w.id, { period: { preset: 'THIS_WEEK' } }));
          expect(r, widget).toMatchObject({ targetType: null });
          expect(shown(r.data), widget).toEqual([]);
          if (widget === 'ranking') expect(r.data.rows).toEqual([]);
        });
      }
      // a card without such a figure says nothing about targets
      const other = await stored('MANAGER', 'visit_trend');
      expect(await data('head', other.id, { period: { preset: 'THIS_WEEK' } })).not.toHaveProperty('targetType');
    });

    it('comparison starts below the only top node, or at my own node', async () => {
      const w = await stored('ORG_ADMIN', 'node_comparison');
      const rows = async (who: string, cardId: string) => {
        const { data: d } = await data<{ rows: { key: { name: string } }[] }>(who, cardId, { period: WEEK });
        return d.rows.map((r) => r.key.name);
      };
      const all = await rows('admin', w.id);
      expect(all).toEqual(expect.arrayContaining(['Region', 'Other']));
      expect(all).not.toContain('Team T');
    });

    it('two dashboards with different scopes: a card counts with the key of its own dashboard only', async () => {
      const mobile = '9000007810';
      // names of people in the ranking need the key of employees
      const figures = ['visit.record.view', 'plan.record.view', 'employee.record.view'];
      const userId = await addFixViewer(h, o.f, {
        name: 'Both dashboards',
        mobile,
        places: [['ORG_REPORTING', o.n.Region!]],
        grants: [
          { scope: 'ORG', keys: [WEB, ORG, ...figures] },
          { scope: 'REPORTING_SUBTREE', keys: [TEAM] },
        ],
      });
      s.both = await webLogin(h, o.f.T.code, mobile, DEMO_PASSWORD);
      try {
        const row = async (key: string) => {
          const w = await stored(key, 'kpi_row');
          let out: unknown;
          await with_(w.id, { config: { codes: ['planned_visits'], period: null, targetType: null } }, async () => {
            const { data: d } = await data<Figures>('both', w.id, { period: WEEK });
            out = show(d.items[0]!);
          });
          return out;
        };
        const people = async (key: string) => {
          const w = await stored(key, 'ranking');
          const config = { code: 'visit_adherence_pct', direction: 'FIRST', length: 5, minBase: 1, period: null };
          let out: string[] = [];
          await with_(w.id, { config }, async () => {
            const { data: d } = await data<{ rows: { key: { name: string } }[] }>('both', w.id, { period: WEEK });
            out = d.rows.map((r) => r.key.name).sort();
          });
          return out;
        };
        // Tina 10 and Uma 20 in the region; outside of it Omar 3 and the people of KPI-FIX 23
        expect([await row('MANAGER'), await row('BUSINESS_HEAD')]).toEqual(['30.00', '56.00']);
        expect(await people('MANAGER')).toEqual(['Tina', 'Uma']);
        expect(await people('BUSINESS_HEAD')).toContain('Omar');
        // and a node that only the wider key opens is not there on the card of the other
        const at = { period: WEEK, nodeId: o.n.Other };
        const status = async (key: string) => (await ask('both', (await stored(key, 'kpi_row')).id, at)).status;
        expect([await status('MANAGER'), await status('BUSINESS_HEAD')]).toEqual([404, 200]);
      } finally {
        await h.owner.user.update({ where: { id: userId }, data: { status: 'INACTIVE' } });
      }
    });

    it('every card of every default dashboard answers for everybody who has it', async () => {
      for (const who of ['admin', 'head', 'regional', 'leader', 'manager', 'narrow', 'worker'])
        for (const key of await list(who))
          for (const w of (await layout(who, key)).widgets) {
            const r = await ask(who, w.id, { period: WEEK });
            // the ranking and the comparison are about other people: with only my own figures there are none
            expect([200, 404], `${who} ${key} ${w.widget} ${JSON.stringify(r.body)}`).toContain(r.status);
            if (r.status === 404) expect(['ranking', 'node_comparison']).toContain(w.widget);
            else expect(r.body.data).toMatchObject({ id: w.id, widget: w.widget });
          }
    });

    it('the map of who is where is written to the access log', async () => {
      const t = await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId: o.tenantId, key: 'MANAGER' } });
      const w = await h.owner.dashboardWidget.create({
        data: { tenantId: o.tenantId, templateId: t.id, widgetKey: 'live_map', config: {}, sortOrder: 999 },
      });
      const now = new Date();
      await h.owner.attendanceDay.create({
        data: { id: randomUUID(), tenantId: o.tenantId, userId: o.p.Tina!, date: D(FIX.today), checkInAt: now },
      });
      for (const [person, at] of [
        ['Tina', now],
        ['Omar', now],
      ] as const)
        await h.owner.locationLatest.create({
          data: { tenantId: o.tenantId, userId: o.p[person]!, recordedAt: at, lat: 18.5, lng: 73.8 },
        });
      const seen = () =>
        h.owner.locationAccessAudit.findMany({
          where: { tenantId: o.tenantId, actorUserId: id.mapper, kind: 'LIVE_VIEW' },
          select: { subjectUserId: true },
        });
      expect(await seen()).toEqual([]);
      const { data: d } = await data<{ points: { userId: string }[]; total: number }>('mapper', w.id);
      expect(d.points.map((p) => p.userId)).toEqual([o.p.Tina]);
      expect(await seen()).toEqual([{ subjectUserId: o.p.Tina }]);
      expect((await ask('manager', w.id)).status).toBe(404);

      // a customer is no filter of the map: whom somebody visits today needs the key of visits
      const visit = await h.owner.visit.create({
        data: {
          ...{ id: randomUUID(), tenantId: o.tenantId, userId: o.p.Tina!, customerId: customer['Cust Tina']! },
          ...{ plannedDate: D(FIX.today), status: 'PLANNED' },
        },
      });
      for (const name of ['Cust Tina', 'Cust Omar']) {
        const r = await data<{ points: { userId: string }[] }>('mapper', w.id, { customerId: customer[name] });
        expect([r.data.points.map((p) => p.userId), r.filterIgnored], name).toEqual([[o.p.Tina], ['customerId']]);
      }
      const map = await card('crossed', 'MANAGER', 'live_map');
      expect(map.usesFilters).toEqual(['nodeId', 'territoryNodeId', 'teamId', 'userId']);
      const q = { for: 'DASHBOARD', key: 'MANAGER', kind: 'CUSTOMER', ids: customer['Cust Tina']! };
      expect((await get('mapper', '/insights/filter-options', q)).body.data).toMatchObject({ items: [] });
      await h.owner.visit.delete({ where: { id: visit.id } });
      await h.owner.dashboardWidget.delete({ where: { id: w.id } });
    });
  });

  /**
   * Work of today, 11 January. In the region: Tina and Uma; Omar is outside, so none of his rows may count for the
   * manager, and all of them for the head of the organization.
   */
  describe('cards about work', () => {
    const now = new Date(FIX.now);
    const minutes = (n: number) => new Date(now.getTime() + n * 60_000);
    /** Planned work of today: the item of a plan in force and its visit (planned is counted from the plan, P11-C78). */
    const planned = async (userId: string, customerId: string, state: string, status: string, more: object = {}) => {
      const { tenantId } = o;
      const {
        periodId,
        status: live,
        workflowVersion,
      } = await h.owner.plan.findUniqueOrThrow({
        where: { id: o.f.plans.A },
      });
      const own = { tenantId, periodId, kind: 'WEEK', ownerUserId: userId };
      const plan =
        (await h.owner.plan.findFirst({ where: own })) ??
        (await h.owner.plan.create({ data: { ...own, status: live, workflowVersion } }));
      const [id, itemId, date] = [randomUUID(), randomUUID(), D(FIX.today)];
      const work = { tenantId, userId, customerId };
      const visit = await h.owner.visit.create({
        data: { id, ...work, plannedDate: date, status, planItemId: itemId, ...more },
      });
      await h.owner.planItem.create({
        data: { id: itemId, ...work, planId: plan.id, itemType: 'VISIT', date, state, visitId: id },
      });
      return visit;
    };

    beforeAll(async () => {
      const { owner } = h;
      const { tenantId } = o;
      const [Tina, Uma, Omar] = [o.p.Tina!, o.p.Uma!, o.p.Omar!];
      const [cTina, cOmar] = [customer['Cust Tina']!, customer['Cust Omar']!];
      for (const p of [Tina, Uma, Omar]) await grantFix(h, o.f, p, [{ scope: 'OWN', keys: ['att.record.mark'] }]);
      const today = D(FIX.today);
      const day = { tenantId, date: today, checkInAt: minutes(-30) };
      await owner.attendanceDay.deleteMany({ where: { tenantId, date: today } });
      await owner.attendanceDay.create({ data: { id: randomUUID(), userId: Tina, lateMinutes: 12, ...day } });
      await owner.attendanceDay.create({ data: { id: randomUUID(), userId: Omar, lateMinutes: 0, ...day } });
      const visit = (userId: string, customerId: string, status: string, more: object = {}) =>
        owner.visit.create({
          data: { id: randomUUID(), tenantId, userId, customerId, plannedDate: today, status, ...more },
        });
      await planned(Tina, cTina, 'EXECUTED', 'COMPLETED');
      await visit(Tina, cTina, 'COMPLETED', { source: 'UNPLANNED', flags: ['OUTSIDE_RADIUS'] });
      await planned(Tina, cTina, 'PLANNED', 'IN_PROGRESS');
      await planned(Uma, cTina, 'MISSED', 'CANCELLED', { missedReason: 'OTHER' });
      await planned(Uma, cOmar, 'PLANNED', 'PLANNED');
      await visit(Omar, cOmar, 'COMPLETED', { flags: ['OUTSIDE_RADIUS'] });
      const exception = (userId: string, kind: string, date: string, more: object = {}) =>
        owner.exceptionEvent.create({ data: { tenantId, userId, kind, date: D(date), source: 'JOB', ...more } });
      await exception(Uma, 'MISSED', FIX.today, { customerId: cTina, reasonCode: 'NO_SUCH_REASON' });
      await exception(Uma, 'MISSED', '2027-01-08', { status: 'CLOSED' });
      await exception(Tina, 'ABSENCE', '2027-01-08', { escalationLevel: 1 });
      await exception(Omar, 'MISSED', FIX.today, { customerId: cOmar });
      const task = (assigneeUserId: string, due: number, more: object = {}) =>
        owner.task.create({
          data: {
            ...{ tenantId, batchId: randomUUID(), title: 'T', categoryCode: 'X', status: 'ASSIGNED' },
            ...{ assigneeUserId, dueAt: minutes(due), ...more },
          },
        });
      await task(Tina, -60);
      await task(Tina, 60);
      await task(Tina, 3 * 24 * 60);
      await task(Uma, -60, { closedAt: now, status: 'COMPLETED' });
      await task(Omar, -60);
      const issue = (raisedByUserId: string, more: object = {}) =>
        owner.issue.create({
          data: { tenantId, title: 'I', status: 'OPEN', workflowVersion: 1, raisedByUserId, ...more },
        });
      await issue(Tina, { slaDueAt: minutes(-5) });
      await issue(Uma);
      await issue(Uma, { resolvedAt: now });
      await issue(Omar);
      const alert = (userId: string, endedAt: Date | null) =>
        owner.trackingAlert.create({
          data: { tenantId, userId, kind: 'MOCK_LOCATION', startedAt: minutes(-90), endedAt },
        });
      await alert(Uma, null);
      await alert(Tina, now);
      await alert(Omar, null);
      const device = (userId: string, deviceKey: string, locationPermission: string, seen: number) =>
        owner.device.create({
          data: { tenantId, userId, deviceKey, platform: 'android', locationPermission, lastSeenAt: minutes(seen) },
        });
      await device(Uma, 'u1', 'denied', -10);
      await device(Tina, 't-old', 'denied', -9_000);
      await device(Tina, 't-new', 'granted', -10);
      await device(Omar, 'o1', 'denied', -10);
    });

    const of = async (who: string, template: string, widget: string, body: object = {}) =>
      (await data(who, (await stored(template, widget)).id, body)).data;

    it('attendance: here, late, not here yet; people outside the scope or the filter do not count', async () => {
      const r = await of('manager', 'MANAGER', 'attendance_today');
      expect(r).toMatchObject({ people: 2, expected: 2, attended: 1, late: 1, notCheckedIn: 1, onLeave: 0, absent: 0 });
      expect((r.list as { name: string; state: string }[]).map((x) => [x.name, x.state])).toEqual([
        ['Uma', 'NOT_CHECKED_IN'],
        ['Tina', 'ATTENDED'],
      ]);
      // the head of the organization can ask for Omar, the manager cannot
      const omar = { userId: o.p.Omar };
      expect(await of('head', 'BUSINESS_HEAD', 'attendance_today', omar)).toMatchObject({ people: 1, attended: 1 });
      expect(await of('manager', 'MANAGER', 'attendance_today', { teamId: team.Alpha })).toMatchObject({ people: 1 });
      expect(await of('leader', 'TEAM_LEADER', 'absent_today')).toMatchObject({ people: 1, attended: 1, list: [] });
    });

    it('visits of today by state, also of one customer', async () => {
      expect(await of('manager', 'MANAGER', 'visits_today')).toMatchObject({
        ...{ planned: 4, done: 2, inProgress: 1, missed: 1 },
      });
      const one = { customerId: customer['Cust Tina'] };
      expect(await of('manager', 'MANAGER', 'visits_today', one)).toMatchObject({ planned: 3, done: 2, missed: 1 });
      expect(await of('manager', 'MANAGER', 'visits_today', { userId: o.p.Uma })).toMatchObject({
        planned: 2,
        done: 0,
      });
      expect(await of('head', 'MANAGER', 'visits_today')).toMatchObject({ done: 3 });
    });

    it('a customer can be chosen only with the key of customers, and only one in its scope', async () => {
      const [cTina, cOmar] = [customer['Cust Tina']!, customer['Cust Omar']!];
      const w = await stored('MANAGER', 'visits_today');
      const names = async (who: string) => {
        const q = { for: 'DASHBOARD', key: 'MANAGER', kind: 'CUSTOMER', q: 'cust', pageSize: '50' };
        const r = await get(who, '/insights/filter-options', q);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return (r.body.data as Options).items.map((x) => x.name);
      };
      // sees the visits, not the customers: no names, no filter, and a guessed id changes nothing
      expect(await names('narrow')).toEqual([]);
      expect((await layout('narrow', 'MANAGER')).filters).toEqual(['nodeId', 'territoryNodeId', 'teamId', 'userId']);
      const all = await data('narrow', w.id);
      for (const customerId of [cTina, cOmar, randomUUID()]) {
        const r = await data('narrow', w.id, { customerId });
        expect([r.data, r.filterIgnored]).toEqual([all.data, ['customerId']]);
      }
      // sees every visit but only the customers of the region
      expect(await names('crossed')).toEqual(['Cust Tina']);
      expect((await data('crossed', w.id, { customerId: cTina })).data).toMatchObject({ planned: 3, done: 2 });
      for (const customerId of [cOmar, randomUUID()])
        expect((await ask('crossed', w.id, { customerId })).status).toBe(404);
    });

    it('the team now: a block whose key does not reach the choice is not open, which is not 0', async () => {
      const w = await stored('MANAGER', 'team_live');
      const blocks = async (body: object) => (await data('crossed', w.id, body)).data;
      const open = await blocks({ nodeId: o.n.Region });
      expect(open).toMatchObject({ attendance: { late: 1 }, visits: { done: 2 }, tracking: expect.any(Object) });
      const other = await blocks({ nodeId: o.n.Other });
      expect(other).toMatchObject({ total: 1, attendance: { checkedIn: 1 }, visits: { done: 1 }, tracking: null });
    });

    it('exceptions, tasks, issues and alerts: only rows of the scope, open ones, with what is late', async () => {
      const manager = (
        await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId: o.tenantId, key: 'MANAGER' } })
      ).id;
      const add = async (widgetKey: string, config: object = {}) =>
        (
          await h.owner.dashboardWidget.create({
            data: { tenantId: o.tenantId, templateId: manager, widgetKey, config, sortOrder: 900 },
          })
        ).id;
      const ids = {
        missed: await add('missed_today', { windowDays: 1 }),
        open: await add('exceptions_open'),
        tasks: await add('tasks_open'),
        issues: await add('open_issues'),
      };
      // the organization of KPI-FIX has work of its own: the head asks for Omar, whose rows the manager must not count
      const omar = { userId: o.p.Omar };
      const read = async (who: string, x: keyof typeof ids) =>
        (await data(who, ids[x], who === 'head' ? omar : {})).data;
      expect(await read('manager', 'missed')).toMatchObject({
        total: 1,
        items: [{ userName: 'Uma', customerName: 'Cust Tina', date: FIX.today }],
      });
      expect(await read('head', 'missed')).toMatchObject({ total: 1, items: [{ userName: 'Omar' }] });
      expect(await read('manager', 'open')).toMatchObject({ total: 2, escalated: 1 });
      expect(await read('head', 'open')).toMatchObject({ total: 1 });
      expect(await read('manager', 'tasks')).toEqual({ open: 3, dueToday: 2, overdue: 1 });
      expect(await read('head', 'tasks')).toEqual({ open: 1, dueToday: 1, overdue: 1 });
      expect(await read('manager', 'issues')).toMatchObject({
        open: 2,
        overdue: 1,
        byState: [{ code: 'OPEN', count: 2 }],
      });
      expect(await read('head', 'issues')).toMatchObject({ open: 1 });
      await h.owner.dashboardWidget.deleteMany({ where: { id: { in: Object.values(ids) } } });

      const alerts = async (who: string) => {
        const { items } = (await of(who, 'MANAGER', 'alerts', who === 'head' ? omar : {})) as {
          items: { alert: string; count: number }[];
        };
        return Object.fromEntries(items.map((i) => [i.alert, i.count]));
      };
      const mine = { TASKS_OVERDUE: 1, GPS_SILENT: 1, DEVICES_TO_CHECK: 1, VISITS_MISSED: 1, VISITS_FLAGGED: 1 };
      expect(await alerts('manager')).toMatchObject(mine);
      expect(await alerts('head')).toEqual(mine);
      // without the key of an alert there is no line, not a zero
      expect(Object.keys(await alerts('narrow'))).toEqual(['VISITS_FLAGGED']);
    });

    it('my day is about me alone', async () => {
      const mine = await planned(id.worker!, customer['Cust Tina']!, 'PLANNED', 'PLANNED');
      expect(await of('worker', 'EMPLOYEE', 'my_visits')).toMatchObject({ planned: 1, done: 0 });
      expect(await of('worker', 'EMPLOYEE', 'my_beat_today')).toMatchObject({
        next: { visitId: mine.id, customerName: 'Cust Tina' },
      });
      expect(await of('worker', 'EMPLOYEE', 'my_pending_work')).toMatchObject({ visitsPending: 1, total: 1 });
      expect(await of('worker', 'EMPLOYEE', 'my_tasks')).toEqual({ open: 0, dueToday: 0, overdue: 0 });
      expect(await of('worker', 'EMPLOYEE', 'my_attendance')).toMatchObject({ state: 'NOT_CHECKED_IN' });
    });
  });

  // ───────────────────────────── options of the filters ─────────────────────────────

  it('what a picker offers is what a card of the dashboard accepts, and nothing else', async () => {
    const kinds = {
      NODE: ['nodeId', { ...o.n }],
      TERRITORY_NODE: ['territoryNodeId', { ...o.n }],
      TEAM: ['teamId', team],
      EMPLOYEE: ['userId', o.p],
      CUSTOMER: ['customerId', { 'Cust Tina': customer['Cust Tina'], 'Cust Omar': customer['Cust Omar'] }],
    } as const;
    let offered = 0;
    let refused = 0;
    for (const who of ['admin', 'head', 'regional', 'leader', 'manager', 'narrow', 'crossed', 'worker'])
      for (const key of await list(who)) {
        const { widgets } = await layout(who, key);
        for (const [kind, [filter, ids]] of Object.entries(kinds)) {
          const cards = widgets.filter((w) => w.usesFilters.includes(filter));
          for (const [name, value] of Object.entries(ids)) {
            const q = { for: 'DASHBOARD', key, kind, ids: value! };
            const r = await get(who, '/insights/filter-options', q);
            expect(r.status, `${who} ${key} ${JSON.stringify(r.body)}`).toBe(200);
            const isOffered = (r.body.data as Options).items.length === 1;
            const accepted: string[] = [];
            for (const w of cards) {
              const a = await ask(who, w.id, { period: WEEK, [filter]: value });
              expect([200, 404]).toContain(a.status);
              if (a.status === 200 && !(a.body.data as Data).filterIgnored.includes(filter)) accepted.push(w.widget);
            }
            expect(isOffered, `${who} ${key} ${kind} ${name}: ${accepted.join(', ')}`).toBe(accepted.length > 0);
            if (isOffered) offered++;
            else refused++;
          }
        }
      }
    // the comparison above means nothing when one side is empty
    expect([offered > 50, refused > 50], `${offered} / ${refused}`).toEqual([true, true]);
  }, 600_000);

  it('customers: active ones, sorted, with a territory in scope; one that is inactive only by its id', async () => {
    const q = { for: 'DASHBOARD', key: 'MANAGER', kind: 'CUSTOMER', q: 'cust', pageSize: '50' };
    const r = await get('manager', '/insights/filter-options', q);
    expect(r.body.data).toMatchObject({ available: true, items: [{ name: 'Cust Tina' }] });
    expect(JSON.stringify(r.body)).not.toMatch(/mobile|email|lat/);
    const one = await get('manager', '/insights/filter-options', {
      for: 'DASHBOARD',
      key: 'MANAGER',
      kind: 'CUSTOMER',
      ids: customer['Cust Gone']!,
    });
    expect(one.status === 200 && (one.body.data as Options).items).toMatchObject([
      { name: 'Cust Gone', inactive: true },
    ]);
    expect((await get('worker', '/insights/filter-options', q)).status).toBe(404);
    // a beat is a choice of reports only
    const beats = await get('manager', '/insights/filter-options', { for: 'DASHBOARD', key: 'MANAGER', kind: 'BEAT' });
    expect([beats.status, beats.body.data.available, beats.body.data.items]).toEqual([200, false, []]);
    expect((await get('manager', '/insights/filter-options', { for: 'DASHBOARD', kind: 'NODE' })).status).toBe(400);
  });

  // ───────────────────────────── my choice ─────────────────────────────

  it('my choice: hidden, order and period are mine alone, and only cards of mine can be named', async () => {
    const put = (who: string, body: object) =>
      h.http().put('/api/v1/dashboards/MANAGER/me').set(s[who]!.headers).send(body);
    const before = await layout('manager', 'MANAGER');
    const ids = before.widgets.map((w) => w.id);
    const [first, second, third] = ids as [string, string, string];
    const r = await put('manager', { hidden: [first], order: [third], period: 'LAST_WEEK' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const mine = await layout('manager', 'MANAGER');
    expect(mine).toEqual(r.body.data);
    expect(mine.widgets.map((w) => w.id)).toEqual([third, first, second, ...ids.slice(3)]);
    expect([mine.period.preset, mine.widgets.find((w) => w.id === first)!.hidden]).toEqual(['LAST_WEEK', true]);
    // the data without a period uses my period: the week before 11 January
    const kpis = await card('manager', 'MANAGER', 'kpi_row');
    expect((await data<Figures>('manager', kpis.id)).data.period).toMatchObject(WEEK);
    expect((await layout('narrow', 'MANAGER')).period.preset).toBe('THIS_MONTH');

    const issues = async (body: object) => {
      const x = await put('manager', body);
      const [one] = (x.body as { error: { details?: { path: string; code: string }[] } }).error.details ?? [];
      return [x.status, one?.path, one?.code];
    };
    expect(await issues({ hidden: [randomUUID()] })).toEqual([400, 'hidden.0', 'NOT_IN_LIST']);
    const other = await stored('REGIONAL', 'coverage');
    expect(await issues({ order: [first, other.id] })).toEqual([400, 'order.1', 'NOT_IN_LIST']);
    expect(await issues({ order: [first, first] })).toEqual([400, 'order.1', 'DUPLICATE']);
    expect((await issues({ period: 'NEVER' }))[0]).toBe(400);
    // the whole choice is replaced
    expect((await put('manager', {})).status).toBe(200);
    expect(await layout('manager', 'MANAGER')).toEqual(before);
  });

  it('a choice belongs to a person of the same organization and goes with that person', async () => {
    const save = (userId: string) =>
      h.owner.userDashboard.create({
        data: { tenantId: o.tenantId, userId, templateKey: 'MANAGER', hidden: [], order: [] },
      });
    await expect(save(randomUUID())).rejects.toThrow(/user_dashboards_user_fk|[Ff]oreign key/);
    const rule = await h.owner.$queryRaw`
      SELECT confdeltype::text AS del FROM pg_constraint WHERE conname = 'user_dashboards_user_fk'`;
    expect(rule).toEqual([{ del: 'c' }]);
  });

  // ───────────────────────────── the phone ─────────────────────────────

  describe('the phone', () => {
    const phone = (who: string, q: Record<string, string> = {}) => get(who, '/mobile/dashboard', q);
    type Phone = {
      templates: { key: string }[];
      layout: Layout;
      data: { id: string; data: Data | null; error: string | null }[];
    };

    it('layout and data in one answer, without the web-only dashboards, a hidden card without data', async () => {
      const r = await phone('phone', { period: 'LAST_WEEK' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const d = r.body.data as Phone;
      expect(d.templates.map((t) => t.key)).toEqual(['MANAGER', 'EMPLOYEE']);
      expect(d.data.map((x) => x.id)).toEqual(d.layout.widgets.map((w) => w.id));
      expect(d.data.map((x) => x.error)).toEqual(d.data.map(() => null));
      const kpis = d.data.find((x) => x.data?.widget === 'kpi_row')!;
      expect(kpis.data!.data).toEqual(
        expect.objectContaining({ items: expect.arrayContaining([expect.objectContaining({ value: '30.00' })]) }),
      );
      const mine = { tenantId: o.tenantId, userId: id.manager! };
      await h.owner.userDashboard.deleteMany({ where: mine });
      await h.owner.userDashboard.create({
        data: { tenantId: o.tenantId, userId: id.manager!, templateKey: 'MANAGER', hidden: [kpis.id], order: [] },
      });
      const hidden = (await phone('phone')).body.data as Phone;
      expect(hidden.layout.widgets.find((w) => w.id === kpis.id)!.hidden).toBe(true);
      expect(hidden.data.some((x) => x.id === kpis.id)).toBe(false);
      await h.owner.userDashboard.deleteMany({ where: mine });
    });

    it('a card that fails has its error and the others stay', async () => {
      const w = await stored('MANAGER', 'kpi_row');
      const r = await phone('phone', { nodeId: o.n.Other! });
      expect(r.status).toBe(200);
      const d = r.body.data as Phone;
      expect(d.data.find((x) => x.id === w.id)).toEqual({ id: w.id, data: null, error: 'NOT_FOUND' });
      // approvals take no filter
      expect(d.data.filter((x) => x.data).map((x) => x.data!.widget)).toContain('approvals_waiting');
    });

    it('coverage of many people that is not stored yet holds up no other card: it says BUILDING, the web calculates it', async () => {
      s.headPhone = await login(h, o.f.T.code, '9000007804');
      const w = await stored('BUSINESS_HEAD', 'kpi_row');
      const items = (d: Data) => (d.data as Figures).items.map((i) => [i.code, i.value, i.reason]);
      const page = async (who: string, q: Record<string, string>) => (await phone(who, q)).body.data as Phone;
      const row = async () =>
        items((await page('headPhone', { period: 'THIS_MONTH' })).data.find((x) => x.id === w.id)!.data!);
      const web = async () => items(await data('head', w.id, { period: { preset: 'THIS_MONTH' } }));
      const whole = await web();
      expect(whole.find(([code]) => code === 'coverage_pct')![1]).toMatch(/^\d/);
      const where = { tenantId: o.tenantId };
      const calculated = await h.owner.kpiPeriodCalculated.findMany({ where });
      expect(calculated.length).toBeGreaterThan(0);
      expect(await row()).toEqual(whole);
      await h.owner.kpiPeriodCalculated.deleteMany({ where });
      expect(await web()).toEqual(whole);
      expect(await row()).toEqual(whole.map((x) => (x[0] === 'coverage_pct' ? ['coverage_pct', null, 'BUILDING'] : x)));
      // a comparison that is missing says why, as a value does
      const coverage = async () => {
        const { data: d } = (await page('headPhone', { period: 'THIS_MONTH' })).data.find((x) => x.id === w.id)!;
        return (d!.data as Figures).items.find((i) => i.code === 'coverage_pct')!;
      };
      expect(await coverage()).toMatchObject({ previous: null, previousReason: 'BUILDING' });
      // one person's coverage is read from their few customers, so it is there on the first day
      const mine = (await page('workerPhone', { period: 'THIS_MONTH' })).data.find(
        (x) => x.data?.widget === 'my_kpis',
      )!;
      expect(items(mine.data!).map((x) => x[2])).not.toContain('BUILDING');
      await h.owner.kpiPeriodCalculated.createMany({ data: calculated });
    });

    it('coverage of every period: as the web, BUILDING only for days that the next run stores, the comparison only when it is stored', async () => {
      const { tenantId } = o;
      const row = await stored('BUSINESS_HEAD', 'kpi_row');
      const { templateId } = await h.owner.dashboardWidget.findUniqueOrThrow({ where: { id: row.id } });
      const card2 = await h.owner.dashboardWidget.create({
        data: { tenantId, templateId, widgetKey: 'coverage', config: {}, sortOrder: 999 },
      });
      type Item = Figures['items'][number] & {
        previous?: string | null;
        previousReason?: string;
        previousPeriod?: { from: string; to: string };
      };
      const coverage = (d: Data): Item[] => {
        const all = ('value' in d.data ? [(d.data as { value: Item }).value] : (d.data as Figures).items) as Item[];
        return all.filter((i) => i.code === 'coverage_pct');
      };
      const both = (list: Item[]) => list.map((i) => [i.value, i.reason, i.previous, i.previousReason]);
      const onPhone = async (period: string) => {
        const d = (await phone('headPhone', { period })).body.data as Phone;
        return both([row.id, card2.id].flatMap((x) => coverage(d.data.find((y) => y.id === x)!.data!)));
      };
      const onWeb = async (preset: string) => {
        const cards = [
          await data('head', row.id, { period: { preset } }),
          await data('head', card2.id, { period: { preset } }),
        ];
        return cards.flatMap(coverage);
      };
      /** Planning periods with exactly these days: stored, or stored by the next run because of a mark */
      const kept = async (d: { from: string; to: string }) => {
        const p = await h.owner.planningPeriod.findFirst({
          where: { tenantId, startDate: D(d.from), endDate: D(d.to) },
          select: { id: true },
        });
        if (!p) return { stored: false, marked: false };
        const where = { tenantId, periodId: p.id };
        const [stored, marked] = [
          await h.owner.kpiPeriodCalculated.count({ where }),
          await h.owner.kpiPeriodMark.count({ where }),
        ];
        return { stored: stored > 0, marked: marked > 0 };
      };
      /** Coverage is compared with the whole week or month before, which can be one that waits too */
      const before: Record<string, string> = { THIS_WEEK: 'LAST_WEEK', THIS_MONTH: 'LAST_MONTH' };
      let webOnly: string[] = [];
      const waiting = async () => {
        const seen = new Map<string, unknown[][]>();
        for (const p of PRESETS) seen.set(p, await onPhone(p));
        const out = PRESETS.filter((p) => seen.get(p)!.some(([, reason]) => reason === 'BUILDING'));
        webOnly = PRESETS.filter((p) => seen.get(p)!.some((x) => x[3] === 'WEB_ONLY'));
        const waits = (p: string | undefined) => out.includes(p ?? '');
        for (const p of PRESETS) {
          const web = await onWeb(p);
          expect(web, p).toHaveLength(2);
          expect(both(web).flat(), p).not.toContain('BUILDING');
          expect(both(web).flat(), p).not.toContain('WEB_ONLY');
          const old = await kept(web[0]!.previousPeriod!);
          const missing = waits(before[p]) || old.marked ? 'BUILDING' : 'WEB_ONLY';
          const expected = both(web).map(([value, reason, previous, why]) => [
            ...(waits(p) ? [null, 'BUILDING'] : [value, reason]),
            ...(old.stored ? [previous, why] : [null, missing]),
          ]);
          expect(seen.get(p), p).toEqual(expected);
        }
        return out;
      };
      const job = () =>
        h.app
          .get(InsightsFactsJob)
          .runTenant(tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['period'] });
      const forget = () => h.owner.kpiPeriodCalculated.deleteMany({ where: { tenantId } });
      try {
        await forget();
        expect(await waiting()).toEqual(['THIS_WEEK', 'LAST_WEEK', 'THIS_MONTH', 'LAST_MONTH']);
        await job();
        expect(await waiting()).toEqual([]);
        // a comparison that no run stores is only on the web, one that is stored is there
        expect(webOnly).toEqual(expect.arrayContaining(['TODAY', 'YESTERDAY', 'LAST_7_DAYS', 'LAST_30_DAYS']));
        expect(webOnly.filter((p) => before[p])).toEqual([]);
        // an organization created this month: nothing keeps the month before, so nobody waits for it
        const december = { tenantId, kind: 'MONTH', startDate: D('2026-12-01') };
        await h.owner.planningPeriod.updateMany({
          where: december,
          data: { startDate: D('1990-12-01'), endDate: D('1990-12-31') },
        });
        await forget();
        expect(await waiting()).toEqual(['THIS_WEEK', 'LAST_WEEK', 'THIS_MONTH']);
        expect(webOnly).toContain('THIS_MONTH');
        await job();
        expect(await waiting()).toEqual([]);
        await h.owner.planningPeriod.updateMany({
          where: { ...december, startDate: D('1990-12-01') },
          data: { startDate: D('2026-12-01'), endDate: D('2026-12-31') },
        });
        await job();
      } finally {
        await h.owner.dashboardWidget.delete({ where: { id: card2.id } });
      }
    });

    it('every card of every period on the phone says what the web says, except coverage that is not stored', async () => {
      const { tenantId } = o;
      type Json = null | string | number | boolean | Json[] | { [k: string]: Json };
      /** Paths where two answers differ, an item of a figure named by its code; times of the answer itself left out */
      const differs = (a: Json | undefined, b: Json | undefined, at = ''): string[] => {
        if (a && b && typeof a === 'object' && typeof b === 'object') {
          const name = (k: string) => {
            const x = (a as Record<string, Json>)[k] ?? (b as Record<string, Json>)[k];
            return Array.isArray(a) && x && typeof x === 'object' && 'code' in x ? (x.code as string) : k;
          };
          const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => k !== 'asOf');
          return keys.flatMap((k) =>
            differs((a as Record<string, Json>)[k], (b as Record<string, Json>)[k], `${at}.${name(k)}`),
          );
        }
        return a === b ? [] : [at.slice(1)];
      };
      const all = async () => {
        const out: Record<string, string[]> = {};
        for (const period of PRESETS) {
          const { data: cards } = (await phone('headPhone', { period })).body.data as Phone;
          for (const c of cards.filter((x) => x.data)) {
            const web = await data('head', c.id, { period: { preset: period } });
            const d = differs(c.data!.data as Json, web.data as Json);
            if (d.length) out[`${period} ${c.data!.widget}`] = d;
          }
        }
        return out;
      };
      const job = () =>
        h.app
          .get(InsightsFactsJob)
          .runTenant(tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['period'] });
      await h.owner.kpiPeriodCalculated.deleteMany({ where: { tenantId } });
      const before = await all();
      await job();
      const after = await all();
      // otherwise nothing was compared: this week waits for the job, the days before today are never stored
      expect([before['THIS_WEEK kpi_row'], after['TODAY kpi_row']]).not.toContain(undefined);
      const fields = (x: Record<string, string[]>) => [...new Set(Object.values(x).flat())].sort();
      const comparison = ['changePct', 'changePoints', 'previous', 'previousReason'].map(
        (k) => `items.coverage_pct.${k}`,
      );
      const figure = ['denominator', 'level', 'numerator', 'reason', 'value'].map((k) => `items.coverage_pct.${k}`);
      expect(fields(after).filter((x) => !comparison.includes(x))).toEqual([]);
      expect(fields(before).filter((x) => ![...comparison, ...figure].includes(x))).toEqual([]);
    });

    it('somebody without any dashboard key has the own day, and no other', async () => {
      const d = (await phone('workerPhone')).body.data as Phone;
      expect(d.layout.key).toBe('EMPLOYEE');
      expect(d.data.every((x) => x.error === null)).toBe(true);
      expect((await phone('workerPhone', { key: 'MANAGER' })).status).toBe(404);
      expect((await get('manager', '/mobile/dashboard')).status).toBe(403); // a session of the web
    });
  });
});
