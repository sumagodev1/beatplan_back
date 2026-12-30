import { describe, expect, it } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { FigureReader } from '../kpi/figure-reader.js';
import type { ReportAccess } from './report-access.js';
import { ReportReader } from './report-reader.js';
import type { ColumnDef, ReportDataset, ReportRun } from './report-types.js';

const reader = new ReportReader({} as ReportAccess, {} as FigureReader);
const column = (over: Partial<ColumnDef> = {}): ColumnDef => ({
  key: 'action',
  labels: { en: 'Action', hi: '', mr: '' },
  type: 'TEXT',
  ...over,
});
const run = (columns: ColumnDef[], gates: [string, unknown][] = []) =>
  ({ def: { viewKeys: [PERM.auditView], columns }, columnOpen: new Map(gates) }) as unknown as ReportRun;
const records: ReportDataset = {
  key: 'test.records',
  subject: 'RECORD',
  open: () => Prisma.sql`s.kind = ${'mine'}`,
  search: ['action'],
  columns: ['action'],
  filters: [],
  source: () => Prisma.sql`SELECT 1`,
};
const rows = (r: ReportRun, q?: string) => reader.rows({} as Tx, r, records, q);

describe('rows that belong to no person', () => {
  it('shows only what the dataset opens, also when something is searched', async () => {
    for (const q of [undefined, '50%_']) {
      const sql = await rows(run([column()]), q);
      expect(sql.sql).toMatch(/WHERE s\.kind = \?/);
      expect(sql.values).toEqual(['mine', ...(q ? ['%50\\%\\_%'] : [])]);
    }
  });

  it('refuses columns that only the person of a row could open', async () => {
    await expect(rows(run([column({ requires: [PERM.gpsTimelineView] })]))).rejects.toThrow(/test\.records/);
    await expect(rows(run([column()], [['action', {}]]))).rejects.toThrow(/test\.records/);
  });
});
