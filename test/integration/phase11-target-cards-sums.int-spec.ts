import { vi } from 'vitest';
import { sumOfTargets } from '../../src/insights/widgets/target-cards.js';
import { D, figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Item = Parameters<typeof sumOfTargets>[0][number];
type Shown = Omit<Item, 'type'> & { from?: string; direction?: string; level?: string };
type Period = { id: string; from: string; to: string };

const WEEK = { from: FIX.from, to: FIX.to };
const MONTHS = ['2026-11-01', '2026-12-01', '2027-01-01'];
const GPS = 'gps.timeline.view';
/** type of target → KPI, aggregation, direction of the KPI */
const TYPES = {
  VISITS: ['completed_visits', 'SUM', 'UP'],
  KM: ['distance_travelled', 'SUM', 'UP'],
  MOST: ['x_most', 'SUM', 'DOWN'],
  SHARE: ['x_share', 'SUM', 'UP'],
  ORDERS: ['x_orders', 'SUM', 'UP'],
  KM_AVG: ['distance_travelled', 'AVG', 'UP'],
  COVER: ['coverage_pct', 'SUM', 'UP'],
  NOTHING: ['no_such_kpi', 'SUM', 'UP'],
} as const;
type Type = keyof typeof TYPES;
const ALL = Object.keys(TYPES) as Type[];
const PEOPLE = Array.from({ length: 12 }, (_, i) => `P${i}`);

/**
 * P11-B224: a sum of people is added up by the database, by rules that the figures of one person have too. So every sum
 * is compared with the sum of what the achievement route says about each person, over what can go wrong: 2 decimals for
 * each person before anything is added, a division without a base, location data that was deleted or is not open, a
 * measure that is not counted yet, an allowed maximum, frozen values, people without work, the caller among them.
 */
describeDb('Phase 11 — the sum of many targets is the sum of what each one says', () => {
  let h: Harness;
  let o: FigureOrg;
  const s: Record<string, WebSession> = {};
  const card: Record<string, string> = {};
  const periods: Record<string, Period> = {};
  /** Everybody with a place in the territory */
  const inside = PEOPLE.filter((_, i) => i !== 3);
  let caller: string;
  let alone: string;

  const ask = async (who: string, key: string, body: object) => {
    const r = await h
      .http()
      .post(`/api/v1/dashboards/widgets/${card[key]}/data`)
      .set(s[who]!.headers)
      .send({ period: WEEK, ...body });
    expect(r.status, `${who} ${key} ${JSON.stringify(r.body)}`).toBe(200);
    return r.body.data.data as { count?: number; items?: Shown[]; points?: Shown[]; closed?: boolean };
  };
  const route = async (who: string, userId: string, p: Period): Promise<Item[]> => {
    const r = await h
      .http()
      .get(`/api/v1/admin/targets/achievement?periodId=${p.id}&userId=${userId}`)
      .set(s[who]!.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.items as Item[];
  };
  /** The sum of the route's answers about these people, by type; `plans`: a trend has no planned side */
  const expected = async (who: string, ids: string[], p: Period, plans = true) => {
    const parts: Item[] = [];
    for (const id of ids) parts.push(...(await route(who, id, p)));
    const out: Record<string, unknown> = {};
    for (const t of ALL) {
      const mine = parts.filter((i) => i.typeCode === t);
      if (mine.length) out[t] = values(sumOfTargets(mine, TYPES[t][2]), plans);
    }
    return out;
  };
  const values = (i: Shown | Item, plans = true) => [
    ...[i.target, i.actual, i.gap, i.achievementPct, i.reason ?? (i.achievementPct === null ? 'NO_BASE' : undefined)],
    ...(plans ? [i.planned] : []),
  ];
  const byType = (items: Shown[]) => Object.fromEntries(items.map((i) => [i.typeCode, values(i)]));

  const targets = async (p: Period, n: number) => {
    const { tenantId } = o;
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'target', isPublished: true },
    });
    for (const [k, typeCode] of ALL.entries())
      // two targets reach the same people: shares are added, of an average the nearest counts
      for (const [node, every] of [
        ['Team', 1],
        ['Root', 4],
      ] as const) {
        const t = await h.owner.target.create({
          data: {
            ...{ tenantId, periodId: p.id, workflowVersion: w.version, nodeId: o.n[node]!, typeCode, value: 5000 },
            ...{ status: 'PUBLISHED', publishedAt: D('2026-11-01') },
          },
        });
        await h.owner.targetAllocation.createMany({
          data: PEOPLE.flatMap((name, i) =>
            i % every || (i + k + n) % 7 === 6
              ? []
              : [{ tenantId, targetId: t.id, userId: o.p[name]!, value: i === 8 ? 0 : 10.25 + i * 3 }],
          ),
        });
        if (every === 1)
          await h.owner.targetAllocation.createMany({
            data: [caller, alone].map((userId) => ({ tenantId, targetId: t.id, userId, value: 7.5 })),
          });
      }
  };

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'TCS');
    const { tenantId } = o;
    await o.node('Team', 'Root');
    await o.node('TerrEast', 'Area');
    await o.node('TerrWest', 'Area');
    for (const name of PEOPLE) await o.person(name, 'Team');
    for (const name of inside) await o.place(o.p[name]!, 'TerrEast');
    const from = '2026-11-01';
    const sum = (key: string) => ({ kind: 'SUM' as const, numerator: { [key]: 1 }, scale: 1 });
    await o.kpi('x_most', 'COUNT', [{ formula: sum('missed_visits'), from, direction: 'DOWN' }]);
    await o.kpi('x_orders', 'COUNT', [{ formula: sum('outcome:ORDER_BOOKED'), from }]);
    await o.kpi('x_share', 'PERCENT', [
      {
        formula: {
          ...{ kind: 'RATIO' as const, scale: 100 },
          ...{ numerator: { completed_visits: 1, unplanned_visits: -0.333 }, denominator: { planned_visits: 1 } },
        },
        from,
      },
    ]);
    const list = await h.owner.masterValue.findFirstOrThrow({ where: { tenantId, list: { key: 'target_type' } } });
    await h.owner.masterValue.createMany({
      data: ALL.map((code, i) => ({
        ...{ tenantId, listId: list.listId, code, labels: { en: code }, sortOrder: 80 + i },
        metadata: { kpiKey: TYPES[code][0], aggregation: TYPES[code][1], unit: 'COUNT' },
      })),
    });
    const keys = [...FIX_MANAGER_KEYS.filter((k) => k !== GPS), 'dashboard.org.view'];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]['grants']> = {
      head: [{ scope: 'ORG', keys: [...keys, GPS] }],
      blind: [{ scope: 'ORG', keys }],
      // the work is open only for the own team, and so are the figures
      part: [
        { scope: 'ORG', keys: [...keys.filter((k) => k !== 'visit.record.view'), GPS] },
        { scope: 'OWN', keys: ['visit.record.view'] },
      ],
    };
    const id: Record<string, string> = {};
    for (const [i, [name, grants]] of Object.entries(viewers).entries())
      id[name] = await addFixViewer(h, o.f, { name, mobile: `900000796${i}`, places: [], grants });
    // a target of one's own among those that are added
    caller = id.head!;
    await o.place(caller, 'TerrEast');
    // the only person of another territory asks about it, without the key of location data
    alone = id.blind!;
    await o.place(alone, 'TerrWest');

    periods.week = { id: o.f.periods.week, ...WEEK };
    for (const first of MONTHS) {
      const end = new Date(Date.UTC(Number(first.slice(0, 4)), Number(first.slice(5, 7)), 0));
      const key = { tenantId, kind: 'MONTH', startDate: D(first) };
      const p = await h.owner.planningPeriod.upsert({
        where: { tenantId_kind_startDate: key },
        create: { ...key, endDate: end },
        update: {},
      });
      periods[first] = { id: p.id, from: first, to: end.toISOString().slice(0, 10) };
    }
    for (const [n, p] of Object.values(periods).entries()) await targets(p, n);

    const board = await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId, key: 'BUSINESS_HEAD' } });
    const add = async (key: string, widgetKey: string, config: object) => {
      const w = await h.owner.dashboardWidget.create({
        data: { tenantId, templateId: board.id, widgetKey, sortOrder: 900, config },
      });
      card[key] = w.id;
    };
    await add('week', 'target_achievement', { types: ALL, periodKind: 'WEEK' });
    await add('month', 'target_achievement', { types: ALL, periodKind: 'MONTH' });
    for (const t of ALL) await add(t, 'target_trend', { type: t, months: 3 });

    s.admin = await o.start();
    Object.assign(o.p, { caller, alone });
    for (const [i, name] of [...PEOPLE, 'caller', 'alone'].entries()) {
      if (i === 5) continue; // no work at all
      for (const [d, day] of ['2026-11-10', '2026-12-10', '2026-12-11', '2027-01-04', '2027-01-05'].entries())
        await o.fact(name, 'Team', day, {
          ...{ completedVisits: (i * 3 + d) % 8, plannedVisits: i === 7 ? 0 : 3 + (i % 4), unplannedVisits: i % 3 },
          ...{ missedVisits: i % 5, tasksDue: 1 },
          // thousandths: rounded for each person, not once at the end; November was deleted, for most people
          distanceKm: d === 0 && i % 4 ? null : i === 2 ? 0 : 1.115 * (i + 1) + d * 0.003,
          // in December the outcome was not counted yet for two
          dyn: d === 1 && (i === 1 || i === 6) ? {} : { 'outcome:ORDER_BOOKED': (i + d) % 4 },
        });
    }
    for (const [i, name] of Object.keys(viewers).entries())
      s[name] = await webLogin(h, o.f.T.code, `900000796${i}`, DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  const compare = async (who: string, area = 'TerrEast') => {
    const filters = { territoryNodeId: o.n[area] };
    const people = area === 'TerrEast' ? [...inside.map((n) => o.p[n]!), caller] : [alone];
    const week = await ask(who, 'week', filters);
    expect(byType(week.items!)).toEqual(await expected(who, people, periods.week!));
    const month = await ask(who, 'month', filters);
    expect(byType(month.items!)).toEqual(await expected(who, people, periods['2027-01-01']!));
    const trend: Record<string, unknown[]> = {};
    const each: Record<string, unknown[]> = {};
    for (const first of MONTHS) {
      const e = await expected(who, people, periods[first]!, false);
      for (const t of ALL) (each[t] ??= []).push(e[t]);
    }
    for (const t of ALL) trend[t] = (await ask(who, t, filters)).points!.map((p) => values(p, false));
    expect(trend).toEqual(each);
    return { week, month, trend };
  };

  it('the head of the organization, whose own target is one of them', async () => {
    const { week, trend } = await compare('head');
    expect(week.count).toBe(inside.length + 1);
    const line = Object.fromEntries(week.items!.map((i) => [i.typeCode, i]));
    // what the comparison must have met, so that it says something
    expect(line.KM!.actual).toBeGreaterThan(0);
    expect(line.KM_AVG!.reason).toBe('NO_BASE');
    expect([line.MOST!.direction, line.VISITS!.direction]).toEqual(['DOWN', 'UP']);
    expect(line.VISITS!.planned).toBeGreaterThan(0);
    expect(trend.KM!.map((p) => (p as unknown[])[4])).toEqual(['RETENTION', undefined, undefined]);
    expect(trend.ORDERS!.map((p) => (p as unknown[])[4])).toEqual([undefined, 'BUILDING', undefined]);
  });

  it('without the key of location data, and with work that is open only for oneself', async () => {
    const blind = await compare('blind');
    expect(blind.week.items!.find((i) => i.typeCode === 'KM')).toMatchObject({ actual: null, reason: 'NOT_OPEN' });
    const part = await compare('part');
    expect(part.week.items!.find((i) => i.typeCode === 'VISITS')).toMatchObject({ actual: null, reason: 'NOT_OPEN' });
    expect(part.week.items!.find((i) => i.typeCode === 'KM')!.actual).toBeGreaterThan(0);
  });

  it('the own part follows the rule of the own figures: they need no key', async () => {
    const { week } = await compare('blind', 'TerrWest');
    expect([week.count, week.items!.find((i) => i.typeCode === 'KM')!.actual]).toEqual([1, expect.any(Number)]);
    const other = await compare('head', 'TerrWest');
    expect(other.week.items!.map((i) => i.actual)).toEqual(week.items!.map((i) => i.actual));
  });

  // last: the week stays closed
  it('a closed week: frozen values first, the plan of its copy, and whoever the closure did not count as today', async () => {
    const { tenantId } = o;
    await h.owner.planningPeriod.update({
      where: { id: periods.week!.id },
      data: { status: 'CLOSED', closedAt: new Date() },
    });
    for (const [i, name] of PEOPLE.entries()) {
      if (i % 5 === 4) continue;
      await o.fact(name, 'Team', '2027-01-05', { completedVisits: 1, plannedVisits: 20 + i }, 'CLOSED');
      await h.owner.kpiSnapshot.createMany({
        data: (['completed_visits', 'distance_travelled', 'x_most'] as const).map((kpiCode, k) => ({
          ...{ tenantId, periodId: periods.week!.id, subjectKind: 'USER', subjectId: o.p[name]!, kpiCode },
          targetValue: i % 2 ? 40 + i : null,
          actualValue: (i + k) % 4 === 3 ? null : 2.37 + i,
          frozen: i !== 1,
        })),
      });
    }
    const open = await compare('blind');
    const { week } = await compare('head');
    expect(week.closed).toBe(true);
    const planned = (x: typeof week) => x.items!.find((i) => i.typeCode === 'VISITS')!.planned;
    expect(planned(week)).toBeGreaterThan(200);
    expect(open.week.closed).toBe(true);
  });
});
