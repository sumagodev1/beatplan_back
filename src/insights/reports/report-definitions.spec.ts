import { logger } from '../../common/logging/logger.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { ReportDatasets } from './report-datasets.js';
import { ReportDefinitions } from './report-definitions.js';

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
      });
      const tx = {
        reportDefinition: { findMany: () => Promise.resolve([row('RPT-98'), row('RPT-99')]) },
        reportSetting: { findMany: () => Promise.resolve([]) },
      } as unknown as Tx;
      const d = new ReportDefinitions(new ReportDatasets());
      expect(await d.load(tx)).toEqual([]);
      expect(await d.load(tx)).toEqual([]);
      expect(warn.mock.calls.map(([x]) => (x as { report: string }).report)).toEqual(['RPT-98', 'RPT-99']);
    } finally {
      warn.mockRestore();
    }
  });
});
