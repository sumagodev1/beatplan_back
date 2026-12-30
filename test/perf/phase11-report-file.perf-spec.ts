import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { inject } from 'vitest';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { ReportRunRequest } from '../../src/contracts/insights.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { FiguresService } from '../../src/insights/kpi/figures.service.js';
import type { ReportCursor } from '../../src/insights/reports/report-reader.js';
import { ReportsService } from '../../src/insights/reports/reports.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

const N = Number(process.env.PERF_FILE_PEOPLE ?? 5_000);
const PER = Number(process.env.PERF_FILE_CUSTOMERS_PER_PERSON ?? 20);
/** Rows per batch of an export (B7b) */
const BATCH = Number(process.env.PERF_FILE_BATCH ?? 2_000);
/** One batch is one transaction of the export job */
const BATCH_MS = Number(process.env.PERF_FILE_BATCH_CEILING_MS ?? 10_000);
/** As phase11-reports.perf-spec: `build` stops after the data, `measure` uses what `build` left in PERF_STATE */
const STAGE = process.env.PERF_STAGE;
const STATE = process.env.PERF_STATE ?? '';
type State = { tenantId: string; adminId: string; today: IsoDay };

/**
 * A file of RPT-10 (PHASE11_CONTRACT §4.2b): its rows are no days, so it is one part, and every batch calculates the
 * coverage of all customers again. How long is one batch, and the whole file?
 */
describeDb(`Phase 11 stress — a file of RPT-10 with ${N * PER} customers`, () => {
  let h: Harness;
  let s: State;

  beforeAll(async () => {
    h = await createHarness();
    if (STAGE === 'measure') {
      s = JSON.parse(readFileSync(STATE, 'utf8')) as State;
      return;
    }
    const A = await seedTestTenant(h, 'P11RF');
    const T = A.tenantId;
    const admin = await h.owner.user.findFirstOrThrow({ where: { tenantId: T, email: A.adminEmail } });
    s = { tenantId: T, adminId: admin.id, today: A.today };
    const c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    try {
      await c.query("SET statement_timeout = '240s'");
      await c.query('SET session_replication_role = replica');
      await c.query(
        `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, reports_to_user_id, updated_at)
         SELECT gen_random_uuid(), $1, 'PF-' || g, 'Perf ' || g, '6' || lpad(g::text, 9, '0'), $2, now()
           FROM generate_series(1, ${N}) g`,
        [T, A.managerId],
      );
      await c.query(
        `INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
         SELECT gen_random_uuid(), $1, 'ORG_REPORTING', $2, id, true, DATE '2026-01-01'
           FROM users WHERE tenant_id = $1 AND employee_code LIKE 'PF-%'`,
        [T, A.nodeIds.ORG_REPORTING!.team],
      );
      await c.query(
        `INSERT INTO customers (id, tenant_id, code, name, status, assigned_user_id, source, visit_every_days, created_at, updated_at)
         SELECT gen_random_uuid(), $1, 'PFC-' || u.employee_code || '-' || g, 'C ' || g, 'ACTIVE', u.id, 'SYSTEM', 14,
                '2026-01-01', now()
           FROM users u CROSS JOIN generate_series(1, ${PER}) g WHERE u.tenant_id = $1 AND u.employee_code LIKE 'PF-%'`,
        [T],
      );
      await c.query(
        `INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, valid_from)
         SELECT gen_random_uuid(), $1, id, assigned_user_id, created_at FROM customers
          WHERE tenant_id = $1 AND code LIKE 'PFC-%'`,
        [T],
      );
      await c.query(
        `INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version, productive)
         SELECT gen_random_uuid(), $1, id, assigned_user_id, $2::date - (abs(hashtext(id::text || k)) % 60), 1, 'COMPLETED', 1, true
           FROM customers CROSS JOIN generate_series(1, 4) k WHERE tenant_id = $1 AND code LIKE 'PFC-%'`,
        [T, A.today],
      );
      await c.query('SET session_replication_role = DEFAULT');
      await c.query('ANALYZE');
    } finally {
      await c.end();
    }
    if (STATE) writeFileSync(STATE, JSON.stringify(s));
  }, 900_000);
  afterAll(() => h?.close());

  it('every batch, the totals, and all of it together', async () => {
    if (STAGE === 'build') return;
    const reports = h.app.get(ReportsService);
    const access = h.app.get(ExportAccessService);
    const period = { from: addDays(s.today, -30), to: addDays(s.today, -1) };
    const input = ReportRunRequest.parse({ filters: { period } });
    /** One step of the export: rights and plan again, then `work`, in a transaction of its own */
    const step = async <X>(work: (tx: Tx, report: Awaited<ReturnType<ReportsService['prepare']>>) => Promise<X>) => {
      const t0 = performance.now();
      const value = await h.app.get(PrismaService).withTenant(
        s.tenantId,
        async (tx) => {
          const v = await access.viewer(tx, s.tenantId, s.adminId);
          if ('code' in v) throw new Error(v.code);
          return access.as(v, async () => {
            const c = await h.app.get(FiguresService).context(tx, v.auth, v.authz, v.modules, new Date());
            return work(tx, await reports.prepare(tx, c, 'RPT-10', input, 'EXPORT'));
          });
        },
        { timeoutMs: 120_000 },
      );
      return { value, ms: Math.round(performance.now() - t0) };
    };
    const batch = (from: ReportCursor | null) =>
      step((tx, asked) => {
        const { report, parts } = reports.file(asked);
        return reports.batch(tx, report, { part: parts[0]!, after: from, limit: BATCH });
      });
    const times: number[] = [];
    let after: ReportCursor | null = null;
    let rows = 0;
    do {
      const { value, ms } = await batch(after);
      rows += value.rows.length;
      after = value.next;
      times.push(ms);
      // a run that is stopped early still says how long a batch is
      if (times.length <= 3 || times.length % 10 === 0)
        process.stdout.write(`[perf] phase11 file of RPT-10, batch ${times.length}: ${ms} ms\n`);
    } while (after);
    const totals = await step((tx, report) => reports.totals(tx, report, {}));
    const said = { rows, batch: BATCH, batches: times.length, first: times.slice(0, 3), longest: Math.max(...times) };
    const batchesMs = times.reduce((a, b) => a + b, 0);
    process.stdout.write(
      `[perf] phase11 file of RPT-10: ${JSON.stringify({ ...said, batchesMs, totalsMs: totals.ms })}\n`,
    );
    expect(rows).toBe(totals.value.count);
    expect(rows).toBeGreaterThanOrEqual(N * PER);
    expect(Math.max(...times)).toBeLessThan(BATCH_MS);
  }, 1_200_000);
});
