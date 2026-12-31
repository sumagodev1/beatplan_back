import { describe, expect, it } from 'vitest';
import { AppError } from '../../common/errors/app-error.js';
import { ReportQuery } from '../../contracts/builder.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { BuilderTexts } from './builder-texts.js';
import type { DatasetDef, SourceContext } from './builder-types.js';
import { CORE_DATASETS } from './datasets/core.js';
import { plan } from './query-plan.js';

/**
 * §4.2d (B8 and METERS): a limited distance is never added up, averaged, charted or rolled up over other records; the
 * builder refuses such a query when it is run and when a view with it is saved (both plan it).
 */
describe('query plan: the check-in distance (METERS)', () => {
  const ds = (key: string) => CORE_DATASETS.find((d) => d.key === key)!;
  const visit = ds('visit');
  // an employee dataset with the visits of each person as a relation (the core has none: the rule holds all the same)
  const people: DatasetDef = {
    ...ds('employee'),
    relations: [
      { key: 'visits', labels: { en: 'Visits', hi: 'विज़िट', mr: 'भेटी' }, dataset: 'visit', parent: '__user' },
    ],
  };
  const viewer = { permissions: { has: () => true }, modules: { has: () => true } };
  const ctx: SourceContext = {
    tenantId: '00000000-0000-4000-8000-000000000001',
    today: '2026-12-31',
    timezone: 'Asia/Kolkata',
    weekStart: 1,
    distance: { limitM: 1000, exact: () => Prisma.sql`false` },
  };
  const noRows = {
    tenantTerminology: { findMany: () => Promise.resolve([]) },
    $queryRaw: () => Promise.resolve([]),
  } as unknown as Tx;
  const issuesOf = async (d: DatasetDef, q: object) => {
    const texts = await BuilderTexts.load(noRows, 'en', [d, visit]);
    try {
      plan(d, ReportQuery.parse({ dataset: d.key, ...q }), viewer, ctx, texts, 'OWN', {
        related: (k) => (k === 'visit' ? visit : undefined),
        relatedOpen: () => true,
      });
      return [];
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return (e.details as { path: string; code: string }[]).map((x) => `${x.path} ${x.code}`);
    }
  };

  it('MIN and MAX of the limited value are answers; a chart series of them is refused', async () => {
    const grouped = { groupBy: [{ field: 'employee' }], aggregates: [{ fn: 'MAX', field: 'check_in_distance_m' }] };
    expect(await issuesOf(visit, grouped)).toEqual([]);
    expect(await issuesOf(visit, { ...grouped, chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0'] } })).toEqual([
      'chart.y.0 AGGREGATE_NOT_ALLOWED',
    ]);
    // a count of the rows is no distance: charted as ever
    expect(
      await issuesOf(visit, {
        groupBy: [{ field: 'employee' }],
        aggregates: [{ fn: 'COUNT' }],
        chart: { kind: 'BAR', x: 'employee', y: ['aggregate:0'] },
      }),
    ).toEqual([]);
  });

  it('SUM and AVG are refused for everybody', async () => {
    for (const fn of ['SUM', 'AVG'])
      expect(
        await issuesOf(visit, { groupBy: [{ field: 'employee' }], aggregates: [{ fn, field: 'check_in_distance_m' }] }),
      ).toEqual(['aggregates.0.fn AGGREGATE_NOT_ALLOWED']);
  });

  it('a rollup of the distance over other records is refused, a count of them is not', async () => {
    const cols = { columns: [{ field: 'name' }] };
    for (const fn of ['MIN', 'MAX', 'SUM', 'AVG'])
      expect(
        await issuesOf(people, { ...cols, rollups: [{ relation: 'visits', fn, field: 'check_in_distance_m' }] }),
      ).toEqual(['rollups.0.fn AGGREGATE_NOT_ALLOWED']);
    expect(await issuesOf(people, { ...cols, rollups: [{ relation: 'visits', fn: 'COUNT' }] })).toEqual([]);
  });
  it('positions of other records: no rollup of them, no limit on them, no rollup over location data (P11-B181)', async () => {
    const cols = { columns: [{ field: 'name' }] };
    for (const fn of ['MIN', 'MAX', 'COUNT'])
      expect(await issuesOf(people, { ...cols, rollups: [{ relation: 'visits', fn, field: 'check_in_lat' }] })).toEqual(
        ['rollups.0.field AGGREGATE_NOT_ALLOWED'],
      );
    for (const op of ['gt', 'lt'])
      expect(
        await issuesOf(people, {
          ...cols,
          rollups: [{ relation: 'visits', fn: 'COUNT', filters: [{ field: 'check_in_lat', op, value: 19 }] }],
        }),
      ).toEqual(['rollups.0.filters.0.field AGGREGATE_NOT_ALLOWED']);
    const located: DatasetDef = { ...people, relations: [{ ...people.relations![0]!, key: 'gps' }] };
    const texts = await BuilderTexts.load(noRows, 'en', [located, visit]);
    const refused = () =>
      plan(
        located,
        ReportQuery.parse({ dataset: located.key, ...cols, rollups: [{ relation: 'gps', fn: 'COUNT' }] }),
        viewer,
        ctx,
        texts,
        'STORED',
        {
          related: () => ({ ...visit, location: true }),
          relatedOpen: () => true,
        },
      );
    expect(refused).toThrow(AppError);
    try {
      refused();
    } catch (e) {
      expect((e as AppError).details).toEqual([
        expect.objectContaining({ path: 'rollups.0.relation', code: 'AGGREGATE_NOT_ALLOWED' }),
      ]);
    }
  });
});
