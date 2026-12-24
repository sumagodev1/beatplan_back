import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { logger } from '../../common/logging/logger.js';
import { APP_CONFIG } from '../../config/config.module.js';
import { type AppConfig, jobsEnabled } from '../../config/config.schema.js';
import { FilesService } from '../../files/files.service.js';
import { FileStorageAdapter } from '../../files/storage.adapter.js';
import type { ExportJob, Prisma } from '../../generated/prisma/client.js';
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
import { type ExportBatch, ExportSources, type ExportViewer, SubjectSet } from './source.js';
import { SinkFull, SpoolFile } from './spool.js';
import { type ExportFormat, writerOf } from './writers.js';

/** Rows per batch; each batch is one short transaction. */
export const EXPORT_BATCH = 2_000;
/** A RUNNING job whose lease was not renewed for this long belongs to a process that is gone. */
export const EXPORT_LEASE_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;
/** Jobs of other processes, expired leases and temporary files nobody needs any more. */
const POLL_MS = 15_000;
export const EXPORT_ATTEMPTS = 3;
const BATCH_TIMEOUT_MS = 120_000;
const retryDelayMs = (attempt: number) => Math.min(60_000, 2_000 * 2 ** Math.max(0, attempt - 1));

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
type Run = { tenantId: string; jobId: string; attempt: number; userId: string; startedAt: Date };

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

  /** Runs jobs one after the other until none can be taken. */
  async drain(): Promise<void> {
    while (!this.stopping) {
      const j = await this.claimNext();
      if (!j) return;
      await this.run(j);
    }
  }

  // ───────────────────────────── taking a job ─────────────────────────────

  /**
   * Candidates of all organizations: waiting jobs and expired leases, whose person and organization have a free place.
   * The organization that had to wait longest since its last start comes first, so a large one cannot fill the queue.
   */
  private async candidates(): Promise<{ id: string; tenantId: string }[]> {
    return this.prisma.withPlatform(
      (tx) => tx.$queryRaw<{ id: string; tenantId: string }[]>`
        WITH live AS (
          SELECT id, tenant_id, created_by FROM export_jobs
           WHERE source IS NOT NULL AND status = 'RUNNING' AND lease_until > now())
        SELECT j.id::text AS id, j.tenant_id::text AS "tenantId"
          FROM export_jobs j
         WHERE j.source IS NOT NULL
           AND (j.status = 'QUEUED' OR (j.status = 'RUNNING' AND (j.lease_until IS NULL OR j.lease_until <= now())))
           AND (SELECT count(*) FROM live l WHERE l.tenant_id = j.tenant_id) < ${RUNNING_PER_ORG}
           AND (SELECT count(*) FROM live l WHERE l.tenant_id = j.tenant_id AND l.created_by = j.created_by) < ${RUNNING_PER_PERSON}
         ORDER BY (SELECT max(r.started_at) FROM export_jobs r WHERE r.tenant_id = j.tenant_id) NULLS FIRST,
                  j.created_at, j.id
         LIMIT 20`,
    );
  }

  private async claimNext(): Promise<ExportJob | null> {
    for (const c of await this.candidates()) {
      const j = await this.claim(c.tenantId, c.id);
      if (j) return j;
    }
    return null;
  }

  /** Takes one job, or null when another process has it by now or no place is free. */
  async claim(tenantId: string, jobId: string): Promise<ExportJob | null> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      await lockExports(tx, tenantId);
      const [free] = await tx.$queryRaw<{ org: number; person: number }[]>`
        SELECT count(*)::int AS org, (count(*) FILTER (WHERE r.created_by = j.created_by))::int AS person
          FROM export_jobs j JOIN export_jobs r ON r.source IS NOT NULL AND r.status = 'RUNNING' AND r.lease_until > now()
         WHERE j.id = ${jobId}::uuid`;
      if ((free?.org ?? 0) >= RUNNING_PER_ORG || (free?.person ?? 0) >= RUNNING_PER_PERSON) return null;
      const j = await tx.exportJob.findUnique({ where: { id: jobId } });
      const now = new Date();
      if (!j || !(j.status === 'QUEUED' || (j.status === 'RUNNING' && (!j.leaseUntil || j.leaseUntil <= now))))
        return null;
      if (j.status === 'RUNNING' && j.attempt >= EXPORT_ATTEMPTS) {
        await this.close(tx, jobId, j.attempt, 'FAILED', 'MAX_ATTEMPTS');
        return null;
      }
      // what an earlier attempt collected or uploaded is not used by this one
      await tx.exportJobSubject.deleteMany({ where: { jobId } });
      await dropObjects(tx, jobId);
      return tx.exportJob.update({
        where: { id: jobId },
        data: {
          status: 'RUNNING',
          attempt: j.attempt + 1,
          leaseOwner: this.owner,
          leaseUntil: new Date(now.getTime() + EXPORT_LEASE_MS),
          startedAt: now,
          progressRows: 0,
        },
      });
    });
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

  private lease = () => ({ leaseUntil: new Date(Date.now() + EXPORT_LEASE_MS) });

  async run(j: ExportJob): Promise<void> {
    const run: Run = {
      tenantId: j.tenantId,
      jobId: j.id,
      attempt: j.attempt,
      userId: j.createdBy,
      startedAt: j.startedAt ?? new Date(),
    };
    // packing and uploading a large file may take longer than one batch
    const beat = setInterval(() => {
      this.save(run, {}).catch((e) => logger.warn({ err: e, jobId: run.jobId }, 'export lease not renewed'));
    }, HEARTBEAT_MS);
    beat.unref();
    let spool: SpoolFile | null = null;
    try {
      spool = await SpoolFile.create(this.dir, run.jobId, run.attempt, this.config.EXPORT_JOB_MAX_BYTES);
      await this.write(j, run, spool);
    } catch (e) {
      await this.ended(run, e).catch((err) => logger.error({ err, jobId: run.jobId }, 'export job not closed'));
    } finally {
      clearInterval(beat);
      await spool?.remove().catch((e) => logger.warn({ err: e }, 'export spool file not deleted'));
    }
  }

  private async write(j: ExportJob, run: Run, spool: SpoolFile): Promise<void> {
    const source = this.sources.get(j.kind);
    if (!source) throw new StopRun('FAILED', 'NOT_AVAILABLE');
    const stored = storedOf(j);
    const job = refOf(j);
    const format = writerOf(j.format as ExportFormat);
    const maxRows = Math.min(this.config.EXPORT_JOB_MAX_ROWS, format.maxRows ?? Infinity);
    const deadline = run.startedAt.getTime() + this.config.EXPORT_JOB_MAX_MINUTES * 60_000;
    const writer = format.create(spool, {
      title: stored.title,
      columns: stored.columns,
      timeZone: stored.timeZone,
      dateFormat: stored.dateFormat,
      locale: job.locale,
      info: stored.info,
      startedAt: run.startedAt,
    });
    /**
     * One step for the person as they are now: a lost key, module or account ends the job before anything is read. Steps
     * that read the rows are read-only transactions: they get no transaction id, so however long they take, they do not
     * hold back what the phones pull (rows older than the oldest open write transaction).
     */
    const step = <T>(
      how: 'READ' | 'WRITE',
      fn: (tx: Tx, grant: unknown, read: <R>(f: () => Promise<R>) => Promise<R>, viewer: Viewer) => Promise<T>,
    ) =>
      this.prisma.withTenant(
        run.tenantId,
        async (tx) => {
          if (how === 'READ') await tx.$executeRaw`SELECT set_config('transaction_read_only', 'on', true)`;
          const c = await this.access.check(tx, run.userId, run.tenantId, source, job.definition);
          if (!c.allowed) throw new StopRun('CANCELLED', 'ACCESS_LOST');
          return fn(tx, c.grant, (f) => this.access.as(c.viewer, f), c.viewer);
        },
        { timeoutMs: BATCH_TIMEOUT_MS },
      );

    await writer.begin();
    const subjects = new SubjectSet();
    let rows = 0;
    for (let after: Prisma.JsonValue | null = null, more = true; more;) {
      if (this.stopping) throw new StopRun('SHUTDOWN');
      if (Date.now() > deadline) throw new StopRun('FAILED', 'TIME_LIMIT');
      const from: Prisma.JsonValue | null = after;
      const b: ExportBatch<Prisma.JsonValue> = await step('READ', (tx, grant, read) =>
        read(() => source.batch(tx, { grant, job, after: from, limit: EXPORT_BATCH, order: stored.orderApplied })),
      );
      rows += b.rows.length;
      if (rows > maxRows) throw new StopRun('FAILED', 'TOO_MANY_ROWS');
      if (b.rows.length) await writer.rows(b.rows);
      subjects.add(b.subjects);
      await this.save(run, { progressRows: rows });
      after = b.next;
      more = after !== null;
    }
    const finishedAt = new Date();
    await writer.end({ finishedAt, rows });
    const sha256 = await spool.finish();

    const valid = await step('READ', (tx, grant, read, viewer) =>
      read(() => source.access.stillValid(tx, viewer, { ...job, subjects: subjects.view() }, grant)),
    );
    if (!valid) throw j.reason === 'SCOPE_CHANGED' ? new StopRun('FAILED', 'SCOPE_CHANGED') : new StopRun('AGAIN');

    // the row of the file exists before its object does: an upload that is cut off is found and deleted
    const purpose = (await this.files.purpose(EXPORT_PURPOSE))!;
    const fileId = randomUUID();
    const key = FilesService.storageKey(run.tenantId, fileId);
    const retainUntil = new Date(finishedAt.getTime() + (purpose.retentionDays ?? 7) * 86_400_000);
    await this.prisma.withTenant(run.tenantId, async (tx) => {
      await this.own(tx, run, this.lease());
      await tx.fileMetadata.create({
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
    });
    await this.storage.putFile(key, spool.path, format.mime);

    await step('WRITE', async (tx) => {
      await lockExports(tx, run.tenantId);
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
        finishedAt: new Date(),
        expiresAt: retainUntil,
      });
      const s = subjects.view();
      await tx.exportJobSubject.create({ data: { jobId: run.jobId, tenantId: run.tenantId, ...s } });
      await tx.fileMetadata.update({
        where: { id: fileId },
        data: { status: 'READY', scanStatus: 'CLEAN', completedAt: new Date() },
      });
      await this.sources.closed(tx, await tx.exportJob.findUniqueOrThrow({ where: { id: run.jobId } }));
    });
  }

  // ───────────────────────────── ends other than READY ─────────────────────────────

  private async close(tx: Tx, jobId: string, attempt: number, status: 'FAILED' | 'CANCELLED', reason: string) {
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
    await tx.exportJobSubject.deleteMany({ where: { jobId } });
    await dropObjects(tx, jobId);
    await this.sources.closed(tx, await tx.exportJob.findUniqueOrThrow({ where: { id: jobId } }));
  }

  private async ended(run: Run, error: unknown): Promise<void> {
    const e = error instanceof SinkFull ? new StopRun('FAILED', 'FILE_TOO_LARGE') : error;
    if (e instanceof StopRun && e.how === 'GONE') return; // cancelled, or another attempt has the job
    await this.prisma.withTenant(run.tenantId, async (tx) => {
      const waitAgain = (reason: string | null) =>
        tx.exportJob.updateMany({
          where: { id: run.jobId, attempt: run.attempt, status: 'RUNNING' },
          data: { status: 'QUEUED', leaseUntil: null, progressRows: 0, ...(reason ? { reason } : {}) },
        });
      if (e instanceof StopRun) {
        if (e.how === 'SHUTDOWN') await waitAgain(null);
        else if (e.how === 'AGAIN') await waitAgain('SCOPE_CHANGED');
        else await this.close(tx, run.jobId, run.attempt, e.how as 'FAILED' | 'CANCELLED', e.reason!);
        return;
      }
      logger.error({ err: e, jobId: run.jobId, attempt: run.attempt }, 'export attempt failed');
      if (run.attempt >= EXPORT_ATTEMPTS) await this.close(tx, run.jobId, run.attempt, 'FAILED', 'INTERNAL_ERROR');
      // the lease ends after the pause: this process or any other one takes the job then
      else
        await tx.exportJob.updateMany({
          where: { id: run.jobId, attempt: run.attempt, status: 'RUNNING' },
          data: { leaseUntil: new Date(Date.now() + retryDelayMs(run.attempt)) },
        });
    });
    if (!(e instanceof StopRun) && !this.stopping)
      setTimeout(() => this.kick(), retryDelayMs(run.attempt) + 50).unref();
  }

  // ───────────────────────────── temporary files ─────────────────────────────

  private get dir(): string {
    return path.resolve(this.config.EXPORT_SPOOL_DIR);
  }

  /** Deletes temporary files whose attempt no longer runs (the process was killed). Other processes' files stay. */
  async sweep(): Promise<number> {
    const files = await SpoolFile.leftovers(this.dir);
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
