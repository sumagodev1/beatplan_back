import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Unzip, UnzipInflate } from 'fflate';
import { type AuthContext, systemActor } from '../../src/common/decorators/auth-context.js';
import { FileStorageAdapter, type LocalDiskStorageAdapter } from '../../src/files/storage.adapter.js';
import { ExportQueue } from '../../src/insights/exports/export-queue.service.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ExportSources } from '../../src/insights/exports/source.js';
import { numbersSource } from '../support/export-sources.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

/**
 * PHASE11_CONTRACT §11.1 / §11.3: 1 000 000 rows as a job, CSV and XLSX, in a process of its own with a fixed heap
 * (128 MB), killed once in the middle (CSV). Every number must be in the file once and in order. Printed: time, resident
 * memory before the job and at its highest, file size, and how long other requests take meanwhile.
 */
const ROWS = 1_000_000;
const HEAP_MB = 128;

describeDb('Phase 11 stress — exports of 1 000 000 rows', () => {
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTestTenant>>;
  let who: AuthContext;
  let web: WebSession;
  let queue: ExportQueue;
  const spool = mkdtempSync(path.join(tmpdir(), 'beatplan-export-perf-'));

  beforeAll(async () => {
    h = await createHarness({ EXPORT_WORKERS: '0', EXPORT_SPOOL_DIR: spool });
    t = await seedTestTenant(h, 'EXP');
    const u = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.tenantId, email: t.adminEmail } });
    // the test plan may have fewer rows a month than this file makes
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: t.tenantId, featureKey: 'export_rows_per_month', unlimited: true, reason: 'test' },
    });
    await h.owner.tenant.update({ where: { id: t.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    who = systemActor(t.tenantId, u.id);
    web = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
    queue = h.app.get(ExportQueue);
    h.app.get(ExportSources).register(numbersSource());
  });
  afterAll(async () => h?.close());

  const job = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  function worker() {
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${HEAP_MB}`, '--import', 'tsx', 'test/support/export-worker.ts'],
      { env: { ...process.env, LOG_LEVEL: 'error' }, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    const ended = new Promise<{ code: number | null; signal: string | null }>((ok) =>
      child.on('exit', (code, signal) => ok({ code, signal })),
    );
    return { child, ended, out: () => out };
  }
  const p95 = (ms: number[]) => Math.round([...ms].sort((a, b) => a - b)[Math.floor(ms.length * 0.95)]!);
  async function ping(n: number, until?: () => boolean): Promise<number[]> {
    const ms: number[] = [];
    for (let i = 0; until ? !until() : i < n; i++) {
      const t0 = performance.now();
      await h.http().get('/api/v1/admin/users?pageSize=20').set(web.headers).expect(200);
      ms.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 100));
    }
    return ms;
  }
  async function open(id: string) {
    const f = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: (await job(id)).fileId! } });
    const o = (await h.app.get<LocalDiskStorageAdapter>(FileStorageAdapter).open(f.storageKey))!;
    expect(o.sizeBytes).toBe(Number(f.sizeBytes));
    return o.stream;
  }
  /** Hash of 1..ROWS, one per line: the same for the file only when every row is there once and in order. */
  const wanted = () => {
    const hash = createHash('sha256');
    for (let i = 1; i <= ROWS; i++) hash.update(`${i}\n`);
    return hash.digest('hex');
  };
  async function finish(id: string, label: string, killed: object = {}) {
    const calm = await ping(30);
    const t0 = performance.now();
    const w = worker();
    let over = false;
    void w.ended.then(() => (over = true));
    const busy = await ping(0, () => over);
    expect(await w.ended).toEqual({ code: 0, signal: null });
    const seconds = Math.round((performance.now() - t0) / 1000);
    const m = JSON.parse(w.out()) as { startRssMb: number; peakRssMb: number; heapLimitMb: number };
    const j = await job(id);
    expect(j).toMatchObject({ status: 'READY', rowCount: ROWS });
    process.stderr.write(
      `[perf] ${label}: ${JSON.stringify({ seconds, ...m, fileMb: Math.round(Number(j.sizeBytes) / 1024 ** 2), otherRequestsP95Ms: { calm: p95(calm), during: p95(busy) }, ...killed })}\n`,
    );
    expect(m.peakRssMb - m.startRssMb).toBeLessThanOrEqual(256);
    return seconds;
  }

  it('CSV: killed in the middle, finished by the next process, every row once', async () => {
    const j = await queue.request(who, { kind: 'test.numbers', source: { rows: ROWS }, format: 'CSV', locale: 'en' });
    expect(j).toMatchObject({ totalRows: ROWS, orderApplied: 'DEFAULT' });
    const first = worker();
    while ((await job(j.id)).progressRows < ROWS / 2) await new Promise((r) => setTimeout(r, 100));
    first.child.kill('SIGKILL');
    expect((await first.ended).signal).toBe('SIGKILL');
    const killedAtRow = (await job(j.id)).progressRows;
    expect(killedAtRow).toBeLessThan(ROWS);
    await h.owner.exportJob.update({ where: { id: j.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });

    expect(await finish(j.id, 'CSV', { killedAtRow })).toBeLessThanOrEqual(600);
    expect((await job(j.id)).attempt).toBe(2);
    const hash = createHash('sha256');
    let n = -1;
    for await (const line of createInterface({ input: await open(j.id) })) {
      n++;
      if (n) hash.update(`${line.slice(0, line.indexOf(','))}\n`);
    }
    expect(n).toBe(ROWS);
    expect(hash.digest('hex')).toBe(wanted());
    // the dead process left its temporary file; the running server deletes it with its next sweep
    expect(readdirSync(spool)).toEqual([`export-${j.id}-1.part`]);
  }, 900_000);

  it('PDF: 10 000 rows in at most 60 seconds, other requests meanwhile', async () => {
    const rows = 10_000;
    const j = await queue.request(who, { kind: 'test.numbers', source: { rows }, format: 'PDF', locale: 'mr' });
    const calm = await ping(30);
    const t0 = performance.now();
    const w = worker();
    let over = false;
    void w.ended.then(() => (over = true));
    const busy = await ping(0, () => over);
    expect(await w.ended).toEqual({ code: 0, signal: null });
    const seconds = Math.round((performance.now() - t0) / 100) / 10;
    const m = JSON.parse(w.out()) as { peakRssMb: number; startRssMb: number };
    const done = await job(j.id);
    expect(done).toMatchObject({ status: 'READY', rowCount: rows, attempt: 1 });
    const otherRequestsP95Ms = { calm: p95(calm), during: p95(busy) };
    const fileKb = Math.round(Number(done.sizeBytes) / 1024);
    process.stderr.write(`[perf] PDF: ${JSON.stringify({ rows, seconds, ...m, fileKb, otherRequestsP95Ms })}\n`);
    expect(seconds).toBeLessThanOrEqual(60);
  }, 120_000);

  // M5: the ids of the people in the file stay in memory until its end
  it.each([
    { label: 'as many people as allowed', rows: 100_000, listed: 100_000 },
    { label: 'every row about somebody else: the scope as a hash', rows: ROWS, listed: 0 },
  ])(
    '$label ($rows): the process lives, the last write transaction is short',
    async ({ label, rows, listed }) => {
      const source = { rows, people: true };
      const j = await queue.request(who, { kind: 'test.numbers', source, format: 'CSV', locale: 'en' });
      const w = worker();
      expect(await w.ended).toEqual({ code: 0, signal: null });
      const m = JSON.parse(w.out()) as { peakRssMb: number; startRssMb: number; lastTxMs: number };
      process.stderr.write(`[perf] ${label}: ${JSON.stringify({ rows, ...m })}\n`);
      expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 1 });
      const s = await h.owner.exportJobSubject.findUnique({ where: { jobId: j.id } });
      expect(s?.userIds).toHaveLength(listed);
      expect(s?.scopeHash).toBe(listed ? null : 'same');
      expect(m.lastTxMs).toBeLessThan(3_000);
    },
    300_000,
  );

  it('customer list: 150 000 customers of a manager’s team, held against the hash of the scope', async () => {
    const n = 150_000;
    await h.owner.$executeRaw`
      INSERT INTO customers (id, tenant_id, code, name, assigned_user_id, status, customer_class, city, lat, lng)
      SELECT gen_random_uuid(), ${t.tenantId}::uuid, 'P-' || lpad(i::text, 7, '0'), 'Customer ' || i || ' ग्राहक',
             ${t.userId}::uuid, 'ACTIVE', 'A', 'पुणे', 18.5 + i / 1e6, 73.8
        FROM generate_series(1, ${n}::int) i`;
    await h.owner.$executeRaw`
      INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, valid_from)
      SELECT gen_random_uuid(), tenant_id, id, assigned_user_id, now() - interval '1 day' FROM customers
       WHERE tenant_id = ${t.tenantId}::uuid AND code LIKE 'P-%'`;
    await h.owner.$executeRaw`ANALYZE customers, customer_assignments`;
    await grantToRole(h, t.tenantId, 'MANAGER', [
      'customer.record.view',
      'customer.record.export',
      'report.export.run',
    ]);
    const m = await h.owner.user.findFirstOrThrow({ where: { tenantId: t.tenantId, mobile: '9876543211' } });
    const mgr = systemActor(t.tenantId, m.id);
    const source = { list: 'CUSTOMERS', filters: {} };
    const ms = async (fn: () => Promise<unknown>) => {
      const t0 = performance.now();
      await fn();
      return Math.round(performance.now() - t0);
    };
    let id = '';
    const request = await ms(async () => {
      id = (await queue.request(mgr, { kind: 'list.customers', source, format: 'CSV', locale: 'en' })).id;
    });
    const run = await ms(() => h.app.get(ExportRunner).drain());
    expect(await job(id)).toMatchObject({ status: 'READY', scopeType: 'REPORTING_SUBTREE' });
    expect((await job(id)).rowCount).toBeGreaterThanOrEqual(n);
    expect((await h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } })).scopeHash).not.toBeNull();
    const download = await ms(() => queue.download(mgr, id));
    process.stderr.write(`[perf] customer list: ${JSON.stringify({ rows: n, request, run, download })} ms\n`);
    expect(download).toBeLessThan(3_000);
  }, 300_000);

  it('XLSX: every row once, one sheet of data and the information sheet', async () => {
    const j = await queue.request(who, { kind: 'test.numbers', source: { rows: ROWS }, format: 'XLSX', locale: 'en' });
    expect(await finish(j.id, 'XLSX')).toBeLessThanOrEqual(900);
    const hash = createHash('sha256');
    let n = 0;
    let rest = '';
    const names: string[] = [];
    const unzip = new Unzip((f) => {
      names.push(f.name);
      if (f.name !== 'xl/worksheets/sheet1.xml') return;
      const text = new TextDecoder();
      f.ondata = (err, data) => {
        if (err) throw err;
        rest += text.decode(data, { stream: true });
        const re = /<c r="A(\d+)" s="\d+"><v>(\d+)<\/v>/g;
        let end = 0;
        for (let m = re.exec(rest); m; m = re.exec(rest)) {
          n++;
          expect(Number(m[1])).toBe(n + 1);
          hash.update(`${m[2]}\n`);
          end = re.lastIndex;
        }
        rest = rest.slice(Math.max(end, rest.length - 100));
      };
      f.start();
    });
    unzip.register(UnzipInflate);
    for await (const c of await open(j.id)) unzip.push(Uint8Array.from(c as Buffer));
    expect(n).toBe(ROWS);
    expect(hash.digest('hex')).toBe(wanted());
    expect(names.filter((x) => x.startsWith('xl/worksheets/'))).toHaveLength(2);
  }, 1_200_000);
});
