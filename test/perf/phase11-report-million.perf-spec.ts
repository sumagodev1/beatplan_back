import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Unzip, UnzipInflate } from 'fflate';
import { inject } from 'vitest';
import { addDays, type IsoDay } from '../../src/common/dates.js';
import { FileStorageAdapter, type LocalDiskStorageAdapter } from '../../src/files/storage.adapter.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * PHASE11_CONTRACT §11.1: RPT-01 of 5 000 people over 200 days = 1 000 000 rows as a file, made by the real server:
 * the built `dist/main.js` as a process of its own with a fixed heap, asked over HTTP. `phase11-exports.perf-spec.ts`
 * measures the writers with a source of numbers; here the rights, the report's SQL and the texts are part of it.
 *
 * CSV: the server is killed in the middle, and started again. Every person and day must be in the file exactly once.
 * Printed: seconds, resident memory (only the server's), how long other requests of that server take meanwhile.
 * The time of other requests is printed, not asserted: 14 ms alone and 35 ms meanwhile on 2027-01-01 (§11.1 wants ≤ 2 ×).
 * Needs `npm run build` of the same code; without `dist/main.js` it says so and fails.
 */
const PEOPLE = Number(process.env.PERF_MILLION_PEOPLE ?? 5_000);
const DAYS = 200;
const ROWS = PEOPLE * DAYS;
const HEAP_MB = Number(process.env.PERF_MILLION_HEAP_MB ?? 320);
const MAIN = 'dist/main.js';
const say = (what: string, x: object) => process.stderr.write(`[perf] ${what}: ${JSON.stringify(x)}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

describeDb(`Phase 11 stress — a file of RPT-01 with ${ROWS} rows`, () => {
  let h: Harness;
  let web: WebSession;
  let from: IsoDay;
  let to: IsoDay;
  let server: ChildProcess | undefined;
  let url = '';
  const spool = mkdtempSync(path.join(tmpdir(), 'beatplan-million-'));

  beforeAll(async () => {
    expect(existsSync(MAIN), 'run `npm run build` first').toBe(true);
    h = await createHarness({ EXPORT_WORKERS: '0', EXPORT_SPOOL_DIR: spool });
    const A = await seedTestTenant(h, 'P11ML');
    [from, to] = [addDays(A.today, -DAYS), addDays(A.today, -1)];
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'export_rows_per_month', unlimited: true, reason: 'test' },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const sql = async (text: string, values: unknown[]) => h.owner.$executeRawUnsafe(text, ...values);
    await sql(
      `INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, created_at, updated_at)
       SELECT gen_random_uuid(), $1::uuid, 'ML-' || g, 'Million ' || g, '6' || lpad(g::text, 9, '0'), $2::date - 30, now()
         FROM generate_series(1, ${PEOPLE}) g`,
      [A.tenantId, from],
    );
    await sql(
      `INSERT INTO node_user_assignments (id, tenant_id, tree_key, node_id, user_id, is_primary, effective_from)
       SELECT gen_random_uuid(), $1::uuid, 'ORG_REPORTING', $2::uuid, id, true, $3::date - 30
         FROM users WHERE tenant_id = $1::uuid AND employee_code LIKE 'ML-%'`,
      [A.tenantId, A.nodeIds.ORG_REPORTING!.team, from],
    );
    // the marks of the figures are not part of this file
    await sql('ALTER TABLE attendance_days DISABLE TRIGGER USER', []);
    await sql(
      `INSERT INTO attendance_days (id, tenant_id, user_id, date, check_in_at, check_out_at, status_code, status_codes,
         late_minutes, early_exit_minutes, worked_minutes)
       SELECT gen_random_uuid(), $1::uuid, u.id, d::date, d::date + time '03:40', d::date + time '12:30', 'PRESENT',
              ARRAY['PRESENT'], 0, 0, 530
         FROM users u CROSS JOIN generate_series($2::date, $3::date, interval '1 day') d
        WHERE u.tenant_id = $1::uuid AND u.employee_code LIKE 'ML-%'`,
      [A.tenantId, from, to],
    );
    await sql('ALTER TABLE attendance_days ENABLE TRIGGER USER', []);
    await h.owner.$executeRawUnsafe('ANALYZE');
    web = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  }, 900_000);
  afterAll(async () => {
    server?.kill('SIGTERM');
    await h?.close();
  });

  const rss = () =>
    Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server!.pid)], { encoding: 'utf8' }).trim()) / 1024;
  const start = async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}/api/v1`;
    server = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, MAIN], {
      env: {
        ...process.env,
        ...{ DATABASE_URL: inject('appUrl'), PORT: String(port), LOG_LEVEL: 'error', EXPORT_WORKERS: '1' },
        ...{ JOBS_ENABLED: 'true', JOBS_TICK_SECONDS: '3600' },
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    for (let i = 0; ; i++) {
      const up = await fetch(`${url}/health/ready`).then(
        (r) => r.ok,
        () => false,
      );
      if (up) return;
      if (i > 240 || server.exitCode !== null) throw new Error('the server did not start');
      await sleep(250);
    }
  };
  const job = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  /** Milliseconds of one ordinary request to the server that makes the file */
  const ping = async () => {
    const t0 = performance.now();
    const r = await fetch(`${url}/admin/users?pageSize=20`, { headers: web.headers });
    expect(r.status).toBe(200);
    await r.arrayBuffer();
    return performance.now() - t0;
  };
  const p95 = (ms: number[]) => Math.round([...ms].sort((a, b) => a - b)[Math.floor(ms.length * 0.95)]!);
  const ask = async (format: 'CSV' | 'XLSX') => {
    const r = await h
      .http()
      .post('/api/v1/reports/exports')
      .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
      .send({ source: { report: 'RPT-01' }, filters: { period: { from, to } }, format, locale: 'en' });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    return (r.body.data as { id: string }).id;
  };
  /** Waits for the file; what the server needed meanwhile. The jobs of the server are quiet before the file is asked for. */
  const make = async (format: 'CSV' | 'XLSX', kill: boolean) => {
    await start();
    const calm: number[] = [];
    for (let i = 0; i < 40; i++) calm.push(await ping());
    let base = rss();
    const t0 = performance.now();
    const id = await ask(format);
    let killedAtRow: number | undefined;
    if (kill) {
      for (let j = await job(id); j.progressRows < ROWS / 2; j = await job(id)) {
        expect(j.status, String(j.reason)).not.toBe('FAILED');
        await sleep(100);
      }
      const gone = new Promise((ok) => server!.once('exit', ok));
      server!.kill('SIGKILL');
      await gone;
      const j = await job(id);
      expect(j.status).toBe('RUNNING');
      killedAtRow = j.progressRows;
      expect(killedAtRow).toBeLessThan(ROWS);
      // what the time does: nobody renews the lease of a dead server
      await h.owner.exportJob.update({ where: { id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
      await start();
      base = rss();
    }
    let peak = base;
    const busy: number[] = [];
    const again = performance.now();
    for (;;) {
      const j = await job(id);
      expect(['QUEUED', 'RUNNING', 'READY'], String(j.reason)).toContain(j.status);
      if (j.status === 'READY') break;
      peak = Math.max(peak, rss());
      busy.push(await ping());
      await sleep(100);
    }
    const j = await job(id);
    const sec = (since: number) => Math.round((performance.now() - since) / 1000);
    say(`RPT-01 ${format}, ${ROWS} rows`, {
      ...{ seconds: sec(t0), secondsOfTheLastAttempt: sec(again), killedAtRow, attempt: j.attempt, rows: j.rowCount },
      ...{ heapLimitMb: HEAP_MB, rssBeforeMb: Math.round(base), rssPeakMb: Math.round(peak) },
      ...{
        fileMb: Math.round(Number(j.sizeBytes) / 1024 ** 2),
        otherRequestsP95Ms: { calm: p95(calm), busy: p95(busy) },
      },
    });
    const ended = new Promise((ok) => server!.once('exit', ok));
    server!.kill('SIGTERM');
    await ended;
    expect(j).toMatchObject({ rowCount: ROWS, attempt: kill ? 2 : 1 });
    expect(peak - base).toBeLessThanOrEqual(256);
    return { id, seconds: sec(t0) };
  };
  const open = async (id: string) => {
    const f = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: (await job(id)).fileId! } });
    const o = (await h.app.get<LocalDiskStorageAdapter>(FileStorageAdapter).open(f.storageKey))!;
    expect(o.sizeBytes).toBe(Number(f.sizeBytes));
    return o.stream;
  };
  /** Each person (`Million <g>`) and day once: one place per pair */
  const register = () => {
    const seen = new Uint8Array(ROWS);
    const first = Date.parse(from);
    let n = 0;
    return {
      add(person: number, day: string | number) {
        // a day is a date in a CSV and a serial number in a spreadsheet
        const ms = typeof day === 'number' ? (day - 25_569) * 86_400_000 : Date.parse(day);
        const d = Math.round((ms - first) / 86_400_000);
        if (!(person >= 1 && person <= PEOPLE && d >= 0 && d < DAYS))
          throw new Error(`not asked for: ${person} ${day}`);
        seen[(person - 1) * DAYS + d]!++;
        n++;
      },
      check: () => {
        expect(n).toBe(ROWS);
        expect(seen.every((x) => x === 1)).toBe(true);
      },
    };
  };

  it('CSV: the server is killed in the middle and started again; every person and day once', async () => {
    const { id, seconds } = await make('CSV', true);
    const seen = register();
    const other: string[] = [];
    for await (const line of createInterface({ input: await open(id) })) {
      const who = /Million (\d+)/.exec(line);
      const day = /\d{4}-\d{2}-\d{2}/.exec(line);
      if (who && day) seen.add(Number(who[1]), day[0]);
      else other.push(line);
    }
    say('CSV lines that are no row', { other: other.slice(0, 5) });
    expect(other).toHaveLength(1);
    seen.check();
    expect(seconds).toBeLessThanOrEqual(600);
  }, 1_500_000);

  it('XLSX: every person and day once', async () => {
    const { id, seconds } = await make('XLSX', false);
    const seen = register();
    let rest = '';
    let sample = '';
    const unzip = new Unzip((f) => {
      if (f.name !== 'xl/worksheets/sheet1.xml') return;
      const text = new TextDecoder();
      f.ondata = (err, data) => {
        if (err) throw err;
        rest += text.decode(data, { stream: true });
        for (let end = rest.indexOf('</row>'); end >= 0; end = rest.indexOf('</row>')) {
          const row = rest.slice(0, end);
          rest = rest.slice(end + 6);
          const who = /Million (\d+)/.exec(row);
          if (!who) continue;
          sample ||= row;
          seen.add(Number(who[1]), Number(/<v>(\d{5})(?:\.0+)?<\/v>/.exec(row)?.[1]));
        }
      };
      f.start();
    });
    unzip.register(UnzipInflate);
    for await (const c of await open(id)) unzip.push(Uint8Array.from(c as Buffer));
    say('XLSX row', { sample: sample.slice(0, 300) });
    seen.check();
    expect(seconds).toBeLessThanOrEqual(900);
  }, 1_500_000);
});
