import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ExportJob } from '../../src/contracts/insights.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const STANDARD = ['portal.org.access', 'report.standard.view'];
const CUST = [...STANDARD, 'customer.record.view', 'customer.record.export', 'report.export.run'];
const COLUMNS = ['customer', 'last_before', 'visits', 'due', 'last_visit'];
const LIMIT_MS = 2000;

/**
 * The check of a file with many subjects (§6.6, review of e501f1b): customers of the whole organization, visit columns
 * of the reporting line, so that every customer is checked by the visits' opening. With statistics from before the
 * customers were added and a second organization in the database, a nested loop would grow with the square of the list.
 */
describeDb('Phase 11 B7b — a file with many subjects is checked in time', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let s: WebSession;

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-many-')),
    });
    org = await rptFix(h, 'RWB');
    await addFixViewer(h, org.f, {
      name: 'Many big',
      mobile: '9000008171',
      places: [['ORG_REPORTING', org.n.RX1!]],
      grants: [
        { scope: 'ORG', keys: CUST },
        { scope: 'REPORTING_SUBTREE', keys: ['visit.record.view'] },
      ],
    });
    await org.start();
    s = await webLogin(h, org.f.T.code, '9000008171', DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const post = (p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);

  it('1,000, 3,000 and 100,000 customers, statistics from before them: every download below the limit', async () => {
    const r = await post('/reports/exports', {
      source: { report: 'RPT-10' },
      filters: { period: { from: RPT.from, to: RPT.to } },
      columns: COLUMNS,
      format: 'CSV',
      locale: 'en',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const id = ExportJob.parse(r.body.data).id;
    await h.app.get(ExportRunner).drain();
    expect((await h.owner.exportJob.findUniqueOrThrow({ where: { id } })).status).toBe('READY');
    // another organization with customers of its own, then statistics before the many customers of this one
    const other = await rptFix(h, 'RWO');
    await h.owner.$executeRaw`INSERT INTO customers (id, tenant_id, code, name, assigned_user_id)
      SELECT gen_random_uuid(), ${other.f.tenantId}::uuid, 'OL-' || i, 'Old ' || i, ${other.p.P1!}::uuid
        FROM generate_series(1, 20000) i`;
    await h.owner.$executeRawUnsafe('ANALYZE');
    const many = (
      await h.owner.$queryRaw<{ id: string }[]>`
        INSERT INTO customers (id, tenant_id, code, name, assigned_user_id)
        SELECT gen_random_uuid(), ${org.f.tenantId}::uuid, 'RW-M' || i, 'Many ' || i, ${org.p.P1!}::uuid
          FROM generate_series(1, 100000) i RETURNING id::text AS id`
    ).map((x) => x.id);
    const took: Record<number, number> = {};
    for (const k of [1000, 3000, 100_000]) {
      // the file of these customers, each with both openings (rows and visits)
      await h.owner.exportJobSubject.update({
        where: { jobId: id },
        data: { userIds: [], nodeIds: [], customerIds: many.slice(0, k), openBits: many.slice(0, k).map(() => 3) },
      });
      const t = performance.now();
      const d = await post(`/reports/exports/${id}/download`);
      took[k] = Math.round(performance.now() - t);
      expect(d.status, JSON.stringify(d.body)).toBe(200);
    }
    process.stdout.write(`[many] download check ms ${JSON.stringify(took)}\n`);
    for (const [k, ms] of Object.entries(took)) expect(ms, `${k} customers`).toBeLessThan(LIMIT_MS);
  }, 300_000);
});
