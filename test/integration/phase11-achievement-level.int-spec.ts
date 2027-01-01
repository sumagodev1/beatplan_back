import { vi } from 'vitest';
import { D, figureOrg, type FigureOrg, type Value } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Line = { typeCode: string; achievementPct: number | null; direction?: string; level?: string };
type Ranked = { rows: { key: { name: string }; values: Value[] }[]; columns: { code: string; direction: string }[] };
type Judged = [value: string | null, level: string | undefined, direction: string];

const ACHIEVED = 'target_achievement_pct';
const MOST = 'MOST_VISITS';
/** Everybody has a target of 10 000 visits for the week */
const DONE = { Under: 8000, Limit: 10_000, Barely: 10_001, Over: 12_000, Far: 14_001 } as const;
const PEOPLE = Object.keys(DONE) as (keyof typeof DONE)[];
/** As an allowed maximum (the KPI of the target says "lower is better"), with the seeded limits 80 and 60 */
const AS_LIMIT: Record<keyof typeof DONE, Judged> = {
  Under: ['80.00', 'GOOD', 'DOWN'],
  Limit: ['100.00', 'GOOD', 'DOWN'],
  // P11-B210: one visit too many is never "just kept"
  Barely: ['100.01', 'WARN', 'DOWN'],
  Over: ['120.00', 'WARN', 'DOWN'],
  Far: ['140.01', 'LOW', 'DOWN'],
};

/**
 * One achievement, one judgement (P11-B220): tiles, the rows and columns of a breakdown, the ranking and the two cards of
 * targets, for a target that is to be reached and for one that is an allowed maximum.
 */
describeDb('Phase 11 — the level of an achievement follows the direction of its target', () => {
  let h: Harness;
  let o: FigureOrg;
  let admin: WebSession;
  let head: WebSession;
  let visits: string;
  const card: Record<string, string> = {};

  const achieved = (v: Value): Judged => [v.value, v.level as string | undefined, v.direction as string];
  const tile = async (code: string, targetType: string, who: string) => {
    const r = await o.values(admin, { codes: [code], targetType, subject: { kind: 'USER', id: o.p[who]! } });
    return achieved(r.items[0]!);
  };
  const show = async <T>(key: string, config: object, filters: object = {}): Promise<T> => {
    await h.owner.dashboardWidget.update({ where: { id: card[key]! }, data: { config } });
    const r = await h
      .http()
      .post(`/api/v1/dashboards/widgets/${card[key]}/data`)
      .set(head.headers)
      .send({ period: { from: FIX.from, to: FIX.to }, ...filters });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.data as T;
  };
  const line = (x: Line | undefined): Judged => [x!.achievementPct!.toFixed(2), x!.level, x!.direction!];

  beforeAll(async () => {
    h = await createHarness();
    o = await figureOrg(h, 'ALV');
    const { tenantId } = o;
    await o.node('Team', 'Root');
    for (const name of PEOPLE) await o.person(name, 'Team');
    const formula = { kind: 'SUM' as const, numerator: { completed_visits: 1 }, scale: 1 };
    await o.kpi('x_most_visits', 'COUNT', [{ formula, from: '2026-11-01', direction: 'DOWN' }]);
    const types = await h.owner.masterValue.findMany({ where: { tenantId, list: { key: 'target_type' } } });
    visits = types.find((t) => (t.metadata as { kpiKey?: string }).kpiKey === 'completed_visits')!.code;
    await h.owner.masterValue.create({
      data: {
        ...{ tenantId, listId: types[0]!.listId, code: MOST, labels: { en: 'Most visits' }, sortOrder: 99 },
        metadata: { kpiKey: 'x_most_visits', unit: 'COUNT', aggregation: 'SUM' },
      },
    });
    const w = await h.owner.workflowDefinition.findFirstOrThrow({
      where: { tenantId, key: 'target', isPublished: true },
    });
    const known = { tenantId, kind: 'MONTH', startDate: D('2027-01-01') };
    const month =
      (await h.owner.planningPeriod.findFirst({ where: known })) ??
      (await h.owner.planningPeriod.create({ data: { ...known, endDate: D('2027-01-31') } }));
    for (const periodId of [o.f.periods.week, month.id])
      for (const typeCode of [MOST, visits]) {
        const t = await h.owner.target.create({
          data: {
            ...{ tenantId, periodId, workflowVersion: w.version, nodeId: o.n.Team!, typeCode, value: 50_000 },
            ...{ status: 'PUBLISHED', publishedAt: D('2027-01-02') },
          },
        });
        for (const name of PEOPLE)
          await h.owner.targetAllocation.create({
            data: { tenantId, targetId: t.id, userId: o.p[name]!, value: 10_000 },
          });
      }
    await addFixViewer(h, o.f, {
      ...{ name: 'head', mobile: '9000007950', places: [] },
      grants: [{ scope: 'ORG', keys: [...FIX_MANAGER_KEYS, 'dashboard.org.view', 'employee.record.view'] }],
    });
    for (const widgetKey of ['ranking', 'target_achievement', 'target_trend']) {
      const m = await h.owner.dashboardTemplate.findFirstOrThrow({ where: { tenantId, key: 'BUSINESS_HEAD' } });
      const x = await h.owner.dashboardWidget.create({
        data: { tenantId, templateId: m.id, widgetKey, sortOrder: 900, config: {} },
      });
      card[widgetKey] = x.id;
    }
    admin = await o.start();
    for (const name of PEOPLE) await o.fact(name, 'Team', '2027-01-05', { completedVisits: DONE[name] });
    head = await webLogin(h, o.f.T.code, '9000007950', DEMO_PASSWORD);
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  it('tiles: an allowed maximum is kept up to 100 and never good above it', async () => {
    for (const who of PEOPLE) expect(await tile(ACHIEVED, MOST, who), who).toEqual(AS_LIMIT[who]);
  });

  it('a target that is to be reached is judged as before', async () => {
    for (const who of PEOPLE) expect((await tile(ACHIEVED, visits, who)).slice(1), who).toEqual(['GOOD', 'UP']);
  });

  it('the gap to an allowed maximum is what is left of it: more is better', async () => {
    expect(await tile('gap', MOST, 'Under')).toEqual(['2000.00', undefined, 'UP']);
    expect(await tile('gap', visits, 'Under')).toEqual(['2000.00', undefined, 'DOWN']);
  });

  it('a breakdown: every row, and the column', async () => {
    const r = await o.parts(admin, {
      ...{ by: 'PEOPLE', codes: [ACHIEVED], targetType: MOST, subject: { kind: 'NODE', id: o.n.Team! } },
    });
    expect(Object.fromEntries(r.rows.map((x) => [x.key.name!, achieved(x.values[0]!)]))).toEqual(AS_LIMIT);
    expect((r as unknown as Ranked).columns[0]!.direction).toBe('DOWN');
    // the team: 54 002 of 50 000
    expect(achieved(r.totals[0]!)).toEqual(['108.00', 'WARN', 'DOWN']);
  });

  it('a ranking: the best of an allowed maximum is whoever used the least of it', async () => {
    const only = async (code: string) => {
      const where = { tenantId: o.tenantId, list: { key: 'target_type' } };
      await h.owner.masterValue.updateMany({ where, data: { active: false } });
      await h.owner.masterValue.updateMany({ where: { ...where, code }, data: { active: true } });
    };
    // nobody else has a target, and who has no value comes last in both orders
    const names = async (direction: string) => {
      const config = { code: ACHIEVED, direction, length: 5, minBase: 0, period: null };
      const r = await show<Ranked>('ranking', config);
      return r.rows.map((x) => [x.key.name, x.values[0]!.level]);
    };
    try {
      await only(MOST);
      const best = PEOPLE.map((x) => [x, AS_LIMIT[x][1]]);
      expect(await names('FIRST')).toEqual(best);
      expect(await names('LAST')).toEqual([...best].reverse());
      await only(visits);
      expect((await names('FIRST')).map(([name]) => name)).toEqual([...PEOPLE].reverse());
    } finally {
      await h.owner.masterValue.updateMany({
        where: { tenantId: o.tenantId, list: { key: 'target_type' } },
        data: { active: true },
      });
    }
  });

  it('the cards of targets say the same as the tiles', async () => {
    for (const who of PEOPLE) {
      const filter = { userId: o.p[who]! };
      const a = await show<{ items: Line[] }>('target_achievement', { types: [], periodKind: 'WEEK' }, filter);
      const of = (code: string) => line(a.items.find((i) => i.typeCode === code));
      expect(of(MOST), who).toEqual(AS_LIMIT[who]);
      expect(of(visits).slice(1), who).toEqual(['GOOD', 'UP']);
      const t = await show<{ points: Line[] }>('target_trend', { type: MOST, months: 3 }, filter);
      expect(line(t.points.at(-1)), who).toEqual(AS_LIMIT[who]);
      // no target, no judgement
      expect(t.points[0]).not.toHaveProperty('level');
    }
  });

  it('the limits of the organization decide; without them nobody is judged, also not on the cards', async () => {
    const kpi = { tenantId: o.tenantId, code: ACHIEVED };
    const { id } = await h.owner.kpiDefinition.findFirstOrThrow({ where: kpi });
    const before = await h.owner.kpiVersion.findMany({ where: { kpiId: id } });
    const both = async (who: keyof typeof DONE) => {
      const config = { types: [MOST], periodKind: 'WEEK' };
      const a = await show<{ items: Line[] }>('target_achievement', config, { userId: o.p[who]! });
      return [(await tile(ACHIEVED, MOST, who))[1], a.items[0]!.level];
    };
    const limits = async (thresholds: object | null) => {
      for (const v of before) {
        const { thresholds: _, ...rest } = v.definition as Record<string, unknown>;
        const definition = { ...rest, ...(thresholds ? { thresholds } : {}) } as object;
        await h.owner.kpiVersion.update({ where: { id: v.id }, data: { definition } });
      }
    };
    try {
      // good from 120, warn from 110 on: so much better than a maximum is 80 and 90
      await limits({ good: 120, warn: 110 });
      expect([await both('Under'), await both('Limit')]).toEqual([
        ['GOOD', 'GOOD'],
        ['LOW', 'LOW'],
      ]);
      await limits({ good: 100, warn: 90 });
      expect([await both('Limit'), await both('Barely'), await both('Over')]).toEqual([
        ['GOOD', 'GOOD'],
        ['WARN', 'WARN'],
        ['LOW', 'LOW'],
      ]);
      await limits(null);
      expect(await both('Over')).toEqual([undefined, undefined]);
    } finally {
      for (const v of before)
        await h.owner.kpiVersion.update({ where: { id: v.id }, data: { definition: v.definition as object } });
    }
  });

  // last: the second KPI stays
  it('another KPI of the same kind does not judge the cards, they go by the one the tile shows', async () => {
    const formula = { kind: 'TARGET' as const, numerator: { actual: 1 }, denominator: { target: 1 }, scale: 100 };
    const thresholds = { good: 20, warn: 10 };
    await o.kpi('a_second_share', 'PERCENT', [{ formula, from: '2026-11-01', thresholds }]);
    const first = { tenantId: o.tenantId, code: 'a_second_share' };
    await h.owner.kpiDefinition.updateMany({ where: first, data: { sortOrder: -1 } });
    for (const who of PEOPLE) {
      const a = await show<{ items: Line[] }>(
        'target_achievement',
        { types: [MOST], periodKind: 'WEEK' },
        { userId: o.p[who]! },
      );
      expect(line(a.items[0]), who).toEqual(AS_LIMIT[who]);
    }
  });
});
