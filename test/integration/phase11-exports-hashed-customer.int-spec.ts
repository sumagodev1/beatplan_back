import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ExportJob } from '../../src/contracts/insights.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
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
const STANDARD = ['portal.org.access', 'report.standard.view'];
const CUST = [...STANDARD, 'customer.record.view', 'customer.record.export', 'report.export.run'];
const COLUMNS = ['customer', 'last_before', 'visits', 'due', 'last_visit'];

/**
 * Files held against the hash of their scopes (more subjects than are stored one by one: here one) with a customer
 * filter (§6.6, review of e501f1b): the people and places stay the same, the customer of the filter leaves the line.
 * An addition changes nothing; the loss of the customer refuses the file.
 */
describeDb('Phase 11 B7b — hashed files of one customer', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let s: WebSession;

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_JOB_MAX_SUBJECTS: '1',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-hashed-')),
    });
    org = await rptFix(h, 'RWH');
    await addFixViewer(h, org.f, {
      name: 'Hashed lead',
      mobile: '9000008181',
      places: [['ORG_REPORTING', org.n.RX1!]],
      grants: [
        {
          scope: 'REPORTING_SUBTREE',
          keys: [
            ...CUST,
            'visit.record.view',
            'att.record.view',
            'gps.timeline.view',
            'task.record.view',
            'exception.record.view',
          ],
        },
      ],
    });
    await org.start();
    s = await webLogin(h, org.f.T.code, '9000008181', DEMO_PASSWORD);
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
  const ask = async (code: string, body: object) => {
    const r = await post('/reports/exports', { source: { report: code }, ...body, format: 'CSV', locale: 'en' });
    expect(r.status, `${code} ${JSON.stringify(r.body)}`).toBe(202);
    const id = ExportJob.parse(r.body.data).id;
    await h.app.get(ExportRunner).drain();
    const j = await h.owner.exportJob.findUniqueOrThrow({ where: { id } });
    expect(j.status, code).toBe('READY');
    return id;
  };
  const load = async (id: string) => (await post(`/reports/exports/${id}/download`)).status;
  const shop = async (name: string, who: string) => {
    const tenantId = org.f.tenantId;
    const c = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId,
        code: `RH-${name}`,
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
  const visited = async (name: string) => {
    const id = await shop(name, 'P1');
    const at = new Date('2026-12-15T10:00:00+05:30');
    await h.owner.visit.create({
      data: {
        id: randomUUID(),
        tenantId: org.f.tenantId,
        customerId: id,
        userId: org.p.P1!,
        plannedDate: D('2026-12-15'),
        ...org.f.visitDone,
        checkInAt: at,
        checkOutAt: new Date(at.getTime() + 1800_000),
        completedAt: new Date(at.getTime() + 1800_000),
        durationMin: 30,
        outcome: 'ORDER',
        productive: true,
      },
    });
    return id;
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

  it('RPT-12, RPT-22, RPT-13 and RPT-10 of one customer: kept on an addition, refused when the customer leaves', async () => {
    const c = await visited('VIS2');
    const f = { filters: { period: WEEK, customerId: c } };
    const files = [
      await ask('RPT-12', f),
      await ask('RPT-22', f),
      await ask('RPT-13', f),
      await ask('RPT-10', { filters: { period: WEEK, customerId: c, nodeId: org.n.RX1 }, columns: COLUMNS }),
    ];
    for (const id of files) expect(await load(id), id).toBe(200);
    // held against the hash (more than one subject): at least the reports of many people
    const hashed = await h.owner.exportJobSubject.count({ where: { jobId: { in: files }, scopeHash: { not: null } } });
    expect(hashed).toBeGreaterThan(0);
    await shop('ADD', 'P1');
    for (const id of files) expect(await load(id), id).toBe(200);
    // P3 is in RX2, outside the lead's line
    await handOver(c, 'P3');
    for (const id of files) expect(await load(id), id).toBe(403);
  });
});
