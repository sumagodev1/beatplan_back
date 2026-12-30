import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterEach, vi } from 'vitest';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { AppError } from '../../src/common/errors/app-error.js';
import type { ErrorCode } from '../../src/contracts/error-codes.js';
import { RequestContext, type RequestContextStore } from '../../src/common/context/request-context.js';
import { type AuthContext, systemActor } from '../../src/common/decorators/auth-context.js';
import { logger } from '../../src/common/logging/logger.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { FilesService } from '../../src/files/files.service.js';
import { FileStorageAdapter } from '../../src/files/storage.adapter.js';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { ExportQueue } from '../../src/insights/exports/export-queue.service.js';
import { RUNNING_PER_ORG } from '../../src/insights/exports/export-job.js';
import { ExportRunner, exportTimes } from '../../src/insights/exports/export-runner.js';
import { type ExportClosed, ExportSources } from '../../src/insights/exports/source.js';
import { FilesMaintenanceJob } from '../../src/jobs/field-jobs.js';
import { JobScheduler } from '../../src/jobs/scheduled-job.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { currentTx } from '../../src/prisma/tx-scope.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { type Hooks, numbersSource } from '../support/export-sources.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

/** Phase 11 B7a, second review: what goes wrong around an export job, and what it may not do to others. */
type Tenant = Awaited<ReturnType<typeof seedTestTenant>>;
const pgQuery = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;
const textOf = (q: unknown) => (typeof q === 'string' ? q : ((q as { text?: string } | null)?.text ?? ''));
const prismaError = (message: string) =>
  Object.assign(new Error(message), { code: 'P2028', name: 'PrismaClientKnownRequestError' });
const overTime = () =>
  Promise.reject(
    prismaError('A query cannot be executed on an expired transaction. The timeout for this transaction was 15000 ms'),
  );

describeDb('Phase 11 B7a — an export that goes wrong stays its own problem', () => {
  let h: Harness;
  let A: Tenant;
  let B: Tenant;
  let a: AuthContext;
  let b: AuthContext;
  let queue: ExportQueue;
  let spool: string;
  const hooks: Hooks = {};
  let closed: ExportClosed = () => Promise.resolve();
  const times = { ...exportTimes };

  const actor = async (t: Tenant) =>
    systemActor(
      t.tenantId,
      (await h.owner.user.findFirstOrThrow({ where: { tenantId: t.tenantId, email: t.adminEmail } })).id,
    );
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
  const ask = (rows: number, who = a, more: object = {}) =>
    queue.request(who, { kind: 'test.numbers', source: { rows, ...more }, format: 'CSV', locale: 'en' });
  const job = (id: string) => h.owner.exportJob.findUniqueOrThrow({ where: { id } });
  const maintain = (t: Tenant) =>
    h.app.get(FilesMaintenanceJob).run({ asOf: t.today, asOfFixed: false, trigger: 'MANUAL', tenantId: t.tenantId });
  /** The pause of a job that could not be taken is over. */
  const pauseOver = (r: ExportRunner, id: string) => {
    const { stuck } = r as unknown as { stuck: Map<string, { until: number }> };
    stuck.get(id)!.until = Date.now() - 1;
  };
  /** What a request of a person of organization A looks like to the code it calls. */
  const requestOfA = (): RequestContextStore => ({
    requestId: 'request-of-A',
    tenantId: A.tenantId,
    userId: a.userId,
    sessionId: randomUUID(),
    ip: '10.1.2.3',
    userAgent: 'browser of A',
    channel: 'WEB',
  });

  beforeAll(async () => {
    spool = await mkdtemp(path.join(tmpdir(), 'beatplan-export-faults-'));
    h = await createHarness({ EXPORT_WORKERS: '0', EXPORT_SPOOL_DIR: spool });
    [A, B] = [await seedTestTenant(h, 'EFA'), await seedTestTenant(h, 'EFB')];
    [a, b] = [await actor(A), await actor(B)];
    queue = h.app.get(ExportQueue);
    h.app.get(ExportSources).register(numbersSource(hooks));
    h.app.get(ExportSources).onClosed((tx, j) => closed(tx, j));
  }, 120_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const k of Object.keys(hooks) as (keyof Hooks)[]) delete hooks[k];
    closed = () => Promise.resolve();
    Object.assign(exportTimes, times);
    await h.owner.exportJob.updateMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'CANCELLED', leaseUntil: null },
    });
  });
  afterAll(async () => h?.close());

  // ───────────────────────────── M2 ─────────────────────────────

  it('cancelled while a process takes the job: it stays cancelled', async () => {
    const j = await ask(5);
    let commit!: () => void;
    let updated!: (pid: number) => void;
    const go = new Promise<void>((r) => (commit = r));
    const pidOf = new Promise<number>((r) => (updated = r));
    const cancelling = h.owner.$transaction(async (tx) => {
      await tx.exportJob.update({ where: { id: j.id }, data: { status: 'CANCELLED', reason: 'BY_USER' } });
      const [r] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      updated(r!.pid);
      await go;
    });
    const pid = await pidOf;
    const taken = another().claim(A.tenantId, j.id);
    // the cancel commits only when the other process has come as far as it can
    await vi.waitFor(async () => {
      const [w] = await h.owner.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
      expect(w!.n).toBe(1);
    }, 4_000);
    commit();
    await cancelling;
    expect(await taken).toBeNull();
    expect(await job(j.id)).toMatchObject({ status: 'CANCELLED', reason: 'BY_USER', attempt: 0 });
  });

  // ───────────────────────────── M3 ─────────────────────────────

  it('a job whose end cannot be announced: ended all the same, and the others go on at once', async () => {
    const bad = await ask(5);
    await h.owner.exportJob.update({
      where: { id: bad.id },
      data: { status: 'RUNNING', attempt: 3, leaseUntil: new Date(Date.now() - 1000) },
    });
    const good = await ask(5, b);
    closed = (_tx, x) => (x.id === bad.id ? Promise.reject(new Error('listener fails')) : Promise.resolve());
    await another().drain();
    expect(await job(good.id)).toMatchObject({ status: 'READY' });
    expect(await job(bad.id)).toMatchObject({ status: 'FAILED', reason: 'MAX_ATTEMPTS', leaseUntil: null });
  });

  it('a job that cannot be taken: a pause, the others go on, after the third try it is ended', async () => {
    const [bad, good] = [await ask(5), await ask(5, b)];
    const r = another();
    const claim = r.claim.bind(r);
    const tries = vi.spyOn(r, 'claim').mockImplementation((t, id) => {
      if (id === bad.id) return Promise.reject(new Error('broken row'));
      return claim(t, id);
    });
    const triedBad = () => tries.mock.calls.filter(([, id]) => id === bad.id).length;
    await r.drain();
    expect((await job(good.id)).status).toBe('READY');
    expect(triedBad()).toBe(1);
    await r.drain();
    expect(triedBad()).toBe(1); // still paused
    pauseOver(r, bad.id);
    await r.drain();
    expect([triedBad(), (await job(bad.id)).status]).toEqual([2, 'QUEUED']);
    pauseOver(r, bad.id);
    await r.drain();
    expect(triedBad()).toBe(3);
    expect(await job(bad.id)).toMatchObject({ status: 'FAILED', reason: 'INTERNAL_ERROR' });
  });

  it('ended because it cannot be taken: the person is told once, nothing collected for it stays', async () => {
    const j = await ask(5);
    await h.owner.exportJobSubject.create({ data: { jobId: j.id, tenantId: A.tenantId, userIds: [a.userId] } });
    const told: unknown[] = [];
    closed = (_tx, x) => {
      told.push([x.id, x.status, x.reason]);
      return Promise.resolve();
    };
    const r = another();
    vi.spyOn(r, 'claim').mockRejectedValue(new Error('broken row'));
    for (let i = 0; i < 3; i++) {
      await r.drain();
      pauseOver(r, j.id);
    }
    expect((await job(j.id)).status).toBe('FAILED');
    expect(told).toEqual([[j.id, 'FAILED', 'INTERNAL_ERROR']]);
    expect(await h.owner.exportJobSubject.count({ where: { jobId: j.id } })).toBe(0);
  });

  it('the same when telling it fails: the job is ended all the same', async () => {
    const j = await ask(5);
    closed = () => Promise.reject(new Error('listener fails'));
    const r = another();
    vi.spyOn(r, 'claim').mockRejectedValue(new Error('broken row'));
    for (let i = 0; i < 3; i++) {
      await r.drain();
      pauseOver(r, j.id);
    }
    expect(await job(j.id)).toMatchObject({ status: 'FAILED', reason: 'INTERNAL_ERROR' });
  });

  it('taking a job is too slow, again and again: the job waits, and is made when the database is fast again', async () => {
    const [j, other] = [await ask(5), await ask(5, b)];
    const r = another();
    const claim = r.claim.bind(r);
    let slow = true;
    const tries = vi.spyOn(r, 'claim').mockImplementation((t, id) => (slow && id === j.id ? overTime() : claim(t, id)));
    for (let i = 0; i < 5; i++) {
      await r.drain();
      await r.drain(); // paused: not tried a second time
      expect(tries.mock.calls.filter(([, id]) => id === j.id)).toHaveLength(i + 1);
      expect(await queue.get(a, j.id)).toMatchObject({ status: 'QUEUED', waiting: 'DATABASE_BUSY' });
      pauseOver(r, j.id);
    }
    expect((await job(other.id)).status).toBe('READY');
    expect(await job(j.id)).toMatchObject({ status: 'QUEUED', attempt: 0, reason: null });
    slow = false;
    let running: unknown;
    hooks.beforeBatch = async () => {
      running ??= await queue.get(a, j.id);
    };
    await r.drain();
    expect(running).toMatchObject({ status: 'RUNNING', waiting: null });
    expect(await queue.get(a, j.id)).toMatchObject({ status: 'READY', waiting: null });
    expect(await job(j.id)).toMatchObject({ attempt: 1 });
  });

  it('a mark nobody could clear ends by itself', async () => {
    const j = await ask(5);
    const mark = (ms: number) =>
      h.owner.exportJob.update({ where: { id: j.id }, data: { busyUntil: new Date(Date.now() + ms) } });
    await mark(60_000);
    expect((await queue.get(a, j.id)).waiting).toBe('DATABASE_BUSY');
    await mark(-1);
    expect((await queue.get(a, j.id)).waiting).toBeNull();
  });

  it('a job that waits for a slow database for half an hour: one warning for operations, not one per try', async () => {
    const j = await ask(5);
    const r = another();
    vi.spyOn(r, 'claim').mockImplementation(overTime);
    const lines = vi.spyOn(logger, 'warn');
    const warnings = () => lines.mock.calls.filter(([x]) => (x as { jobId?: string }).jobId === j.id);
    const tryAgain = async () => {
      await r.drain();
      pauseOver(r, j.id);
    };
    await tryAgain();
    await tryAgain();
    expect(warnings()).toHaveLength(0);
    const { stuck } = r as unknown as { stuck: Map<string, { slowSince: number }> };
    stuck.get(j.id)!.slowSince -= 31 * 60_000;
    for (let i = 0; i < 3; i++) await tryAgain();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]![0]).toMatchObject({ alert: true, tenantId: A.tenantId, minutes: 31 });
    expect((await job(j.id)).status).toBe('QUEUED');
  });

  it('the end of a running job cannot be announced: it does not run again and again', async () => {
    const j = await ask(4_500);
    closed = () => Promise.reject(new Error('listener fails'));
    await another({ EXPORT_JOB_MAX_ROWS: 100 }).drain();
    expect(await job(j.id)).toMatchObject({ status: 'FAILED', reason: 'TOO_MANY_ROWS', attempt: 1 });
  });

  // ───────────────────────────── M4 ─────────────────────────────

  it('a request of A wakes the worker, which runs a job of B: nothing of A is in the audit or the context of B', async () => {
    const j = await ask(5, b);
    const audit = h.app.get(AuditService);
    closed = (tx, x) =>
      audit.record(tx, {
        tenantId: x.tenantId,
        actorUserId: x.createdBy,
        action: 'test.export_done',
        entity: 'export_job',
        entityId: x.id,
      });
    let seen: RequestContextStore | undefined;
    hooks.beforeBatch = () => {
      seen = RequestContext.get();
    };
    const r = another({ EXPORT_WORKERS: 1, JOBS_ENABLED: true });
    RequestContext.run(requestOfA(), () => r.kick());
    await vi.waitFor(async () => expect((await job(j.id)).status).toBe('READY'), 10_000);
    await r.onModuleDestroy();
    const row = await h.owner.auditLog.findFirstOrThrow({ where: { action: 'test.export_done', entityId: j.id } });
    expect(row).toMatchObject({ requestId: `export:${j.id}`, ip: null, userAgent: null, channel: null });
    expect(seen).toMatchObject({ requestId: `export:${j.id}`, tenantId: B.tenantId, userId: b.userId });
    expect([seen!.ip, seen!.userAgent, seen!.sessionId]).toEqual([undefined, undefined, undefined]);
  });

  it('imports and jobs started by hand do not keep the context of the request either', async () => {
    const seen: unknown[] = [];
    const imports = h.app.get(ImportRunner);
    vi.spyOn(imports as unknown as { claim: () => Promise<null> }, 'claim').mockImplementation(() => {
      seen.push(RequestContext.get());
      return Promise.resolve(null);
    });
    RequestContext.run(requestOfA(), () => imports.kick(B.tenantId, randomUUID()));
    await imports.idle();
    const scheduler = h.app.get(JobScheduler);
    const files = h.app.get(FilesMaintenanceJob);
    vi.spyOn(files, 'run').mockImplementation(() => {
      seen.push(RequestContext.get());
      return Promise.resolve({});
    });
    await RequestContext.run(requestOfA(), () =>
      scheduler.runNow(files.key, { trigger: 'MANUAL', tenantId: B.tenantId, wait: true }),
    );
    expect(seen).toEqual([undefined, undefined]);
  });

  // ───────────────────────────── M5 ─────────────────────────────

  it('more people than are stored one by one: the scope is stored as a hash, and any change of it refuses the file', async () => {
    const [many, few] = [await ask(4_500, a, { people: true }), await ask(100, b, { people: true })];
    await another({ EXPORT_JOB_MAX_SUBJECTS: 100 }).drain();
    expect(await job(many.id)).toMatchObject({ status: 'READY', rowCount: 4_500, scopeType: 'ORG', attempt: 1 });
    const of = (id: string) => h.owner.exportJobSubject.findUniqueOrThrow({ where: { jobId: id } });
    expect(await of(many.id)).toMatchObject({ userIds: [], customerIds: [], nodeIds: [], scopeHash: 'same' });
    const small = await of(few.id);
    expect(small).toMatchObject({ scopeHash: null });
    expect(small.userIds).toHaveLength(100);
    await queue.download(a, many.id);
    hooks.scopeHash = () => 'other';
    await queue.download(b, few.id); // checked by its ids, not by the hash
    await expect(queue.download(a, many.id)).rejects.toMatchObject({ code: 'EXPORT_SCOPE_CHANGED' });
    expect(await job(many.id)).toMatchObject({ status: 'EXPIRED', reason: 'SCOPE_CHANGED' });
  });

  it('the scope of such a file changes while it is written: made again once, then FAILED', async () => {
    const j = await ask(4_500, a, { people: true });
    let n = 0;
    hooks.scopeHash = () => `h${n++}`;
    await another({ EXPORT_JOB_MAX_SUBJECTS: 100 }).drain();
    expect(await job(j.id)).toMatchObject({ status: 'FAILED', reason: 'SCOPE_CHANGED', attempt: 2 });
  });

  // ───────────────────────────── a busy database ─────────────────────────────

  it('the database is busy for a moment: the batch is repeated, every row once, no attempt is lost', async () => {
    exportTimes.busyWaitMs = 5;
    const j = await ask(9_000);
    let busy = 0;
    const seen: unknown[] = [];
    hooks.beforeBatch = async (after) => {
      if (after === 6_000 && busy) seen.push((await queue.get(a, j.id)).waiting);
      if (after === 6_000 && busy++ < 4) throw prismaError('Unable to start a transaction in the given time.');
      if (after === 8_000) seen.push((await queue.get(a, j.id)).waiting);
    };
    await another().drain();
    // the person sees that the server is busy while the step is repeated, and no longer when it went through
    expect(seen).toEqual([...Array<string>(4).fill('DATABASE_BUSY'), null]);
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 1, rowCount: 9_000 });
    expect(busy).toBe(5);
  });

  it('busy for longer than the patience: the job waits again, also in its third attempt', async () => {
    Object.assign(exportTimes, { busyWaitMs: 5, patienceMs: 30 });
    const j = await ask(10);
    await h.owner.exportJob.update({ where: { id: j.id }, data: { attempt: 2 } });
    hooks.beforeBatch = () => {
      throw prismaError('Unable to start a transaction in the given time.');
    };
    const r = another();
    await r.run((await r.claim(A.tenantId, j.id))!);
    expect(await job(j.id)).toMatchObject({ status: 'QUEUED', attempt: 3, reason: null });
    await r.onModuleDestroy();
  });

  it('a step that ends its own connection every time: the job ends after ten times, and the person is told', async () => {
    Object.assign(exportTimes, { busyWaitMs: 5, patienceMs: 20 });
    hooks.sql = Prisma.sql`SELECT pg_terminate_backend(pg_backend_pid())`;
    let [batches, told] = [0, 0];
    hooks.beforeBatch = () => {
      if (++batches > 60) delete hooks.sql; // without a limit the test would never end
    };
    closed = () => {
      told++;
      return Promise.resolve();
    };
    const j = await ask(5);
    const r = another();
    await r.drain();
    expect(await job(j.id)).toMatchObject({ status: 'FAILED', reason: 'INTERNAL_ERROR', attempt: 10 });
    expect(told).toBe(1);
    await r.onModuleDestroy();
  }, 60_000);

  it('attempts lost to a busy database do not use up the three of the job', async () => {
    Object.assign(exportTimes, { busyWaitMs: 5, patienceMs: 20 });
    const j = await ask(5);
    hooks.beforeBatch = (_after, attempt) => {
      if (attempt <= 4) throw prismaError('Unable to start a transaction in the given time.');
      if (attempt <= 6) throw new Error('a mistake');
    };
    const r = another();
    const leaseOver = () =>
      h.owner.exportJob.update({ where: { id: j.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    await r.drain(); // four times busy, then the first mistake
    expect(await job(j.id)).toMatchObject({ status: 'RUNNING', attempt: 5 });
    await leaseOver();
    await r.drain();
    expect(await job(j.id)).toMatchObject({ status: 'RUNNING', attempt: 6 });
    await leaseOver();
    await r.drain();
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 7 });
    await r.onModuleDestroy();
  });

  // ───────────────────────────── REPORT_BUILDING (B7b) ─────────────────────────────

  /** What a report answers while its data is still being prepared (503, retryable). */
  const building = () =>
    new AppError('REPORT_BUILDING' as ErrorCode, 'still being prepared', undefined, { status: 503, retryable: true });

  it('data still being prepared: the job waits in the queue, without a place, and is made whole later', async () => {
    const j = await ask(30);
    let ready = false;
    let seen = 0;
    hooks.beforeBatch = () => {
      if (!ready) throw building();
      seen++;
    };
    const r = another();
    await r.drain();
    const waited = await job(j.id);
    expect(waited).toMatchObject({ status: 'QUEUED', reason: null, buildingAttempts: 1, leaseUntil: null });
    expect(waited.notBefore!.getTime() - Date.now()).toBeGreaterThan(exportTimes.buildingWaitMs - 60_000);
    expect(waited.buildingSince).not.toBeNull();
    expect(await queue.get(a, j.id)).toMatchObject({ status: 'QUEUED', waiting: 'REPORT_BUILDING' });
    // not taken before its time, also when asked directly
    await r.drain();
    expect(await r.claim(A.tenantId, j.id)).toBeNull();
    expect(await job(j.id)).toMatchObject({ status: 'QUEUED', attempt: 1 });
    // the data is there: the whole file, every row once
    ready = true;
    await h.owner.exportJob.update({ where: { id: j.id }, data: { notBefore: new Date(Date.now() - 1000) } });
    await r.drain();
    expect(await job(j.id)).toMatchObject({ status: 'READY', rowCount: 30, attempt: 2 });
    expect(seen).toBeGreaterThan(0);
    expect(await queue.get(a, j.id)).toMatchObject({ status: 'READY', waiting: null, reason: null });
    await r.onModuleDestroy();
  });

  it('still being prepared after the longest wait: FAILED REPORT_BUILDING; waiting costs none of the three attempts', async () => {
    const j = await ask(5);
    hooks.beforeBatch = () => {
      throw building();
    };
    const r = another();
    const again = () =>
      h.owner.exportJob.update({ where: { id: j.id }, data: { notBefore: new Date(Date.now() - 1) } });
    for (let i = 0; i < 4; i++) {
      await r.drain();
      expect(await job(j.id)).toMatchObject({ status: 'QUEUED', buildingAttempts: i + 1 });
      await again();
    }
    // the first wait began longer ago than the longest wait, a platform setting of 12 hours
    expect(h.app.get<AppConfig>(APP_CONFIG).EXPORT_REPORT_WAIT_HOURS).toBe(12);
    await h.owner.exportJob.update({
      where: { id: j.id },
      data: { buildingSince: new Date(Date.now() - 11 * 3_600_000) },
    });
    await r.drain();
    expect(await job(j.id)).toMatchObject({ status: 'QUEUED', buildingAttempts: 5 });
    await again();
    await h.owner.exportJob.update({
      where: { id: j.id },
      data: { buildingSince: new Date(Date.now() - 12 * 3_600_000 - 1000) },
    });
    await r.drain();
    expect(await job(j.id)).toMatchObject({ status: 'FAILED', reason: 'REPORT_BUILDING', attempt: 6 });
    expect(await queue.get(a, j.id)).toMatchObject({ status: 'FAILED', reason: 'REPORT_BUILDING', waiting: null });
    await r.onModuleDestroy();
  });

  it("waiting jobs hold no place of the person's running exports", async () => {
    let preparing = true;
    hooks.beforeBatch = () => {
      if (preparing) throw building();
    };
    const r = another();
    const w = await ask(5);
    await r.drain();
    expect(await job(w.id)).toMatchObject({ status: 'QUEUED', buildingAttempts: 1 });
    // one running export per person: the waiting one is not it, so the next one is made at once
    preparing = false;
    const next = await ask(4);
    await r.drain();
    expect(await job(next.id)).toMatchObject({ status: 'READY', rowCount: 4 });
    await r.onModuleDestroy();
  });

  it("waiting jobs hold no place of the organization's running exports", async () => {
    let preparing = true;
    hooks.beforeBatch = () => {
      if (preparing) throw building();
    };
    const r = another();
    const waiting = [await ask(5), await ask(6)];
    await r.drain();
    for (const w of waiting) expect(await job(w.id)).toMatchObject({ status: 'QUEUED', buildingAttempts: 1 });
    // as many waiting jobs as the organization may run at once, and a new one still gets its place at once
    expect(waiting.length).toBeGreaterThanOrEqual(RUNNING_PER_ORG);
    preparing = false;
    const next = await ask(3);
    await r.drain();
    expect(await job(next.id)).toMatchObject({ status: 'READY', rowCount: 3 });
    for (const w of waiting) expect(await job(w.id)).toMatchObject({ status: 'QUEUED' });
    await r.onModuleDestroy();
  });

  it('a waiting job can be cancelled, and is not made afterwards', async () => {
    hooks.beforeBatch = () => {
      throw building();
    };
    const r = another();
    const w = await ask(5);
    await r.drain();
    expect(await queue.get(a, w.id)).toMatchObject({ status: 'QUEUED', waiting: 'REPORT_BUILDING' });
    await queue.cancel(a, w.id);
    expect(await queue.get(a, w.id)).toMatchObject({ status: 'CANCELLED', reason: 'BY_USER', waiting: null });
    delete hooks.beforeBatch;
    await h.owner.exportJob.update({ where: { id: w.id }, data: { notBefore: new Date(Date.now() - 1000) } });
    await r.drain();
    expect(await job(w.id)).toMatchObject({ status: 'CANCELLED', attempt: 1, fileId: null });
    await r.onModuleDestroy();
  });

  it('a batch that is too slow is no busy database: it is not repeated and costs its attempt', async () => {
    exportTimes.busyWaitMs = 5;
    const j = await ask(10);
    let n = 0;
    hooks.beforeBatch = () => {
      n++;
      throw prismaError(
        'A query cannot be executed on an expired transaction. The timeout for this transaction was 1 ms',
      );
    };
    const r = another();
    await r.run((await r.claim(A.tenantId, j.id))!);
    expect(n).toBe(1);
    expect(await job(j.id)).toMatchObject({ status: 'RUNNING', attempt: 1 }); // its lease ends after the pause
    await r.onModuleDestroy();
  });

  it('the lease ran out while the job is still written: the clean-up leaves its file alone', async () => {
    const j = await ask(6_000);
    const r = another();
    let swept = -1;
    hooks.beforeBatch = async (after) => {
      if (after !== 2_000) return;
      await h.owner.exportJob.update({ where: { id: j.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
      swept = await r.sweep();
    };
    await r.drain();
    expect(swept).toBe(0);
    expect(await job(j.id)).toMatchObject({ status: 'READY', attempt: 1, rowCount: 6_000 });
    expect(await readdir(spool)).toEqual([]);
  });

  // ───────────────────────────── the stored object ─────────────────────────────

  it('cancelled during the upload, and the clean-up was there first: the object does not stay', async () => {
    const st = h.app.get(FileStorageAdapter);
    let go!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const reached = new Promise<void>((r) => (arrived = r));
    let key = '';
    const put = st.putFile.bind(st);
    vi.spyOn(st, 'putFile').mockImplementation(async (k, file, mime) => {
      key = k;
      arrived();
      await gate;
      return put(k, file, mime);
    });
    const j = await ask(10);
    const run = another().drain();
    await reached;
    await queue.cancel(a, j.id);
    await maintain(A);
    go();
    await run;
    const f = await h.owner.fileMetadata.findFirstOrThrow({ where: { parentId: j.id } });
    expect([f.status, f.purgedAt !== null]).toEqual(['DELETED', true]);
    expect(await st.head(key)).toBeNull();
    expect((await job(j.id)).status).toBe('CANCELLED');
  });

  it('the answer to the last COMMIT is lost: the job is ready and keeps its file', async () => {
    exportTimes.busyWaitMs = 5;
    const j = await ask(10);
    let [on, lost] = [null as pg.Client | null, 0];
    const arm = (c: pg.Client) => (on = c);
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...q: unknown[]) {
      const text = textOf(q[0]);
      if (/INSERT INTO "public"."export_job_subjects"/.test(text)) arm(this);
      const r = pgQuery.apply(this, q);
      if (on !== this || text !== 'COMMIT' || lost) return r as never;
      lost++;
      return Promise.resolve(r).then(() => {
        throw new Error('Connection terminated unexpectedly');
      }) as never;
    });
    await another().drain();
    vi.restoreAllMocks();
    expect(lost).toBe(1);
    const done = await job(j.id);
    expect(done).toMatchObject({ status: 'READY', attempt: 1 });
    const f = await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: done.fileId! } });
    expect(f.status).toBe('READY');
    expect((await h.app.get(FileStorageAdapter).head(f.storageKey))?.sizeBytes).toBe(Number(f.sizeBytes));
  });

  it('files.maintenance deletes what interrupted uploads left, not what is being written, only of its organization', async () => {
    const root = path.resolve(h.app.get<AppConfig>(APP_CONFIG).STORAGE_LOCAL_DIR);
    const dirOf = (t: Tenant) => path.join(root, 't', t.tenantId, '2020', '01');
    const old = new Date(Date.now() - 72 * 3_600_000);
    const [left, busy, object] = ['x.0123456789ab.part', 'y.0123456789ab.part', 'z'];
    for (const t of [A, B]) {
      await mkdir(dirOf(t), { recursive: true });
      for (const n of [left, busy, object]) await writeFile(path.join(dirOf(t), n), 'x');
      for (const n of [left, object]) await utimes(path.join(dirOf(t), n), old, old);
    }
    const st = h.app.get(FileStorageAdapter);
    const sweep = st.sweepParts.bind(st);
    let inTx: boolean | null = null;
    vi.spyOn(st, 'sweepParts').mockImplementation((t, age) => {
      inTx = currentTx() !== null;
      return sweep(t, age);
    });
    await maintain(A);
    expect(inTx).toBe(false); // reading a large folder keeps no transaction open
    expect((await readdir(dirOf(A))).sort()).toEqual([busy, object]);
    expect((await readdir(dirOf(B))).sort()).toEqual([left, busy, object]);
  });
});
