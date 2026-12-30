import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { ExportJob } from '../../src/contracts/insights.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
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
const STANDARD = ['portal.org.access', 'report.standard.view'];
const CUST = [...STANDARD, 'customer.record.view', 'customer.record.export', 'report.export.run'];
/** RPT-10 with its visit columns, which need visit.record.view (an opening of their own) */
const COLUMNS = ['customer', 'last_before', 'visits', 'due', 'last_visit'];
const MIGRATION = 'prisma/migrations/20270301090000_phase11_export_wait_for_data/migration.sql';

/**
 * Review of e501f1b (a24b, B7b): the migration on a database with finished files, openings of columns that are only
 * used (filter, order, a row through them), a scope that shrinks while the file is made, and a distance in rows and
 * totals. Who may keep a file: PHASE11_CONTRACT §6.6.
 */
describeDb('Phase 11 B7b — review 3: openings of used columns, the migration with finished files', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  const runner = () => h.app.get(ExportRunner);

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-export-review3-')),
    });
    org = await rptFix(h, 'RWC');
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {};
    // customers of the whole organization; the visits by a role of their own (w4: places by a role of their own)
    for (const n of ['w1', 'w2', 'w3', 'w4'])
      viewers[n] = {
        name: `Review3 ${n}`,
        mobile: `900000815${n[1]}`,
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...CUST, 'att.record.view', ...(n === 'w4' ? ['visit.record.view'] : [])] },
          { scope: 'ORG', keys: n === 'w4' ? ['gps.timeline.view'] : ['visit.record.view'] },
        ],
      };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    s.admin = await org.start();
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const bump = () => h.owner.tenant.update({ where: { id: org.f.tenantId }, data: { authzVersion: { increment: 1 } } });
  const post = (who: string, p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...s[who]!.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const ask = async (who: string, code: string, body: object, format = 'CSV') => {
    const r = await post(who, '/reports/exports', { source: { report: code }, ...body, format, locale: 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    ExportJob.parse(r.body.data);
    return r.body.data.id as string;
  };
  const drain = async (id: string) => {
    await runner().drain();
    return h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  };
  const load = async (who: string, id: string) => (await post(who, `/reports/exports/${id}/download`)).status;
  const csv = async (who: string, id: string) => {
    const link = (await post(who, `/reports/exports/${id}/download`).expect(200)).body.data.url as string;
    const r = await h
      .http()
      .get(new URL(link, 'http://x').pathname)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => done(null, Buffer.concat(parts)));
      })
      .expect(200);
    return parseCsv((r.body as Buffer).toString('utf8').replace(/^\ufeff/, ''), {
      maxRows: 5000,
      lowercaseHeader: false,
    });
  };
  const shop = async (name: string, who: string) => {
    const tenantId = org.f.tenantId;
    const c = await h.owner.customer.create({
      data: {
        id: randomUUID(),
        tenantId,
        code: `RW-${name}`,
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
  /** The role of a viewer that holds exactly this one key goes to its own records */
  const shrink = async (who: string, key: string) => {
    const roles = (await h.owner.userRole.findMany({ where: { userId: ids[who] } })).map((r) => r.roleId);
    const role = await h.owner.role.findFirstOrThrow({
      where: { id: { in: roles }, permissionKeys: { equals: [key] } },
    });
    await h.owner.role.update({ where: { id: role.id }, data: { dataScope: 'OWN' } });
    await bump();
  };

  it('the migration on a database with finished files of B7a, run by the owner of the table (FORCE RLS)', async () => {
    const r = await post('admin', '/reports/exports', {
      source: { list: 'CUSTOMERS' },
      filters: {},
      format: 'CSV',
      locale: 'en',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    const job = r.body.data.id as string;
    expect((await drain(job)).status).toBe('READY');
    const statements = readFileSync(MIGRATION, 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('--'))
      .join('\n')
      .split(/;\s*\n/)
      .map((x) => x.trim())
      .filter((x) => x.includes('export_job_subjects'));
    expect(statements.some((x) => x.startsWith('UPDATE'))).toBe(true);
    const role = `b7b_owner_${randomUUID().slice(0, 8)}`;
    type Found = { fixed: number; bits: number[]; ids: number; withForce: number };
    let found: Found | null = null;
    await h.owner
      .$transaction(async (tx) => {
        // as before the migration: no bits, no constraint; the table belongs to an ordinary role that runs it
        await tx.$executeRawUnsafe('ALTER TABLE export_job_subjects DROP CONSTRAINT export_job_subjects_bits_length');
        await tx.$executeRawUnsafe('ALTER TABLE export_job_subjects DROP COLUMN open_bits');
        await tx.$executeRawUnsafe(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await tx.$executeRawUnsafe(`ALTER TABLE export_job_subjects OWNER TO ${role}`);
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        await tx.$executeRawUnsafe(statements[0]!);
        // without NO FORCE the owner sees no row at all: the UPDATE alone would reach nothing
        await tx.$executeRawUnsafe('SAVEPOINT bare');
        const withForce = await tx.$executeRawUnsafe(statements.find((x) => x.startsWith('UPDATE'))!);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT bare');
        let fixed = 0;
        for (const x of statements.slice(1)) {
          const n = await tx.$executeRawUnsafe(x);
          if (x.startsWith('UPDATE')) fixed = n;
        }
        await tx.$executeRawUnsafe('RESET ROLE');
        const [row] = await tx.$queryRawUnsafe<{ bits: number[]; ids: number; force: boolean }[]>(
          `SELECT s.open_bits AS bits, cardinality(s.user_ids) + cardinality(s.customer_ids) + cardinality(s.node_ids) AS ids,
                  c.relforcerowsecurity AS force
             FROM export_job_subjects s, pg_class c WHERE s.job_id = $1::uuid AND c.relname = 'export_job_subjects'`,
          job,
        );
        expect(row!.force).toBe(true);
        found = { fixed, bits: row!.bits, ids: row!.ids, withForce };
        throw new Error('back');
      })
      .catch((e: Error) => {
        if (e.message !== 'back') throw e;
      });
    const f = found as Found | null;
    expect(f).not.toBeNull();
    expect(f!.withForce).toBe(0);
    expect(f!.fixed).toBeGreaterThan(0);
    expect(f!.ids).toBeGreaterThan(0);
    expect(f!.bits).toEqual(Array.from({ length: f!.ids }, () => 1));
    // everything as it was: the constraint and the column are back
    expect((await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: job } })).openBits.length).toBe(f!.ids);
  });

  it('a column with keys of its own that only chooses or orders the rows keeps its opening in the file', async () => {
    await shop('NV1', 'P3');
    await visited('VIS1');
    const filtered = { filters: { period: WEEK, state: ['NOT_VISITED'] }, columns: ['customer'] };
    const ordered = { filters: { period: WEEK }, columns: ['customer'], sort: { key: 'last_visit', dir: 'DESC' } };
    const a = await ask('w1', 'RPT-10', filtered);
    const b = await ask('w1', 'RPT-10', ordered);
    expect([(await drain(a)).status, (await drain(b)).status]).toEqual(['READY', 'READY']);
    // the visits' opening is in both files, beside the rows'
    for (const id of [a, b]) {
      const d = (await h.owner.exportJob.findUniqueOrThrow({ where: { id } })).definition as {
        definition: { openings: string[][] };
      };
      expect(d.definition.openings.length, id).toBe(2);
    }
    const screen = async () =>
      (await post('w1', '/reports/RPT-10/run', { ...filtered, pageSize: 100 }).expect(200)).body.data.rows
        .length as number;
    const before = await screen();
    expect((await csv('w1', a)).rows.length).toBe(before);
    await shrink('w1', 'visit.record.view');
    expect(await screen()).not.toBe(before);
    expect([await load('w1', a), await load('w1', b)]).toEqual([403, 403]);
  });

  it('a scope that shrinks after the totals, or while the file is uploaded, never leaves the file to the person', async () => {
    const body = { filters: { period: WEEK }, columns: COLUMNS };
    const reports: { totals: (...x: unknown[]) => Promise<unknown> } = h.app.get<unknown, never>(ReportsService);
    const totals = reports.totals;
    let n = 0;
    reports.totals = async function (this: unknown, ...x: unknown[]) {
      const r = await totals.apply(this, x);
      if (!n++) await shrink('w2', 'visit.record.view');
      return r;
    };
    try {
      const id = await ask('w2', 'RPT-10', body);
      const j = await drain(id);
      if (j.status === 'READY') {
        // made again by the rights after the change: the visits of VIS1 are not in it any more
        expect(j.attempt).toBeGreaterThan(1);
        const vis = (await csv('w2', id)).rows.find((r) => r[0]!.startsWith('VIS1'));
        expect(vis?.[2]).not.toBe('1');
      }
    } finally {
      reports.totals = totals;
    }
    const store: { putFile: (...x: unknown[]) => Promise<void> } = h.app.get<unknown, never>(FileStorageAdapter);
    const put = store.putFile;
    let m = 0;
    store.putFile = async function (this: unknown, ...x: unknown[]) {
      await put.apply(this, x);
      if (!m++) await shrink('w3', 'visit.record.view');
    };
    try {
      const id = await ask('w3', 'RPT-10', body);
      await drain(id);
      expect(await load('w3', id)).toBe(403);
    } finally {
      store.putFile = put;
    }
  });

  it('RPT-05: a distance in rows and totals needs gps.timeline.view at the download', async () => {
    const id = await ask('w4', 'RPT-05', { filters: { period: WEEK }, columns: ['day', 'person', 'distance'] }, 'PDF');
    expect((await drain(id)).status).toBe('READY');
    expect(await load('w4', id)).toBe(200);
    await shrink('w4', 'gps.timeline.view');
    expect(await load('w4', id)).toBe(403);
  });
});
