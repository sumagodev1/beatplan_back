import type { z } from 'zod';
import { ReportRunRequest } from '../../src/contracts/insights.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import type { ReportCursor } from '../../src/insights/reports/report-reader.js';
import { ReportsService } from '../../src/insights/reports/reports.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Harness } from './harness.js';

type Batch = Awaited<ReturnType<ReportsService['batch']>>;

/** What the export of B7b does: prepare, then rows by part and batch, in the state and rights of one request. */
export async function reportFile(
  h: Harness,
  who: { tenantId: string; userId: string },
  code: string,
  input: z.input<typeof ReportRunRequest>,
  limit: number,
) {
  const reports = h.app.get(ReportsService);
  const access = h.app.get(ExportAccessService);
  return h.app.get(PrismaService).withTenant(who.tenantId, async (tx) => {
    const v = await access.viewer(tx, who.tenantId, who.userId);
    if ('code' in v) throw new Error(v.code);
    return access.as(v, async () => {
      const c = await h.app.get(FiguresService).context(tx, v.auth, v.authz, v.modules, new Date());
      const asked = await reports.prepare(tx, c, code, ReportRunRequest.parse(input), 'EXPORT');
      const { report, parts, reordered, narrower } = reports.file(asked);
      const rows: Batch['rows'] = [];
      let batches = 0;
      const located = new Set<string>();
      for (const part of parts) {
        let after: ReportCursor | null = null;
        do {
          const b: Batch = await reports.batch(tx, report, { q: input.q, part, after, limit });
          rows.push(...b.rows);
          for (const id of b.located ?? []) located.add(id);
          after = b.next;
          batches++;
        } while (after);
      }
      return {
        rows,
        batches,
        located: [...located],
        parts,
        reordered,
        narrower,
        totals: await reports.totals(tx, report, { q: input.q }),
      };
    });
  });
}
