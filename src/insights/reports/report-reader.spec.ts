import { describe, expect, it } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { FigureReader } from '../kpi/figure-reader.js';
import type { ReportAccess } from './report-access.js';
import { ReportDatasets } from './report-datasets.js';
import { addTotals, ReportReader } from './report-reader.js';
import type { ColumnDef, ReportDataset, ReportDef, ReportRun } from './report-types.js';

const records: ReportDataset = {
  key: 'test.records',
  subject: 'RECORD',
  open: () => Prisma.sql`s.kind = ${'mine'}`,
  subjects: () => ({ userIds: [], customerIds: [] }),
  customers: () => null,
  search: ['action'],
  applies: ['BEAT'],
  columns: ['action', 'who'],
  filters: [],
  source: () => Prisma.sql`SELECT 1`,
};
const column = (over: Partial<ColumnDef> = {}): ColumnDef => ({
  key: 'action',
  labels: { en: 'Action' },
  type: 'TEXT',
  ...over,
});
const definition = (over: Partial<ReportDef> = {}) =>
  ({
    dataset: records.key,
    viewKeys: [PERM.auditView],
    columns: [column(), column({ key: 'day', type: 'DATE' })],
    filters: [],
    pickers: ['BEAT'],
    ...over,
  }) as unknown as ReportDef;

describe('totals of a long period, added up from its parts', () => {
  const part = (count: number, values: Record<string, string | null>, x: object = {}) => ({
    count,
    values,
    reasons: {},
    hidden: false,
    changed: false,
    behind: [],
    people: [],
    unsure: null,
    ...x,
  });

  it('adds exactly, and names everybody once', () => {
    const t = addTotals([
      part(2, { km: '0.1', done: '9007199254740993' }, { people: ['a', 'b'], behind: ['a'] }),
      part(3, { km: '0.2', done: '1' }, { people: ['b', 'c'], hidden: true }),
    ]);
    expect(t).toEqual({
      count: 5,
      values: { km: '0.3', done: '9007199254740994' },
      reasons: {},
      hidden: true,
      changed: false,
      behind: ['a'],
      people: ['a', 'b', 'c'],
      unsure: null,
    });
  });

  it('an unknown part makes the sum unknown; what is gone wins over what is still coming', () => {
    const gone = part(1, { km: null }, { reasons: { km: 'RETENTION' } });
    const coming = part(1, { km: null }, { reasons: { km: 'BUILDING' } });
    const known = part(1, { km: '5' });
    expect(addTotals([known, coming])).toMatchObject({ values: { km: null }, reasons: { km: 'BUILDING' } });
    expect(addTotals([coming, known, gone])).toMatchObject({ values: { km: null }, reasons: { km: 'RETENTION' } });
    expect(addTotals([known, part(0, {}, { unsure: 'BUILDING' })]).unsure).toBe('BUILDING');
    expect(addTotals([part(0, {}, { unsure: 'RETENTION' }), part(0, {}, { unsure: 'BUILDING' })]).unsure).toBe(
      'RETENTION',
    );
  });

  it('closed values say so only when there is nothing else', () => {
    const closed = part(1, { km: null }, { reasons: { km: 'SCOPE' }, hidden: true });
    expect(addTotals([closed, part(1, { km: '5' })])).toMatchObject({ values: { km: '5' }, reasons: {} });
    expect(addTotals([closed, part(0, { km: '0' })])).toMatchObject({ values: { km: null }, reasons: { km: 'SCOPE' } });
  });
});

describe('rows that belong to no person', () => {
  it('shows only what the dataset opens, also when something is searched', async () => {
    const reader = new ReportReader({} as ReportAccess, {} as FigureReader);
    for (const q of [undefined, '50%_']) {
      const { sql } = await reader.rows({} as Tx, { def: definition() } as unknown as ReportRun, records, q);
      expect(sql.sql).toMatch(/WHERE s\.kind = \?/);
      expect(sql.values).toEqual(['mine', ...(q ? ['%50\\%\\_%'] : [])]);
    }
  });

  it('is not registered without a rule who sees a row, not even behind groups', () => {
    const open = { ...records, open: undefined } as unknown as ReportDataset;
    expect(() => new ReportDatasets().register(open)).toThrow(/who may see/);
    const grouped = { key: 'g', columns: [], filters: [], groups: { of: open, sql: () => Prisma.sql`` } };
    expect(() => new ReportDatasets().register(grouped)).toThrow(/who may see/);
    const inner = { ...grouped, groups: { ...grouped.groups, of: records } };
    const twice = { ...grouped, key: 'gg', groups: { ...grouped.groups, of: inner } } as unknown as ReportDataset;
    expect(() => new ReportDatasets().register(twice)).toThrow(/groups the groups/);
  });

  it('leaves out a definition that would need the person of a row', () => {
    const datasets = new ReportDatasets();
    datasets.register(records);
    datasets.register({ key: 'g', columns: ['action'], filters: [], groups: { of: records, sql: () => Prisma.sql`` } });
    expect(datasets.complete(definition())).toBe(true);
    const wrong: Partial<ReportDef>[] = [
      { viewKeys: [PERM.auditView, PERM.gpsTimelineView] },
      { columns: [column({ requires: [PERM.auditExport] })] },
      { columns: [column({ kpi: 'visits_completed' })] },
      { columns: [column({ key: 'who', type: 'PERSON' })] },
      { columns: [column({ key: 'person', type: 'PERSON' })] },
      ...(['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE', 'CUSTOMER'] as const).map((k) => ({ pickers: [k] })),
      { dataset: 'g', columns: [column()], pickers: ['EMPLOYEE'] },
    ];
    for (const w of wrong) expect(datasets.complete(definition(w)), JSON.stringify(w)).toBe(false);
  });
});
