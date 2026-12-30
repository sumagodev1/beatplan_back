import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { ExportJob } from '../../src/contracts/insights.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ReportsService } from '../../src/insights/reports/reports.service.js';
import { D } from '../fixtures/figure-org.js';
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

const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const STANDARD = ['portal.org.access', 'report.standard.view'];
const CUST = [...STANDARD, 'customer.record.view', 'customer.record.export', 'report.export.run'];
/** RPT-10 with its five visit columns: one opening of their own (visit.record.view, or report.data.view) */
const COLUMNS = ['customer', 'last_before', 'visits', 'due', 'last_visit'];

/**
 * Who may keep a file (PHASE11_CONTRACT §6.6, B7b): an opening is the keys with their scope that open the rows or a column
 * of its own. Each subject of the file carries a bit per opening it was open to when its batch was written; when the file
 * is ready and at every download, each of them must be open to that opening now. Nothing about subjects outside the
 * file counts, so an addition never refuses a file, only a loss.
 */
describeDb('Phase 11 B7b — openings of a file, one bit each per subject', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  const runner = () => h.app.get(ExportRunner);

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-openings-')),
    });
    org = await rptFix(h, 'RVO');
    const at = [['ORG_REPORTING', org.n.RX1!]] as [string, string][];
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // customers and visits of the whole organization, each by a role of its own
      two: {
        name: 'Open two',
        mobile: '9000008001',
        places: at,
        grants: [
          { scope: 'ORG', keys: CUST },
          { scope: 'ORG', keys: ['visit.record.view'] },
        ],
      },
      again: {
        name: 'Open again',
        mobile: '9000008002',
        places: at,
        grants: [
          { scope: 'ORG', keys: CUST },
          { scope: 'ORG', keys: ['visit.record.view'] },
        ],
      },
      // the visit columns by the key for all reports (whole organization), visit.record.view only for the line
      dv: {
        name: 'Open data view',
        mobile: '9000008003',
        places: at,
        grants: [
          { scope: 'ORG', keys: [...CUST, 'report.data.view'] },
          { scope: sub, keys: ['visit.record.view'] },
        ],
      },
      dvTeam: {
        name: 'Open data team',
        mobile: '9000008004',
        places: at,
        grants: [
          { scope: sub, keys: [...CUST, 'report.data.view'] },
          { scope: sub, keys: ['visit.record.view'] },
        ],
      },
      // the customer list of the own line
      list: { name: 'Open list', mobile: '9000008005', places: at, grants: [{ scope: sub, keys: CUST }] },
      // customers of the whole organization, visit columns of the line: the check of many customers
      big: {
        name: 'Open big',
        mobile: '9000008006',
        places: at,
        grants: [
          { scope: 'ORG', keys: CUST },
          { scope: sub, keys: ['visit.record.view'] },
        ],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const bump = () => h.owner.tenant.update({ where: { id: org.f.tenantId }, data: { authzVersion: { increment: 1 } } });
  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const ask = async (who: string, body: object) => {
    const r = await post(who, '/reports/exports', { ...body, format: 'CSV', locale: 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    ExportJob.parse(r.body.data);
    return r.body.data.id as string;
  };
  const rpt10 = (who: string, more: object = {}) =>
    ask(who, { source: { report: 'RPT-10' }, filters: { period: WEEK }, columns: COLUMNS, ...more });
  const drain = async (id: string) => {
    await runner().drain();
    return h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  };
  const load = async (who: string, id: string) => {
    const r = await post(who, `/reports/exports/${id}/download`);
    return { status: r.status, code: r.body.error?.code as string | undefined };
  };
  /** The bits of one customer of the file (1 = the rows, 2 = the visit columns) */
  const bitOf = async (id: string, customer: string) => {
    const row = await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } });
    expect(row.openBits).toHaveLength(row.userIds.length + row.customerIds.length + row.nodeIds.length);
    const at = row.customerIds.indexOf(customer);
    return at < 0 ? null : row.openBits[row.userIds.length + at]!;
  };
  /** The role of a viewer that holds this key */
  const roleOf = async (who: string, key: string) => {
    const roles = (await h.owner.userRole.findMany({ where: { userId: ids[who]! } })).map((r) => r.roleId);
    return h.owner.role.findFirstOrThrow({ where: { id: { in: roles }, permissionKeys: { has: key } } });
  };
  const scopeOf = async (who: string, key: string, dataScope: 'OWN' | typeof sub) => {
    await h.owner.role.update({ where: { id: (await roleOf(who, key)).id }, data: { dataScope } });
    await bump();
  };
  const shop = async (name: string, who: string) => {
    const tenantId = org.f.tenantId;
    const c = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId,
        code: `RO-${name}`,
        name,
        phone: '9000000001',
        assignedUserId: org.p[who]!,
        createdAt: D('2026-11-01'),
      },
    });
    await h.owner.customerAssignment.create({
      data: { tenantId, customerId: c.id, userId: org.p[who]!, validFrom: D('2026-11-01') },
    });
    return c.id;
  };
  const handOver = async (id: string, to: string) => {
    const tenantId = org.f.tenantId;
    const at = new Date();
    await h.owner.customer.update({ where: { id }, data: { assignedUserId: org.p[to]!, updatedAt: at } });
    await h.owner.customerAssignment.updateMany({ where: { customerId: id, validTo: null }, data: { validTo: at } });
    await h.owner.customerAssignment.create({
      data: { tenantId, customerId: id, userId: org.p[to]!, validFrom: at, createdAt: at },
    });
  };

  let inside = '';
  let outside = '';
  beforeAll(async () => {
    // first in the order of names: in the first batch of a file sorted by customer
    inside = await shop('AAB inside', 'P1');
    outside = await shop('AAA outside', 'P3');
  });

  it('the lists and the bits keep the same length: the table refuses anything else', async () => {
    const id = await rpt10('two');
    expect((await drain(id)).status).toBe('READY');
    await expect(h.owner.exportJobSubject.update({ where: { jobId: id }, data: { openBits: [1] } })).rejects.toThrow();
    expect(await bitOf(id, inside)).toBe(3);
    expect(await bitOf(id, outside)).toBe(3);
  });

  it('two openings that become smaller at different times: each is checked for the subjects it was open to', async () => {
    const a = await rpt10('two');
    expect((await drain(a)).status).toBe('READY');
    expect((await load('two', a)).status).toBe(200);
    // an addition refuses nothing
    await shop('AAC added', 'P3');
    expect((await load('two', a)).status).toBe(200);
    // the visit columns only for the line: the file shows visits of a customer of another line
    await scopeOf('two', 'visit.record.view', sub);
    expect(await load('two', a)).toEqual({ status: 403, code: 'EXPORT_SCOPE_CHANGED' });
    // a file made now has the visit columns only for the line
    const b = await rpt10('two');
    expect((await drain(b)).status).toBe('READY');
    expect(await bitOf(b, outside)).toBe(1);
    expect(await bitOf(b, inside)).toBe(3);
    expect((await load('two', b)).status).toBe(200);
    // then the rows only for the line: the customer of another line is in the file
    await scopeOf('two', 'customer.record.view', sub);
    expect(await load('two', b)).toEqual({ status: 403, code: 'EXPORT_SCOPE_CHANGED' });
  });

  it('a retry begins with empty bits: the opening that became smaller between two batches is right in the new file', async () => {
    const reports = h.app.get(ReportsService);
    const batch = reports.batch.bind(reports);
    let calls = 0;
    vi.spyOn(reports, 'batch').mockImplementation(async (tx, report, o) => {
      const b = await batch(tx, report, { ...o, limit: 2 });
      // after the first batch, which holds the customer of the other line with its visits
      if (++calls === 1) await scopeOf('again', 'visit.record.view', sub);
      return b;
    });
    const id = await rpt10('again', { sort: { key: 'customer', dir: 'ASC' } });
    const j = await drain(id);
    expect(j).toMatchObject({ status: 'READY', attempt: 2 });
    expect(await bitOf(id, outside)).toBe(1);
    expect(await bitOf(id, inside)).toBe(3);
    expect((await load('again', id)).status).toBe(200);
  });

  it('an opening through report.data.view: taken away, the visit columns are checked by what opens them now', async () => {
    const wide = await rpt10('dv');
    const team = await rpt10('dvTeam');
    expect((await drain(wide)).status).toBe('READY');
    expect((await drain(team)).status).toBe('READY');
    expect(await bitOf(wide, outside)).toBe(3);
    expect(await bitOf(team, outside)).toBeNull();
    for (const who of ['dv', 'dvTeam']) {
      const role = await roleOf(who, 'report.data.view');
      await h.owner.role.update({
        where: { id: role.id },
        data: { permissionKeys: role.permissionKeys.filter((k) => k !== 'report.data.view') },
      });
    }
    await bump();
    // visit.record.view still opens the visits of the line, not those of the customer of another line
    expect(await load('dv', wide)).toEqual({ status: 403, code: 'EXPORT_SCOPE_CHANGED' });
    expect((await load('dvTeam', team)).status).toBe(200);
  });

  it('the customer list by the same rule: an added customer is no reason, a lost one is', async () => {
    const id = await ask('list', { source: { list: 'CUSTOMERS' }, filters: {} });
    expect((await drain(id)).status).toBe('READY');
    const mine = await shop('AAD mine', 'P1');
    expect((await load('list', id)).status).toBe(200);
    // a customer of the file goes to another line
    await handOver(inside, 'P3');
    expect(await load('list', id)).toEqual({ status: 403, code: 'EXPORT_SCOPE_CHANGED' });
    await handOver(inside, 'P1');
    expect(mine).toBeTruthy();
  });

  it('100,000 customers of a file: the check at the download takes less than a second', async () => {
    const id = await rpt10('big');
    expect((await drain(id)).status).toBe('READY');
    const many = await h.owner.$queryRaw<{ id: string }[]>`
      INSERT INTO customers (id, tenant_id, code, name, assigned_user_id)
      SELECT gen_random_uuid(), ${org.f.tenantId}::uuid, 'RO-M' || i, 'Many ' || i, ${org.p.P1!}::uuid
        FROM generate_series(1, 100000) i
      RETURNING id::text AS id`;
    expect(many).toHaveLength(100_000);
    // every one of them with the visit columns (bit 2): the opening of the line checks them all
    await h.owner.exportJobSubject.update({
      where: { jobId: id },
      data: { userIds: [], nodeIds: [], customerIds: many.map((m) => m.id), openBits: many.map(() => 3) },
    });
    await load('big', id); // the first request warms the connection and the plans
    const t = performance.now();
    expect((await load('big', id)).status).toBe(200);
    const ms = performance.now() - t;
    process.stdout.write(`[openings] download check of 100000 customers: ${Math.round(ms)} ms\n`);
    expect(ms).toBeLessThan(1000);
  }, 120_000);
});
