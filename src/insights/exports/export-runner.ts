import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { detached } from '../../common/context/detached.js';
import { AppError } from '../../common/errors/app-error.js';
import { RequestContext } from '../../common/context/request-context.js';
import { logger } from '../../common/logging/logger.js';
import { CommitOutcomeUnknownError, isDatabaseBusy, isOverTime } from '../../common/prisma-errors.js';
import { APP_CONFIG } from '../../config/config.module.js';
import { type AppConfig, jobsEnabled } from '../../config/config.schema.js';
import { FilesService } from '../../files/files.service.js';
import { FileStorageAdapter } from '../../files/storage.adapter.js';
import type { ExportJob, Prisma } from '../../generated/prisma/client.js';
import { ORG_SETTINGS_DEFAULTS } from '../../org-setup/org-defaults.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ExportAccessService } from './export-access.js';
import {
  dropObjects,
  EXPORT_PARENT,
  EXPORT_PURPOSE,
  exportQuota,
  lockExports,
  refOf,
  RUNNING_PER_ORG,
  RUNNING_PER_PERSON,
  storedOf,
} from './export-job.js';
import { narrowerLine } from './narrower.js';
import {
  type ExportBatch,
  type ExportJobRef,
  type ExportSource,
  ExportSources,
  type ExportViewer,
  storedBits,
  SubjectSet,
} from './source.js';
import { SinkFull, SpoolFile } from './spool.js';
import { type ExportFormat, maxRowsOf, writerOf } from './writers.js';

/** Rows per batch; each batch is one short transaction. */
export const EXPORT_BATCH = 2_000;
/** A RUNNING job whose lease was not renewed for this long belongs to a process that is gone. */
export const EXPORT_LEASE_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;
/** Jobs of other processes, expired leases and temporary files nobody needs any more. */
const POLL_MS = 15_000;
export const EXPORT_ATTEMPTS = 3;
/** A busy database costs a job none of its attempts, but a step that ends its own connection looks the same: it ends. */
const BUSY_ATTEMPTS = 10;
const BATCH_TIMEOUT_MS = 120_000;
const retryDelayMs = (attempt: number) => Math.min(60_000, 2_000 * 2 ** Math.max(0, attempt - 1));

/**
 * A database that is busy or away for a moment: the same step is tried again, for less time than the lease lasts.
 * Changed by tests only.
 */
export const exportTimes = {
  busyWaitMs: 1_000,
  busyMaxWaitMs: 15_000,
  patienceMs: 4 * 60_000,
  /** Data of a report still being prepared (REPORT_BUILDING): tried again this often (the longest wait: config) */
  buildingWaitMs: 5 * 60_000,
  slowWarnMs: 30 * 60_000,
};
/** `waiting: DATABASE_BUSY` ends by itself this long after the pause, also when nobody could clear it. */
const BUSY_NOTE_MS = 15_000;
/** A job that cannot be taken because of a mistake: pauses before the next try, then it is ended. */
const STUCK_PAUSE_MS = [60_000, 5 * 60_000];
const STUCK_FOREVER_MS = 60 * 60_000;

/** The transaction did not work now, but the same one may in a moment. One that took too long is not repeated. */
/** A report answers that its data is still being prepared (503, retryable): no mistake of the job. */
const isBuilding = (error: unknown): boolean =>
  error instanceof AppError && (error.code as string) === 'REPORT_BUILDING';
const isBusy = (error: unknown): boolean => {
  const e = error instanceof CommitOutcomeUnknownError ? error.cause : error;
  return isDatabaseBusy(e) && !isOverTime(e);
};

type FailReason =
  'TOO_MANY_ROWS' | 'FILE_TOO_LARGE' | 'TIME_LIMIT' | 'QUOTA_EXCEEDED' | 'SCOPE_CHANGED' | 'NOT_AVAILABLE';
/** Ends the run without a retry. */
class StopRun extends Error {
  constructor(
    readonly how: 'GONE' | 'CANCELLED' | 'FAILED' | 'AGAIN' | 'SHUTDOWN',
    readonly reason: FailReason | 'ACCESS_LOST' | null = null,
  ) {
    super(`${how}${reason ? ` ${reason}` : ''}`);
  }
}
type Viewer = ExportViewer;
type Attempt = { tenantId: string; jobId: string; attempt: number };
type Run = Attempt & {
  busyAttempts: number;
  buildingAttempts: number;
  buildingSince: Date | null;
  userId: string;
  startedAt: Date;
};

/**
 * Export runner (PHASE11_CONTRACT §6.2) after the pattern of ImportRunner. The database is the queue: any process may
 * take a waiting job, and a job whose process died (lease of 5 minutes not renewed) is taken over by another attempt.
 * Every attempt starts from the first row and writes to its own temporary file and its own object, so two attempts
 * never mix; only the attempt the row names can finish. Rows go through memory one batch at a time.
 */
@Injectable()
export class ExportRunner implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly workers = new Set<Promise<void>>();
  private readonly owner = `${process.pid}:${randomUUID().slice(0, 8)}`;
  private timer: NodeJS.Timeout | null = null;
  private again = false;
  private stopping = false;
  /** Jobs this process could not take because of a mistake; they do not stand in the way of the others meanwhile */
  private readonly stuck = new Map<string, { fails: number; until: number; slowSince?: number; warned?: boolean }>();
  /** `<job>:<attempt>` this process is writing, whatever its lease says */
  private readonly writing = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly sources: ExportSources,
    private readonly access: ExportAccessService,
    private readonly files: FilesService,
    private readonly storage: FileStorageAdapter,
    private readonly entitlements: EntitlementService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!jobsEnabled(this.config) || !this.config.EXPORT_WORKERS) return;
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
    this.poll();
  }

  private poll(): void {
    void this.sweep().catch((e) => logger.warn({ err: e }, 'export spool sweep failed'));
    this.kick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await Promise.all(this.workers);
  }

  /** Starts the free workers of this process (EXPORT_WORKERS; 0 = this process answers requests only). */
  kick(): void {
    if (!jobsEnabled(this.config)) return;
    this.again = true;
    while (!this.stopping && this.workers.size < this.config.EXPORT_WORKERS) {
      const w: Promise<void> = this.work()
        .catch((e) => logger.error({ err: e }, 'export worker stopped'))
        .finally(() => this.workers.delete(w));
      this.workers.add(w);
    }
  }

  private async work(): Promise<void> {
    do {
      this.again = false;
      await this.drain();
    } while (this.again && !this.stopping);
  }

  /** Runs jobs one after the other until none can be taken. Never in the context of the request that woke it. */
  drain(): Promise<void> {
    return detached(async () => {
      while (!this.stopping) {
        const j = await this.claimNext();
        if (!j) return;
        await this.run(j);
      }
    });
  }

  // ───────────────────────────── taking a job ─────────────────────────────

  /**
   * Candidates of all organizations: waiting jobs and expired leases, whose person and organization have a free place.
   * The organization that had to wait longest since its last start comes first, so a large one cannot fill the queue.
   */
  private async candidates(): Promise<{ id: string; tenantId: string }[]> {
    const now = Date.now();
    for (const [id, s] of this.stuck) if (s.until < now - STUCK_FOREVER_MS) this.stuck.delete(id);
    const paused = [...this.stuck].filter(([, s]) => s.until > now).map(([id]) => id);
    return this.prisma.withPlatform(
      (tx) => tx.$queryRaw<{ id: string; tenantId: string }[]>`
        WITH live AS (
          SELECT id, tenant_id, created_by FROM export_jobs
           WHERE source IS NOT NULL AND status = 'RUNNING' AND lease_until > now())
        SELECT j.id::text AS id, j.tenant_id::text AS "tenantId"
          FROM export_jobs j
         WHERE j.source IS NOT NULL AND NOT j.id = ANY(${paused}::uuid[])
           AND (j.status = 'QUEUED' OR (j.status = 'RUNNING' AND (j.lease_until IS NULL OR j.lease_until <= now())))
           AND (j.not_before IS NULL OR j.not_before <= now())
           AND (SELECT count(*) FROM live l WHERE l.tenant_id = j.tenant_id) < ${RUNNING_PER_ORG}
           AND (SELECT count(*) FROM live l WHERE l.tenant_id = j.tenant_id AND l.created_by = j.created_by) < ${RUNNING_PER_PERSON}
         ORDER BY (SELECT max(r.started_at) FROM export_jobs r WHERE r.tenant_id = j.tenant_id) NULLS FIRST,
                  j.created_at, j.id
         LIMIT 20`,
    );
  }

  private async claimNext(): Promise<ExportJob | null> {
    try {
      for (const c of await this.candidates()) {
        try {
          const j = await this.claim(c.tenantId, c.id);
          this.stuck.delete(c.id);
          if (j) return j;
        } catch (e) {
          if (isBusy(e)) {
            await this.noteBusy(c.tenantId, c.id, POLL_MS);
            throw e;
          }
          await this.setAside(c.tenantId, c.id, e);
        }
      }
    } catch (e) {
      if (!isBusy(e)) throw e;
      logger.warn({ err: e }, 'database busy: exports are taken at the next look');
    }
    return null;
  }

  /**
   * One job that cannot be taken never stops the others: a pause, and after three mistakes it is ended. Taking it was
   * too slow: that is the database, not the job. The pause is the same, but it does not count; operations are warned
   * once when it goes on for long.
   */
  private async setAside(tenantId: string, jobId: string, error: unknown): Promise<void> {
    const known = this.stuck.get(jobId);
    const now = Date.now();
    if (isOverTime(error)) {
      const slowSince = known?.slowSince ?? now;
      const minutes = Math.round((now - slowSince) / 60_000);
      const warn = !known?.warned && now - slowSince >= exportTimes.slowWarnMs;
      if (warn)
        logger.warn({ alert: true, err: error, tenantId, jobId, minutes }, 'export waits: the database is slow');
      else logger.info({ tenantId, jobId, minutes }, 'export job not taken in time, it is tried again');
      const until = now + STUCK_PAUSE_MS[0]!;
      this.stuck.set(jobId, { fails: known?.fails ?? 0, until, slowSince, warned: known?.warned || warn });
      await this.noteBusy(tenantId, jobId, STUCK_PAUSE_MS[0]!);
      return;
    }
    const fails = (known?.fails ?? 0) + 1;
    const pause = STUCK_PAUSE_MS[fails - 1];
    logger.error({ err: error, tenantId, jobId, fails }, 'export job cannot be taken');
    this.stuck.set(jobId, { fails, until: now + (pause ?? STUCK_FOREVER_MS) });
    if (pause !== undefined) return;
    const failed = (what: string) => (e: unknown) => {
      logger.error({ err: e, tenantId, jobId }, what);
      return null;
    };
    // whatever fails for this job, its end must not depend on it: without the message, one statement and nothing else
    const end = (tell: boolean) =>
      this.prisma.withTenant(tenantId, async (tx) => {
        const n = await tx.$executeRaw`
          UPDATE export_jobs SET status = 'FAILED', reason = 'INTERNAL_ERROR', lease_until = NULL, finished_at = now()
           WHERE id = ${jobId}::uuid
             AND (status = 'QUEUED' OR (status = 'RUNNING' AND (lease_until IS NULL OR lease_until <= now())))`;
        if (n && tell) await this.sources.closed(tx, await tx.exportJob.findUniqueOrThrow({ where: { id: jobId } }));
        return n;
      });
    const ended =
      (await end(true).catch(failed('export ended without its notification'))) ??
      (await end(false).catch(failed('export job cannot be ended')));
    // 0: another process has it by now, so what was collected may be its own
    if (ended)
      await this.prisma
        .withTenant(tenantId, (tx) => this.dropCollected(tx, jobId))
        .catch(failed('leftovers of an ended export not deleted'));
  }

  /** Who the file is about, and the objects of attempts that did not finish. */
  private async dropCollected(tx: Tx, jobId: string): Promise<void> {
    await tx.exportJobSubject.deleteMany({ where: { jobId } });
    await dropObjects(tx, jobId);
  }

  /** Takes one job, or null when another process has it by now or no place is free. */
  async claim(tenantId: string, jobId: string): Promise<ExportJob | null> {
    const r = await this.prisma.withTenant(
      tenantId,
      async (tx): Promise<ExportJob | null | { lastAttempt: number }> => {
        await lockExports(tx, tenantId);
        const [free] = await tx.$queryRaw<{ org: number; person: number }[]>`
        SELECT count(*)::int AS org, (count(*) FILTER (WHERE r.created_by = j.created_by))::int AS person
          FROM export_jobs j JOIN export_jobs r ON r.source IS NOT NULL AND r.status = 'RUNNING' AND r.lease_until > now()
         WHERE j.id = ${jobId}::uuid`;
        if ((free?.org ?? 0) >= RUNNING_PER_ORG || (free?.person ?? 0) >= RUNNING_PER_PERSON) return null;
        // locked before it is read: a cancel at the same moment is either seen here or waits and finds a running job
        await tx.$queryRaw`SELECT id FROM export_jobs WHERE id = ${jobId}::uuid FOR UPDATE`;
        const j = await tx.exportJob.findUnique({ where: { id: jobId } });
        const now = new Date();
        if (!j || !(j.status === 'QUEUED' || (j.status === 'RUNNING' && (!j.leaseUntil || j.leaseUntil <= now))))
          return null;
        if (j.notBefore && j.notBefore > now) return null;
        if (j.status === 'RUNNING' && j.attempt - j.busyAttempts - j.buildingAttempts >= EXPORT_ATTEMPTS)
          return { lastAttempt: j.attempt };
        // what an earlier attempt collected or uploaded is not used by this one
        await this.dropCollected(tx, jobId);
        return tx.exportJob.update({
          where: { id: jobId },
          data: {
            status: 'RUNNING',
            attempt: j.attempt + 1,
            leaseOwner: this.owner,
            leaseUntil: new Date(now.getTime() + EXPORT_LEASE_MS),
            startedAt: now,
            progressRows: 0,
            busyUntil: null,
          },
        });
      },
    );
    if (!r || !('lastAttempt' in r)) return r;
    await this.end({ tenantId, jobId, attempt: r.lastAttempt }, 'FAILED', 'MAX_ATTEMPTS');
    return null;
  }

  // ───────────────────────────── running it ─────────────────────────────

  /** Changes the job only while it is ours: RUNNING with our attempt number. */
  private async own(tx: Tx, run: Run, data: Prisma.ExportJobUpdateManyMutationInput): Promise<void> {
    const n = await tx.exportJob.updateMany({
      where: { id: run.jobId, attempt: run.attempt, status: 'RUNNING' },
      data,
    });
    if (!n.count) throw new StopRun('GONE');
  }

  /** Progress and lease, in a transaction of one statement. */
  private save(run: Run, data: Prisma.ExportJobUpdateManyMutationInput): Promise<void> {
    return this.prisma.withTenant(run.tenantId, (tx) => this.own(tx, run, { ...this.lease(), ...data }));
  }

  /**
   * Tells the person that the job waits for the database (`waiting`). The database is slow at this moment, so this may
   * fail as well: then the answer only shows less.
   */
  private async noteBusy(tenantId: string, jobId: string, pauseMs: number, attempt?: number): Promise<void> {
    const busyUntil = new Date(Date.now() + pauseMs + BUSY_NOTE_MS);
    const where: Prisma.ExportJobWhereInput =
      attempt === undefined
        ? { id: jobId, status: { in: ['QUEUED', 'RUNNING'] } }
        : { id: jobId, status: 'RUNNING', attempt };
    await this.prisma
      .withTenant(tenantId, (tx) => tx.exportJob.updateMany({ where, data: { busyUntil } }))
      .catch((e: unknown) => logger.info({ err: e, jobId }, 'export not marked as waiting for the database'));
  }

  /** Repeats a transaction while the database is busy. For steps that may run twice only. */
  /** `overTime`: a step that ran out of time is repeated as well (sources with `repeatsOverTime`) */
  private async patient<T>(run: Run, fn: () => Promise<T>, overTime = false): Promise<T> {
    const until = Date.now() + exportTimes.patienceMs;
    for (let wait = exportTimes.busyWaitMs; ; wait = Math.min(wait * 2, exportTimes.busyMaxWaitMs)) {
      try {
        return await fn();
      } catch (e) {
        const late =
          isOverTime(e instanceof CommitOutcomeUnknownError ? e.cause : e) ||
          (e instanceof AppError && e.code === 'REPORT_TIMEOUT');
        const repeat = isBusy(e) || (overTime && late);
        if (!repeat || this.stopping || Date.now() + wait > until) throw e;
        logger.warn({ err: e, jobId: run.jobId, wait }, 'database busy: the step of the export is repeated');
      }
      await Promise.all([
        new Promise((r) => setTimeout(r, wait)),
        this.noteBusy(run.tenantId, run.jobId, wait, run.attempt),
      ]);
    }
  }

  private lease = () => ({ leaseUntil: new Date(Date.now() + EXPORT_LEASE_MS) });

  /** A context of its own per job; `changes`: a COMMIT without an answer is told apart from one that saved nothing. */
  run(j: ExportJob): Promise<void> {
    return detached(() =>
      RequestContext.run({ requestId: `export:${j.id}`, tenantId: j.tenantId, changes: true }, () => this.attempt(j)),
    );
  }

  private async attempt(j: ExportJob): Promise<void> {
    const run: Run = {
      tenantId: j.tenantId,
      jobId: j.id,
      attempt: j.attempt,
      busyAttempts: j.busyAttempts,
      buildingAttempts: j.buildingAttempts,
      buildingSince: j.buildingSince,
      userId: j.createdBy,
      startedAt: j.startedAt ?? new Date(),
    };
    // packing and uploading a large file may take longer than one batch
    const beat = setInterval(() => {
      this.save(run, {}).catch((e) => logger.warn({ err: e, jobId: run.jobId }, 'export lease not renewed'));
    }, HEARTBEAT_MS);
    beat.unref();
    let spool: SpoolFile | null = null;
    const file = `${run.jobId}:${run.attempt}`;
    this.writing.add(file);
    try {
      spool = await SpoolFile.create(this.dir, run.jobId, run.attempt, this.config.EXPORT_JOB_MAX_BYTES);
      await this.write(j, run, spool);
    } catch (e) {
      await this.patient(run, () => this.ended(run, e)).catch((err) =>
        logger.error({ err, jobId: run.jobId }, 'export job not closed'),
      );
    } finally {
      clearInterval(beat);
      this.sources.get(j.kind)?.ended?.({ id: run.jobId, attempt: run.attempt });
      await spool?.remove().catch((e) => logger.warn({ err: e }, 'export spool file not deleted'));
      this.writing.delete(file);
    }
  }

  /** The person's scope changed under the file: made again once, then ended. */
  private changed(j: ExportJob): StopRun {
    return j.reason === 'SCOPE_CHANGED' ? new StopRun('FAILED', 'SCOPE_CHANGED') : new StopRun('AGAIN');
  }

  private async write(j: ExportJob, run: Run, spool: SpoolFile): Promise<void> {
    const source = this.sources.get(j.kind);
    if (!source) throw new StopRun('FAILED', 'NOT_AVAILABLE');
    const stored = storedOf(j);
    const job = refOf(j);
    const format = writerOf(j.format as ExportFormat);
    const maxRows = maxRowsOf(format, this.config);
    const deadline = run.startedAt.getTime() + this.config.EXPORT_JOB_MAX_MINUTES * 60_000;
    /**
     * One step for the person as they are now: a lost key, module or account ends the job before anything is read. Steps
     * that read the rows are read-only transactions: they get no transaction id, so however long they take, they do not
     * hold back what the phones pull (rows older than the oldest open write transaction).
     */
    const step = <T>(
      how: 'READ' | 'WRITE',
      fn: (tx: Tx, grant: unknown, read: <R>(f: () => Promise<R>) => Promise<R>, viewer: Viewer) => Promise<T>,
    ) =>
      this.patient(
        run,
        () =>
          this.prisma.withTenant(
            run.tenantId,
            async (tx) => {
              if (how === 'READ') await tx.$executeRaw`SELECT set_config('transaction_read_only', 'on', true)`;
              // before the person and the organization are read: whoever changes them drops the files under this lock
              else await lockExports(tx, run.tenantId);
              const c = await this.access.check(tx, run.userId, run.tenantId, source, job.definition);
              if (!c.allowed) throw new StopRun('CANCELLED', 'ACCESS_LOST');
              return fn(tx, c.grant, (f) => this.access.as(c.viewer, f), c.viewer);
            },
            { timeoutMs: BATCH_TIMEOUT_MS },
          ),
        how === 'READ' && source.repeatsOverTime === true,
      );

    // P11-C84: whether the file can hold fewer records than the screen is said as it is when the file is made, not as it
    // was when it was asked for (the scopes may have changed in between)
    const narrow = await step('READ', (tx, _grant, read, viewer) =>
      read(async () => source.narrower(tx, viewer, job.definition)),
    );
    const line = narrowerLine(job.locale);
    const said = (x: { label: string; value: string }) => x.label === line.label && x.value === line.value;
    const info = [...stored.info.filter((x) => !said(x)), ...(narrow ? [line] : [])];
    const writer = format.create(spool, {
      title: stored.title,
      columns: stored.columns,
      timeZone: stored.timeZone,
      dateFormat: stored.dateFormat,
      timeFormat: stored.timeFormat ?? ORG_SETTINGS_DEFAULTS.timeFormat,
      organization: stored.organization ?? '',
      person: stored.person ?? '',
      locale: job.locale,
      info,
      startedAt: run.startedAt,
    });
    await writer.begin();
    // the scope the file begins with: a file about too many people for a list is held against its hash
    const scopeOf = async (tx: Tx, viewer: Viewer, grant: unknown) => ({
      type: source.access.scopeType(grant),
      hash: await source.access.scopeHash(tx, viewer, job.definition, grant),
    });
    const scope = await step('READ', (tx, grant, read, viewer) => read(() => scopeOf(tx, viewer, grant)));
    /*
     * Rows read while the scope was a different one for a moment (a role changed and changed back) belong to nobody's
     * list any more. A file that names its customers is checked customer by customer; one that has only the hash is made
     * again.
     */
    let drifted = false;
    const subjects = new SubjectSet(this.config.EXPORT_JOB_MAX_SUBJECTS);
    let hashed = false;
    let rows = 0;
    for (let after: Prisma.JsonValue | null = null, more = true; more;) {
      if (this.stopping) throw new StopRun('SHUTDOWN');
      if (Date.now() > deadline) throw new StopRun('FAILED', 'TIME_LIMIT');
      const from: Prisma.JsonValue | null = after;
      const { b, viewer } = await step('READ', (tx, grant, read, viewer) =>
        read(async () => {
          const now = await scopeOf(tx, viewer, grant);
          drifted ||= now.type !== scope.type || now.hash !== scope.hash;
          const order = stored.orderApplied;
          const b: ExportBatch<Prisma.JsonValue> = await source.batch(tx, {
            grant,
            job,
            after: from,
            limit: EXPORT_BATCH,
            order,
          });
          return { b, viewer };
        }),
      );
      rows += b.rows.length;
      if (rows > maxRows) throw new StopRun('FAILED', 'TOO_MANY_ROWS');
      hashed = !subjects.add(b.subjects);
      if (hashed && drifted) throw this.changed(j);
      // nobody's location data goes into the file before its reading is logged
      if (b.located?.length) await this.locate(run, source, viewer, job, b.located);
      if (b.rows.length) await writer.rows(b.rows);
      await this.patient(run, () => this.save(run, { progressRows: rows, busyUntil: null }));
      after = b.next;
      more = after !== null;
    }
    // totals and what only the whole file can say: once, with the person's rights of this moment
    const done = source.finish
      ? await step('READ', (tx, grant, read, viewer) =>
          read(async () => ({ f: await source.finish!(tx, { grant, job }), viewer })),
        )
      : null;
    if (done?.f.subjects) {
      hashed = !subjects.add(done.f.subjects);
      if (hashed && drifted) throw this.changed(j);
    }
    if (done?.f.located?.length) await this.locate(run, source, done.viewer, job, done.f.located);
    const closing = done?.f.info ?? [];
    const finishedAt = new Date();
    await writer.end({ finishedAt, rows, lines: [...closing, ...(done?.f.totals ?? [])] });
    const sha256 = await spool.finish();

    const collected = subjects.view();
    const valid = await step('READ', (tx, grant, read, viewer) =>
      read(async () => {
        if (hashed && (await source.access.scopeHash(tx, viewer, job.definition, grant)) !== scope.hash) return false;
        const made = { subjects: collected, hashed, scopeType: scope.type, startedAt: run.startedAt };
        return source.access.stillValid(tx, viewer, { ...job, ...made }, grant);
      }),
    );
    if (!valid) throw this.changed(j);

    // the row of the file exists before its object does: an upload that is cut off is found and deleted
    const purpose = (await this.files.purpose(EXPORT_PURPOSE))!;
    const fileId = randomUUID();
    const key = FilesService.storageKey(run.tenantId, fileId);
    const retainUntil = new Date(finishedAt.getTime() + (purpose.retentionDays ?? 7) * 86_400_000);
    const file = async (tx: Tx) => {
      await this.own(tx, run, this.lease());
      await tx.fileMetadata.createMany({
        // the step may run twice, when the answer to its first COMMIT was lost
        skipDuplicates: true,
        data: {
          id: fileId,
          tenantId: run.tenantId,
          purpose: EXPORT_PURPOSE,
          // no owner: the only way to the file is the download of the job, which asks the access rule again
          ownerUserId: null,
          parentType: EXPORT_PARENT,
          parentId: run.jobId,
          storageKey: key,
          mime: format.mime,
          sizeBytes: BigInt(spool.bytes),
          sha256,
          fileName: j.fileName,
          status: 'PENDING_UPLOAD',
          retainUntil,
        },
      });
    };
    await this.patient(run, () => this.prisma.withTenant(run.tenantId, file));

    const ready = async (tx: Tx) => {
      const quota = await exportQuota(tx, this.entitlements, run.tenantId, run.jobId);
      if (quota.limit !== null && quota.used + rows > quota.limit) throw new StopRun('FAILED', 'QUOTA_EXCEEDED');
      await this.own(tx, run, {
        status: 'READY',
        reason: null,
        leaseUntil: null,
        rowCount: rows,
        progressRows: rows,
        sizeBytes: BigInt(spool.bytes),
        fileId,
        scopeType: scope.type,
        busyUntil: null,
        finishedAt: new Date(),
        expiresAt: retainUntil,
        notBefore: null,
        // the job's list says what the file says: the narrower sentence as it is now, and the lines of its end
        ...(closing.length || info.some(said) !== stored.info.some(said)
          ? { definition: { ...stored, info: [...info, ...closing] } as unknown as Prisma.InputJsonObject }
          : {}),
      });
      const scopeHash = hashed ? scope.hash : null;
      // one entry per subject with the openings it was open to (§6.6); nothing of it in the job's definition
      const { userIds, customerIds, nodeIds } = collected;
      await tx.exportJobSubject.create({
        data: {
          jobId: run.jobId,
          tenantId: run.tenantId,
          userIds,
          customerIds,
          nodeIds,
          openBits: hashed ? [] : storedBits(collected),
          scopeHash,
        },
      });
      await tx.fileMetadata.update({
        where: { id: fileId },
        data: { status: 'READY', scanStatus: 'CLEAN', completedAt: new Date() },
      });
      await this.sources.closed(tx, await tx.exportJob.findUniqueOrThrow({ where: { id: run.jobId } }));
    };
    try {
      await this.storage.putFile(key, spool.path, format.mime);
      await step('WRITE', ready);
    } catch (e) {
      await this.dropUpload(run, fileId, key).catch((err: unknown) =>
        logger.warn({ err, jobId: run.jobId }, 'object of an unfinished export not deleted'),
      );
      throw e;
    }
  }

  /** The location log of people whose data is about to go into the file: a short write of its own. */
  private async locate(
    run: Run,
    source: ExportSource,
    viewer: Viewer,
    job: ExportJobRef<unknown>,
    people: readonly string[],
  ): Promise<void> {
    if (!source.logLocation)
      throw new Error(`Export source ${source.key} shows location data but logs no reading of it`);
    await this.patient(run, () =>
      this.prisma.withTenant(run.tenantId, (tx) =>
        this.access.as(viewer, () => source.logLocation!(tx, viewer, job, people)),
      ),
    );
  }

  /**
   * The attempt uploaded a file and did not finish. files.maintenance may have been here before the upload ended (the
   * job was cancelled meanwhile) and does not come back, so the attempt deletes its object itself. Not when the job
   * was saved after all and only the answer was lost: the row is locked, so a commit still under way is waited for.
   */
  private async dropUpload(run: Run, fileId: string, key: string): Promise<void> {
    const used = await this.patient(run, () =>
      this.prisma.withTenant(run.tenantId, async (tx) => {
        const [j] = await tx.$queryRaw<{ used: boolean }[]>`
          SELECT coalesce(file_id = ${fileId}::uuid, false) AS used FROM export_jobs WHERE id = ${run.jobId}::uuid FOR UPDATE`;
        if (j?.used) return true;
        await tx.fileMetadata.updateMany({
          where: { id: fileId, status: 'PENDING_UPLOAD' },
          data: { status: 'DELETED', deletedAt: new Date() },
        });
        return false;
      }),
    );
    if (!used) await this.storage.delete(key);
  }

  // ───────────────────────────── ends other than READY ─────────────────────────────

  /** Ends a job. Notification and audit belong to it, but a mistake in them must not keep the job alive for ever. */
  private async end(a: Attempt, status: 'FAILED' | 'CANCELLED', reason: string): Promise<void> {
    const close = (tell: boolean) =>
      this.prisma.withTenant(a.tenantId, (tx) => this.close(tx, a, status, reason, tell));
    try {
      await close(true);
    } catch (e) {
      if (isBusy(e)) throw e;
      logger.error({ err: e, tenantId: a.tenantId, jobId: a.jobId, reason }, 'export ended without its notification');
      await close(false);
    }
  }

  private async close(tx: Tx, a: Attempt, status: 'FAILED' | 'CANCELLED', reason: string, tell: boolean) {
    const { jobId, attempt } = a;
    const now = new Date();
    const n = await tx.exportJob.updateMany({
      where: { id: jobId, attempt, status: 'RUNNING' },
      data: {
        status,
        reason,
        leaseUntil: null,
        finishedAt: now,
        ...(status === 'CANCELLED' ? { cancelledAt: now } : {}),
      },
    });
    if (!n.count) return;
    await this.dropCollected(tx, jobId);
    if (tell) await this.sources.closed(tx, await tx.exportJob.findUniqueOrThrow({ where: { id: jobId } }));
  }

  private async ended(run: Run, error: unknown): Promise<void> {
    const e = error instanceof SinkFull ? new StopRun('FAILED', 'FILE_TOO_LARGE') : error;
    if (e instanceof StopRun && e.how === 'GONE') return; // cancelled, or another attempt has the job
    /** Changes the job while it is still ours. */
    const keep = (data: Prisma.ExportJobUpdateManyMutationInput) =>
      this.prisma.withTenant(run.tenantId, (tx) =>
        tx.exportJob.updateMany({ where: { id: run.jobId, attempt: run.attempt, status: 'RUNNING' }, data }),
      );
    const again = { status: 'QUEUED', leaseUntil: null, progressRows: 0 };
    if (e instanceof StopRun) {
      if (e.how === 'SHUTDOWN') await keep(again);
      else if (e.how === 'AGAIN') await keep({ ...again, reason: 'SCOPE_CHANGED' });
      else await this.end(run, e.how as 'FAILED' | 'CANCELLED', e.reason!);
      return;
    }
    // the data of a report is still being prepared: the job waits in the queue, without a place of the organization, and
    // the whole file is made again later (a file never has holes); after a few hours it ends
    if (isBuilding(e)) {
      const since = run.buildingSince ?? new Date();
      if (Date.now() - since.getTime() >= this.config.EXPORT_REPORT_WAIT_HOURS * 3_600_000)
        await this.end(run, 'FAILED', 'REPORT_BUILDING');
      else
        await keep({
          ...again,
          notBefore: new Date(Date.now() + exportTimes.buildingWaitMs),
          buildingSince: since,
          buildingAttempts: run.buildingAttempts + 1,
        });
      if (!this.stopping) setTimeout(() => this.kick(), exportTimes.buildingWaitMs + 50).unref();
      return;
    }
    logger.error({ err: e, jobId: run.jobId, attempt: run.attempt }, 'export attempt failed');
    const busy = isBusy(e) ? run.busyAttempts + 1 : 0;
    // the database was away for longer than the patience: no mistake of this job, it waits again
    if (busy && busy < BUSY_ATTEMPTS)
      await keep({ ...again, busyAttempts: busy, busyUntil: new Date(Date.now() + POLL_MS + BUSY_NOTE_MS) });
    else if (busy || run.attempt - run.busyAttempts - run.buildingAttempts >= EXPORT_ATTEMPTS)
      await this.end(run, 'FAILED', 'INTERNAL_ERROR');
    // the lease ends after the pause: this process or any other one takes the job then
    else await keep({ leaseUntil: new Date(Date.now() + retryDelayMs(run.attempt)) });
    if (!this.stopping) setTimeout(() => this.kick(), retryDelayMs(run.attempt) + 50).unref();
  }

  // ───────────────────────────── temporary files ─────────────────────────────

  private get dir(): string {
    return path.resolve(this.config.EXPORT_SPOOL_DIR);
  }

  /**
   * Deletes temporary files whose attempt no longer runs (the process was killed). Other processes' files stay, and so
   * does what this process is writing: its lease may have run out while the database was away, and is renewed after it.
   */
  async sweep(): Promise<number> {
    const files = (await SpoolFile.leftovers(this.dir)).filter((f) => !this.writing.has(`${f.jobId}:${f.attempt}`));
    if (!files.length) return 0;
    const live = await this.prisma.withPlatform((tx) =>
      tx.exportJob.findMany({
        where: { id: { in: files.map((f) => f.jobId) }, status: 'RUNNING', leaseUntil: { gt: new Date() } },
        select: { id: true, attempt: true },
      }),
    );
    const keep = new Set(live.map((j) => `${j.id}:${j.attempt}`));
    const gone = files.filter((f) => !keep.has(`${f.jobId}:${f.attempt}`));
    for (const f of gone) await rm(f.file, { force: true });
    return gone.length;
  }
}
