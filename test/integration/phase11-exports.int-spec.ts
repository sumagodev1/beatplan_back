import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type AuthContext, systemActor } from '../../src/common/decorators/auth-context.js';
import { parseCsv } from '../../src/common/export/csv-parse.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { FilesService } from '../../src/files/files.service.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { readXlsx } from '../../src/imports/xlsx.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { ExportQueue } from '../../src/insights/exports/export-queue.service.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ExportSources } from '../../src/insights/exports/source.js';
import type { ExportFormat } from '../../src/insights/exports/writers.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { FilesMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { ScopeService } from '../../src/rbac/scope.service.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { storedBytes } from '../../src/saas/usage.js';
import { customersSource, type Hooks, numbersSource } from '../support/export-sources.js';
import { readPdf } from '../support/pdf.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/** Phase 11 module B7a (PHASE11_CONTRACT §6, §11.2): the export frame with test sources. */
type Tenant = Awaited<ReturnType<typeof seedTestTenant>>;

describeDb('Phase 11 B7a — exports as background jobs', () => {
  let h: Harness;
  let A: Tenant;
  let B: Tenant;
  let admin: AuthContext;
  let adminB: AuthContext;
  let web: WebSession;
  let queue: ExportQueue;
  let runner: ExportRunner;
  const spool = mkdtempSync(path.join(tmpdir(), 'beatplan-export-spool-'));
  const hooks: Hooks = {};
  const asked: { customerIds: string[] }[] = [];

  const actor = async (t: Tenant) =>
    systemActor(
      t.tenantId,
      (await h.owner.user.findFirstOrThrow({ where: { tenantId: t.tenantId, email: t.adminEmail } })).id,
    );
  /** Another process: its own runner on the same database. */
  const another = (over: Partial<AppConfig> = {}) =>
    new ExportRunner(
      h.app.get(PrismaService),
      h.app.get(ExportSources),
      h.app.get(ExportAccessService),
      h.app.get(FilesService),
      h.app.get(FileStorageAdapter),
      h.app.get(EntitlementService),
      { ...h.app.get<AppConfig>(APP_CONFIG), ...over },
    );
  const ask = (rows: number, format: ExportFormat = 'CSV', who = admin, more: object = {}) =>
    queue.request(who, { kind: 'test.numbers', source: { rows, ...more }, format, locale: 'en' });
  const job = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  const expireLease = (id: string) =>
    h.owner.exportJob.update({ where: { id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
  const fetchFile = async (id: string, who = admin) => {
    const l = await queue.download(who, id);
    const u = new URL(l.url, 'http://x');
    return h
      .http()
      .get(u.pathname)
      .buffer(true)
      .parse((res, done) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => done(null, Buffer.concat(parts)));
      })
      .expect(200);
  };
  const csvOf = async (id: string) =>
    parseCsv(((await fetchFile(id)).body as Buffer).toString('utf8').replace(/^\ufeff/, ''), {
      maxRows: 1_000_000,
      lowercaseHeader: false,
    });
  /** Ends every job of the organization, so tests do not share the queue. */
  const clear = async () => {
    for (const k of Object.keys(hooks) as (keyof Hooks)[]) delete hooks[k];
    await h.owner.exportJob.updateMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'CANCELLED', leaseUntil: null },
    });
  };
  const spoolFiles = () => readdirSync(spool);

  beforeAll(async () => {
    h = await createHarness({ EXPORT_WORKERS: '0', EXPORT_SPOOL_DIR: spool });
    A = await seedTestTenant(h, 'EXA');
    B = await seedTestTenant(h, 'EXB');
    [admin, adminB] = [await actor(A), await actor(B)];
    web = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    queue = h.app.get(ExportQueue);
    runner = h.app.get(ExportRunner);
    h.app.get(ExportSources).register(numbersSource(hooks));
    h.app.get(ExportSources).register(customersSource(h.app.get(ScopeService), asked));
  });
  afterEach(clear);
  afterAll(async () => h?.close());

  // ───────────────────────────── the way of a job ─────────────────────────────

  it('request → waiting → running → ready: every row once, in order, protected header, link for five minutes', async () => {
    const j = await ask(4_500);
    expect(j).toMatchObject({ status: 'QUEUED', totalRows: 4_500, totalEstimated: false, orderApplied: 'REQUESTED' });
    await expect(queue.download(admin, j.id)).rejects.toMatchObject({ code: 'EXPORT_NOT_READY' });
    await runner.drain();
    const done = await queue.get(admin, j.id);
    expect(done).toMatchObject({ status: 'READY', rows: 4_500, reason: null });
    expect(done.fileName).toBe(`Numbers ${A.today}.csv`);
    const { header, rows } = await csvOf(j.id);
    expect(header.slice(0, 4)).toEqual(['No.', "'=Name", 'Day', 'Time']);
    expect(rows.map((r) => Number(r[0]))).toEqual(Array.from({ length: 4_500 }, (_, i) => i + 1));
    expect(rows[0]).toEqual([
      '1',
      'Customer 1 ग्राहक',
      '2026-01-02',
      '2026-01-01 09:31',
      '0.14',
      '1',
      'पुणे',
      'Remark of visit 1, "quoted"',
    ]);
    const res = await fetchFile(j.id);
    expect(Number(res.headers['content-length'])).toBe(done.sizeBytes);
    expect(new Date((await queue.download(admin, j.id)).expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
    // seven days (file purpose), nothing left on the server's disk
    const days = (new Date(done.expiresAt!).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(7);
    expect(spoolFiles()).toEqual([]);
  });

  it('XLSX: the same rows as typed cells', async () => {
    const j = await ask(2_100, 'XLSX');
    await runner.drain();
    const rows = readXlsx((await fetchFile(j.id)).body as Buffer, { maxRows: 5_000 });
    expect(rows).toHaveLength(2_101);
    expect(rows[0]!.slice(0, 2)).toEqual(['No.', '=Name']);
    expect(rows.slice(1).map((r) => Number(r[0]))).toEqual(Array.from({ length: 2_100 }, (_, i) => i + 1));
  });

  it('PDF: every row once, organization and person on the first page; more rows than a PDF may have → 400', async () => {
    const j = await ask(2_100, 'PDF');
    await runner.drain();
    expect(await queue.get(admin, j.id)).toMatchObject({ status: 'READY', rows: 2_100 });
    const res = await fetchFile(j.id);
    expect(res.headers['content-type']).toContain('application/pdf');
    const { pages, total } = readPdf(res.body as Buffer);
    expect(total).toBe(String(pages.length));
    const who = await h.owner.user.findUniqueOrThrow({ where: { id: admin.userId } });
    expect(pages[0]!.text).toContain(`Tenant ${A.code}`);
    expect(pages[0]!.text).toContain(`Made by: ${who.name}`);
    expect(pages.flatMap((p) => p.text.match(/Remark of visit \d+/g) ?? [])).toEqual(
      Array.from({ length: 2_100 }, (_, i) => `Remark of visit ${i + 1}`),
    );
    const before = await h.owner.exportJob.count({ where: { tenantId: A.tenantId } });
    await expect(ask(10_001, 'PDF')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'TOO_MANY_ROWS', total: 10_001, max: 10_000 },
    });
    expect(await h.owner.exportJob.count({ where: { tenantId: A.tenantId } })).toBe(before);
  });

  it('PDF: cancelled between two batches, no file; asked for before the upgrade, it is made all the same', async () => {
    const j = await ask(6_000, 'PDF');
    hooks.beforeBatch = async (after) => {
      if (after === 2_000) await queue.cancel(admin, j.id);
    };
    await runner.drain();
    delete hooks.beforeBatch;
    expect(await job(j.id)).toMatchObject({ status: 'CANCELLED', reason: 'BY_USER', fileId: null });
    expect(spoolFiles()).toEqual([]);
    const old = await ask(3, 'PDF');
    const d = (await job(old.id)).definition as Record<string, unknown>;
    for (const k of ['timeFormat', 'organization', 'person']) delete d[k];
    await h.owner.exportJob.update({ where: { id: old.id }, data: { definition: d as never } });
    await runner.drain();
    expect((await job(old.id)).status).toBe('READY');
  });

  it('cancel: waiting, running (stops at the next batch, no file), finished → 409, twice is the same as once', async () => {
    const waiting = await ask(10);
    expect(await queue.cancel(admin, waiting.id)).toMatchObject({ status: 'CANCELLED', reason: 'BY_USER' });
    expect(await queue.cancel(admin, waiting.id)).toMatchObject({ status: 'CANCELLED' });
    const running = await ask(6_000);
    hooks.beforeBatch = async (after) => {
      if (after === 2_000) await queue.cancel(admin, running.id);
    };
    await runner.drain();
    expect(await queue.get(admin, running.id)).toMatchObject({ status: 'CANCELLED', reason: 'BY_USER' });
    expect(await h.owner.fileMetadata.count({ where: { parentId: running.id } })).toBe(0);
    expect(spoolFiles()).toEqual([]);
    delete hooks.beforeBatch;
    const ready = await ask(10);
    await runner.drain();
    await expect(queue.cancel(admin, ready.id)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  // ───────────────────────────── who may have it ─────────────────────────────

  it('a job belongs to its person and organization; the files API gives no way around the download check', async () => {
    const j = await ask(5);
    await runner.drain();
    for (const other of [adminB, systemActor(A.tenantId, A.userId)])
      for (const call of ['get', 'download', 'cancel'] as const)
        await expect(queue[call](other, j.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await queue.list(adminB)).items.map((x) => x.id)).not.toContain(j.id);
    const { fileId } = await job(j.id);
    await h.http().get(`/api/v1/files/${fileId}`).set(web.headers).expect(404);
    await h.http().post(`/api/v1/files/${fileId}/presign-download`).set(web.headers).expect(404);
  });

  it('rows come from the person’s own organization, by RLS and scope', async () => {
    const j = await queue.request(adminB, { kind: 'test.customers', source: {}, format: 'CSV', locale: 'en' });
    await runner.drain();
    const own = await h.owner.customer.findMany({
      where: { tenantId: B.tenantId, deletedAt: null },
      orderBy: { code: 'asc' },
      select: { id: true, code: true },
    });
    expect(own.length).toBeGreaterThan(0);
    const csv = ((await fetchFile(j.id, adminB)).body as Buffer).toString('utf8').replace(/^\ufeff/, '');
    expect(parseCsv(csv).rows.map((r) => r[0])).toEqual(own.map((c) => c.code));
    // whose records are inside is stored with the job and given to both checks of the source
    expect(asked).toHaveLength(2);
    for (const a of asked) expect([...a.customerIds].sort()).toEqual(own.map((c) => c.id).sort());
  });

  it('access lost: before the run, between two batches, and at the download (file deleted, 403 stays)', async () => {
    const setStatus = (status: 'ACTIVE' | 'INACTIVE') =>
      h.owner.user.update({ where: { id: admin.userId }, data: { status } });
    const before = await ask(10);
    await setStatus('INACTIVE');
    await expect(ask(1)).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
    await runner.drain();
    await setStatus('ACTIVE');
    expect(await queue.get(admin, before.id)).toMatchObject({ status: 'CANCELLED', reason: 'ACCESS_LOST' });

    const during = await ask(6_000);
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'ORG_ADMIN' } });
    const keys = (without?: string) =>
      h.owner.role.update({
        where: { id: role.id },
        data: { permissionKeys: role.permissionKeys.filter((k) => k !== without) },
      });
    hooks.beforeBatch = async (after) => {
      if (after === 2_000) await keys('report.standard.view');
    };
    await runner.drain();
    await keys();
    delete hooks.beforeBatch;
    expect(await queue.get(admin, during.id)).toMatchObject({ status: 'CANCELLED', reason: 'ACCESS_LOST' });
    expect((await job(during.id)).progressRows).toBe(4_000);
    expect(spoolFiles()).toEqual([]);

    const after = await ask(10);
    await runner.drain();
    await keys('report.export.run');
    await expect(queue.download(admin, after.id)).rejects.toMatchObject({ code: 'EXPORT_SCOPE_CHANGED' });
    await keys();
    // the key is back, the file is not
    await expect(queue.download(admin, after.id)).rejects.toMatchObject({ code: 'EXPORT_EXPIRED' });
    const file = await h.owner.fileMetadata.findFirstOrThrow({ where: { parentId: after.id } });
    expect(file.status).toBe('DELETED');
  });

  it('module, feature and the source’s own rule are asked at the download as well', async () => {
    const j = await ask(3);
    await runner.drain();
    hooks.mayDownload = () => false;
    await expect(queue.download(admin, j.id)).rejects.toMatchObject({ code: 'EXPORT_SCOPE_CHANGED' });
    const override = (featureKey: string) =>
      h.owner.tenantEntitlementOverride.create({
        data: { tenantId: A.tenantId, featureKey, enabled: false, reason: 'test' },
      });
    const bump = () =>
      h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    for (const [key, code] of [
      ['reports', 'MODULE_NOT_ENABLED'],
      ['data_export', 'FEATURE_NOT_INCLUDED'],
    ] as const) {
      await override(key);
      await bump();
      await expect(ask(1), key).rejects.toMatchObject({ code });
      await h.owner.tenantEntitlementOverride.deleteMany({ where: { tenantId: A.tenantId, featureKey: key } });
      await bump();
    }
    expect((await ask(1)).status).toBe('QUEUED');
  });

  it('scope smaller after the last batch: once → runs again, twice → FAILED SCOPE_CHANGED', async () => {
    const once = await ask(10);
    hooks.stillValid = (attempt) => attempt > 1;
    await runner.drain();
    expect(await job(once.id)).toMatchObject({ status: 'READY', attempt: 2, rowCount: 10 });
    const twice = await ask(10);
    hooks.stillValid = () => false;
    await runner.drain();
    expect(await job(twice.id)).toMatchObject({ status: 'FAILED', reason: 'SCOPE_CHANGED', attempt: 2, fileId: null });
  });

  // ───────────────────────────── limits ─────────────────────────────

  it('limits: rows, waiting jobs, running time, file size', async () => {
    await expect(ask(2_000_001)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'TOO_MANY_ROWS', total: 2_000_001, max: 2_000_000 },
    });
    const big = await ask(60_000);
    expect(big.orderApplied).toBe('DEFAULT');
    await queue.cancel(admin, big.id);

    const small = await ask(3_000);
    await another({ EXPORT_JOB_MAX_BYTES: 1_000 }).drain();
    expect(await job(small.id)).toMatchObject({ status: 'FAILED', reason: 'FILE_TOO_LARGE' });
    const slow = await ask(3_000);
    await another({ EXPORT_JOB_MAX_MINUTES: 0 }).drain();
    expect(await job(slow.id)).toMatchObject({ status: 'FAILED', reason: 'TIME_LIMIT' });
    const grown = await ask(3_000);
    await another({ EXPORT_JOB_MAX_ROWS: 2_500 }).drain();
    expect(await job(grown.id)).toMatchObject({ status: 'FAILED', reason: 'TOO_MANY_ROWS' });
    expect(spoolFiles()).toEqual([]);

    // ten may wait, also when two requests come at the same time
    for (let i = 0; i < 9; i++) await ask(1);
    const last = await Promise.allSettled([ask(1), ask(1)]);
    expect(last.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((last.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'TOO_MANY_WAITING', max: 10 },
    });
  }, 60_000);

  it('a count that takes longer than five seconds is replaced by the planner’s estimate; the file has the real number', async () => {
    hooks.countSleep = 30;
    const t0 = Date.now();
    const j = await ask(20);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(j).toMatchObject({ status: 'QUEUED', totalEstimated: true });
    expect(j.totalRows).toBeGreaterThan(0);
    await runner.drain();
    expect(await queue.get(admin, j.id)).toMatchObject({ status: 'READY', rows: 20 });
  }, 30_000);

  it('monthly rows: finished rows count, waiting ones are reserved, failed and cancelled ones are free; shown as usage', async () => {
    const limit = async (n: number) => {
      await h.owner.tenantEntitlementOverride.upsert({
        where: { tenantId_featureKey: { tenantId: B.tenantId, featureKey: 'export_rows_per_month' } },
        create: { tenantId: B.tenantId, featureKey: 'export_rows_per_month', limitValue: n, reason: 'test' },
        update: { limitValue: n },
      });
      await h.owner.tenant.update({ where: { id: B.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    };
    const webB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    const used = async () => {
      const r = await h.http().get('/api/v1/admin/entitlements').set(webB.headers).expect(200);
      return (r.body.data.items as { key: string; used: number; limit: number }[]).find(
        (i) => i.key === 'export_rows_per_month',
      );
    };
    const base = (await used())!.used;
    await limit(base + 100);
    const first = await ask(60, 'CSV', adminB);
    await expect(ask(41, 'CSV', adminB)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      details: { limitKey: 'export_rows_per_month', used: base + 60, limit: base + 100, requested: 41 },
    });
    // reserved, not yet used
    expect(await used()).toMatchObject({ used: base, limit: base + 100 });
    await runner.drain();
    expect((await job(first.id)).status).toBe('READY');
    expect(await used()).toMatchObject({ used: base + 60 });
    const cancelled = await ask(40, 'CSV', adminB);
    await queue.cancel(adminB, cancelled.id);
    const rest = await ask(40, 'CSV', adminB);
    // the limit became smaller while it waited: it fails, and does not count
    await limit(base + 80);
    await runner.drain();
    expect(await job(rest.id)).toMatchObject({ status: 'FAILED', reason: 'QUOTA_EXCEEDED' });
    expect(await used()).toMatchObject({ used: base + 60 });
    // last month does not count
    await h.owner.exportJob.update({
      where: { id: first.id },
      data: { finishedAt: new Date(Date.now() - 32 * 86_400_000) },
    });
    expect(await used()).toMatchObject({ used: base });
    // export files do not use up the storage of the plan
    expect(await h.app.get(PrismaService).withTenant(B.tenantId, storedBytes)).toBe(0);
  });

  // ───────────────────────────── several processes, failures ─────────────────────────────

  it('two processes, one job: one runs it; one job at once per person', async () => {
    const j = await ask(3_000);
    const [x, y] = [another(), another()];
    const got = await Promise.all([x.claim(A.tenantId, j.id), y.claim(A.tenantId, j.id)]);
    expect(got.filter(Boolean)).toHaveLength(1);
    const second = await ask(1);
    expect(await x.claim(A.tenantId, second.id)).toBeNull();
    await (got[0] ? x : y).run(got.find(Boolean)!);
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 1 });
    expect(await x.claim(A.tenantId, second.id)).not.toBeNull();
  });

  it('two at once per organization, and organizations take turns', async () => {
    const people = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const u = await h.owner.user.create({
          data: {
            tenantId: A.tenantId,
            employeeCode: `P-${n}`,
            name: `P${n}`,
            mobile: `98000000${n}0`,
            status: 'ACTIVE',
          } as never,
        });
        const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'ORG_ADMIN' } });
        await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId: role.id } as never });
        return systemActor(A.tenantId, u.id);
      }),
    );
    const mine = [];
    for (const p of people) mine.push(await ask(1, 'CSV', p));
    const other = await ask(1, 'CSV', adminB);
    const r = another();
    expect(await r.claim(A.tenantId, mine[0]!.id)).not.toBeNull();
    // organization A was started last, so B's younger job is next, then A's second one; A's third has to wait
    const next = async () => {
      const j = await (r as unknown as { claimNext(): Promise<{ id: string } | null> }).claimNext();
      return j?.id ?? null;
    };
    expect([await next(), await next(), await next()]).toEqual([other.id, mine[1]!.id, null]);
  });

  it('an attempt that lost its lease can neither finish nor touch the result of the next one', async () => {
    const j = await ask(3_000);
    let pause: () => void = () => undefined;
    const reached = new Promise<void>((ok) => {
      hooks.beforeBatch = async (after, attempt) => {
        if (attempt !== 1 || after !== 2_000) return;
        ok();
        await new Promise<void>((go) => (pause = go));
      };
    });
    const old = another().drain();
    await reached;
    await expireLease(j.id);
    await another().drain();
    const ready = await job(j.id);
    expect(ready).toMatchObject({ status: 'READY', attempt: 2, rowCount: 3_000 });
    pause();
    await old;
    expect(await job(j.id)).toEqual(ready);
    expect((await csvOf(j.id)).rows).toHaveLength(3_000);
    expect(spoolFiles()).toEqual([]);
  });

  it('a mistake in the middle: tried again from the first row, after the third attempt FAILED', async () => {
    const j = await ask(3_000);
    hooks.beforeBatch = (after, attempt) => {
      if (after === 2_000 && attempt < 3) throw new Error('connection to the moon lost');
    };
    await another().drain();
    // the lease is the pause before the next attempt
    expect(await job(j.id)).toMatchObject({ status: 'RUNNING', attempt: 1 });
    await expireLease(j.id);
    await another().drain();
    await expireLease(j.id);
    await another().drain();
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 3 });
    expect((await csvOf(j.id)).rows).toHaveLength(3_000);

    const bad = await ask(10);
    hooks.beforeBatch = () => {
      throw new Error('always');
    };
    for (let i = 0; i < 3; i++) {
      await another().drain();
      if ((await job(bad.id)).status === 'RUNNING') await expireLease(bad.id);
    }
    expect(await job(bad.id)).toMatchObject({ status: 'FAILED', reason: 'INTERNAL_ERROR', attempt: 3 });
    expect(spoolFiles()).toEqual([]);
  });

  it('a server that is stopped gives its job back; the next one finishes it', async () => {
    const j = await ask(6_000);
    const r = another();
    let stopped: Promise<void> = Promise.resolve();
    hooks.beforeBatch = (after) => {
      if (after === 2_000) stopped = r.onModuleDestroy();
    };
    await r.drain();
    await stopped;
    expect(await job(j.id)).toMatchObject({ status: 'QUEUED', attempt: 1, leaseUntil: null });
    delete hooks.beforeBatch;
    await another().drain();
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 2, rowCount: 6_000 });
  });

  it('a process killed in the middle (SIGKILL): another one finishes with every row once, its temporary file is deleted', async () => {
    const j = await ask(40_000, 'CSV', admin, { pauseMs: 60 });
    const child = spawn(process.execPath, ['--import', 'tsx', 'test/support/export-worker.ts'], {
      env: { ...process.env, LOG_LEVEL: 'error' },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const ended = new Promise<string | null>((ok) => child.on('exit', (_code, signal) => ok(signal)));
    for (let i = 0; i < 400 && (await job(j.id)).progressRows < 10_000; i++)
      await new Promise((r) => setTimeout(r, 50));
    child.kill('SIGKILL');
    expect(await ended).toBe('SIGKILL');
    const dead = await job(j.id);
    expect(dead).toMatchObject({ status: 'RUNNING', attempt: 1, fileId: null });
    expect(dead.progressRows).toBeGreaterThanOrEqual(10_000);
    expect(dead.progressRows).toBeLessThan(40_000);
    const [left] = spoolFiles();
    expect(left).toBe(`export-${j.id}-1.part`);
    expect(statSync(path.join(spool, left!)).mode & 0o777).toBe(0o600);

    // as long as the lease holds, nobody takes the job and its file stays
    await runner.drain();
    expect((await job(j.id)).attempt).toBe(1);
    expect(await runner.sweep()).toBe(0);
    await expireLease(j.id);
    await runner.drain();
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 2, rowCount: 40_000 });
    expect((await csvOf(j.id)).rows.map((r) => Number(r[0]))).toEqual(Array.from({ length: 40_000 }, (_, i) => i + 1));
    expect(await runner.sweep()).toBe(1);
    expect(spoolFiles()).toEqual([]);
  }, 90_000);

  it('sync goes on: during a long batch a pull gets a row that was written after the batch began', async () => {
    const field = await login(h, A.code);
    const mine = await h.owner.customer.findFirstOrThrow({
      where: { tenantId: A.tenantId, assignedUserId: A.userId, deletedAt: null },
    });
    const pull = async (cursor?: string) =>
      (
        await h
          .http()
          .get(`/api/v1/mobile/sync/pull?dataset=customers${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
          .set(field.headers)
          .expect(200)
      ).body.data as {
        changes: { id: string; record: { name: string } | null }[];
        nextCursor: string;
        hasMore: boolean;
      };
    let cursor = '';
    for (let more = true; more;) {
      const p = await pull(cursor);
      [cursor, more] = [p.nextCursor, p.hasMore];
    }
    const j = await ask(10, 'CSV', admin, { pauseMs: 3_000 });
    const running = another().drain();
    const batch = async () =>
      (
        await h.owner.$queryRaw<{ xid: string | null }[]>`
          SELECT backend_xid::text AS xid FROM pg_stat_activity
           WHERE datname = current_database() AND state = 'active' AND query LIKE '%AS pause%' AND pid <> pg_backend_pid()`
      )[0];
    let seen = await batch();
    for (let i = 0; !seen && i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      seen = await batch();
    }
    expect(seen).toEqual({ xid: null });
    await h.owner.customer.update({ where: { id: mine.id }, data: { name: 'Written meanwhile' } });
    const got = await pull(cursor);
    expect(await batch()).toEqual({ xid: null }); // the batch is still running
    expect(got.changes.find((c) => c.id === mine.id)?.record?.name).toBe('Written meanwhile');
    await running;
    expect((await job(j.id)).status).toBe('READY');
  });

  it('a source cannot write while it reads: PostgreSQL refuses it, the job fails, nothing is stored', async () => {
    const j = await ask(10);
    hooks.sql = Prisma.sql`UPDATE export_jobs SET kind = 'x' WHERE id = ${j.id}::uuid`;
    for (let i = 0; i < 3; i++) {
      await another().drain();
      if ((await job(j.id)).status === 'RUNNING') await expireLease(j.id);
    }
    expect(await job(j.id)).toMatchObject({ status: 'FAILED', reason: 'INTERNAL_ERROR', kind: 'test.numbers' });
  });

  it('temporary files: only the runner’s own, only of attempts that no longer run', async () => {
    mkdirSync(spool, { recursive: true });
    const foreign = path.join(spool, 'notes.txt');
    writeFileSync(foreign, 'x');
    writeFileSync(path.join(spool, `export-${randomUUID()}-1.part`), 'x');
    expect(await runner.sweep()).toBe(1);
    expect(existsSync(foreign)).toBe(true);
  });

  // ───────────────────────────── after seven days ─────────────────────────────

  it('after seven days: file deleted, job EXPIRED and still in the list, download → 410', async () => {
    const j = await ask(5);
    await runner.drain();
    const file = await h.owner.fileMetadata.findFirstOrThrow({ where: { parentId: j.id } });
    expect(await h.owner.exportJobSubject.count({ where: { jobId: j.id } })).toBe(1);
    const past = new Date(Date.now() - 1000);
    await h.owner.exportJob.update({ where: { id: j.id }, data: { expiresAt: past } });
    await expect(queue.download(admin, j.id)).rejects.toMatchObject({ code: 'EXPORT_EXPIRED' });
    await h.owner.fileMetadata.update({ where: { id: file.id }, data: { retainUntil: past } });
    await h.app
      .get(FilesMaintenanceJob)
      .run({ asOf: A.today, asOfFixed: false, trigger: 'MANUAL', tenantId: A.tenantId });
    expect(await h.app.get(FileStorageAdapter).head(file.storageKey)).toBeNull();
    expect((await queue.list(admin)).items.find((x) => x.id === j.id)).toMatchObject({ status: 'EXPIRED', rows: 5 });
    expect(await h.owner.exportJobSubject.count({ where: { jobId: j.id } })).toBe(0);
    await expect(queue.download(admin, j.id)).rejects.toMatchObject({ code: 'EXPORT_EXPIRED' });
  });

  it('the platform may look for waiting jobs but not change one; subjects are the organization’s own', async () => {
    const j = await ask(1);
    const prisma = h.app.get(PrismaService);
    const n = await prisma.withPlatform((tx) => tx.exportJob.count({ where: { id: j.id } }));
    expect(n).toBe(1);
    const changed = await prisma
      .withPlatform((tx) => tx.exportJob.updateMany({ where: { id: j.id }, data: { status: 'CANCELLED' } }))
      .catch(() => ({ count: 0 }));
    expect(changed.count).toBe(0);
    await h.owner.exportJobSubject.create({ data: { jobId: j.id, tenantId: A.tenantId } });
    expect(await prisma.withTenant(B.tenantId, (tx) => tx.exportJobSubject.count({ where: { jobId: j.id } }))).toBe(0);
    expect(await prisma.withTenant(A.tenantId, (tx) => tx.exportJobSubject.count({ where: { jobId: j.id } }))).toBe(1);
  });
});
