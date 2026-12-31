import { logger } from '../../common/logging/logger.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { ReportDatasets } from './report-datasets.js';
import { ReportDefinitions } from './report-definitions.js';
import type { PermissionCatalogueService } from '../../rbac/catalogue.service.js';
import { STANDARD_REPORTS } from '../../../prisma/seed-reports.js';
import { type ColumnDef, type Labels, metersMisuse, type ReportDef } from './report-types.js';

const noKeys = { load: () => Promise.resolve({ byKey: new Map() }) } as unknown as PermissionCatalogueService;

describe('ReportDefinitions', () => {
  it('leaves a report out whose definition does not fit its dataset, and names it once in the log', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const row = (code: string) => ({
        code,
        dataset: 'nobody.has.this',
        defaultSort: { key: 'day', dir: 'ASC' },
        columns: [],
        filters: [],
        viewKeys: [],
      });
      const tx = {
        reportDefinition: { findMany: () => Promise.resolve([row('RPT-98'), row('RPT-99')]) },
        reportSetting: { findMany: () => Promise.resolve([]) },
      } as unknown as Tx;
      const d = new ReportDefinitions(new ReportDatasets(), noKeys);
      expect(await d.load(tx)).toEqual([]);
      expect(await d.load(tx)).toEqual([]);
      expect(warn.mock.calls.map(([x]) => (x as { report: string }).report)).toEqual(['RPT-98', 'RPT-99']);
    } finally {
      warn.mockRestore();
    }
  });

  it('takes the texts of codes from the module that registered them; without one the report is left out', async () => {
    const datasets = new ReportDatasets();
    datasets.register({ key: 'x', columns: ['type'], filters: [], source: () => Prisma.sql`SELECT 1` });
    const def = {
      dataset: 'x',
      columns: [{ key: 'type', labels: { en: 'Type' }, type: 'LABEL', texts: 'kinds' }],
      filters: [],
    } as unknown as ReportDef;
    expect(datasets.complete(def)).toBe(false);

    datasets.registerTexts('kinds', () =>
      Promise.resolve(
        new Map<string, Partial<Labels>>([
          ['b', { en: 'Bee', hi: 'बी' }],
          ['a', { en: 'Ay' }],
          ['c', {}],
        ]),
      ),
    );
    expect(datasets.complete(def)).toBe(true);
    const texts = await new ReportDefinitions(datasets, noKeys).texts({} as Tx, 'hi', [def]);
    expect([...texts.values(def.columns[0]!)]).toEqual([
      ['b', 'बी'],
      ['a', 'Ay'],
      ['c', 'c'],
    ]);
    expect(() => datasets.registerTexts('kinds', () => Promise.resolve(new Map()))).toThrow(/twice/);
  });
});

describe('METERS (§4.2d)', () => {
  const col = (key: string, x: object = {}) => ({ key, labels: { en: key }, type: 'METERS', ...x }) as ColumnDef;
  it('is never added up: a total, a KPI or a series of the chart over it leaves the definition out', () => {
    const def = (columns: ColumnDef[], series: string[] = ['count']) =>
      ({ columns, chart: { kind: 'BAR', by: 'DAY', series }, detail: null }) as unknown as ReportDef;
    expect(metersMisuse(def([col('d')]))).toEqual([]);
    expect(metersMisuse(def([col('d', { total: 'SUM' })]))).toEqual(['d']);
    expect(metersMisuse(def([col('d', { kpi: 'avg_distance' })]))).toEqual(['d']);
    expect(metersMisuse(def([col('d')], ['count', 'd']))).toEqual(['d']);
    // the standard reports have none
    for (const r of STANDARD_REPORTS) expect(metersMisuse(r as unknown as ReportDef), r.code).toEqual([]);
  });
});
