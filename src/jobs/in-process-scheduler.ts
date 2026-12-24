import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { detached } from '../common/context/detached.js';
import { dateToDay, dayToDate, todayIn } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { APP_CONFIG } from '../config/config.module.js';
import { type AppConfig, jobsEnabled } from '../config/config.schema.js';
import type { PlatformJobRun, Prisma } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  JobScheduler,
  SCHEDULED_JOBS,
  type JobContext,
  type JobRunView,
  type RunOptions,
  type ScheduledJob,
} from './scheduled-job.js';

/** A RUNNING row whose lease is not renewed for this long is a crashed run (its instance died). */
export const LEASE_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;
/** Scheduled runs that FAILED are retried (attempt 2, 3) with exponential backoff from RETRY_BASE_MS. */
export const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 5 * 60_000;

function localTime(tz: string, at = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

/** 64-bit advisory lock key of a job (stable across instances). One run of a job at a time, whatever its date. */
function lockKey(jobKey: string): bigint {
  let h = 1469598103934665603n;
  for (const ch of `job:${jobKey}`) h = BigInt.asIntN(64, (h ^ BigInt(ch.charCodeAt(0))) * 1099511628211n);
  return h;
}

export function jobRunView(r: PlatformJobRun): JobRunView {
  return {
    id: r.id,
    jobKey: r.jobKey,
    runFor: dateToDay(r.runFor),
    trigger: r.trigger as JobRunView['trigger'],
    status: r.status as JobRunView['status'],
    summary: r.summary ?? null,
    error: r.error,
    attempt: r.attempt,
    tenantId: r.scopeTenantId,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    heartbeatAt: r.heartbeatAt?.toISOString() ?? null,
    nextRetryAt: r.nextRetryAt?.toISOString() ?? null,
  };
}

/** Every attempted organization failed → the run is FAILED (S-L2 / C-M6). */
function allFailed(summary: Record<string, unknown>): boolean {
  const failed = summary.failed;
  const attempted = summary.attempted;
  return typeof failed === 'number' && typeof attempted === 'number' && failed > 0 && failed >= attempted;
}

/**
 * In-process scheduler (until BullMQ, GAPS). Ledger = platform_job_runs. Claiming a run takes a transaction advisory
 * lock PER JOB KEY, closes crashed runs whose lease expired, refuses while another run of the job is RUNNING with a
 * live lease (→ 409 JOB_RUNNING) and inserts the RUNNING row with a lease that a heartbeat extends — so a crashed run
 * never blocks the day and a run longer than an hour can never be started twice. Scheduled runs that fail (or where
 * every organization failed) are retried with exponential backoff up to MAX_ATTEMPTS. Manual runs are audited in the
 * claim transaction and executed asynchronously (D4).
 */
@Injectable()
export class InProcessJobScheduler extends JobScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(
    @Inject(SCHEDULED_JOBS) private readonly registered: ScheduledJob[],
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
  ) {
    super();
  }

  jobs(): ScheduledJob[] {
    return this.registered;
  }

  private get enabled(): boolean {
    return jobsEnabled(this.config);
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    // a tick that cannot read the ledger (database away) is tried again at the next one; unhandled it ends the process
    this.timer = setInterval(
      () => void this.tick().catch((err: unknown) => logger.error({ err }, 'job scheduler tick failed')),
      this.config.JOBS_TICK_SECONDS * 1000,
    );
    this.timer.unref();
    logger.info({ jobs: this.registered.map((j) => j.key) }, 'in-process job scheduler started');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Let asynchronous manual runs finish their ledger update before the database connection closes.
    await Promise.allSettled([...this.inflight]);
  }

  /**
   * Runs every job whose daily time has passed and whose scheduled run for today has not succeeded: no run yet, a
   * crashed run (lease expired) or a FAILED run with attempts left whose retry time has come.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const tz = this.config.JOBS_TIMEZONE;
      const today = todayIn(tz);
      const now = new Date();
      const hhmm = localTime(tz, now);
      for (const job of this.registered) {
        if (hhmm < job.runAt) continue;
        const last = await this.prisma.client.platformJobRun.findFirst({
          where: { jobKey: job.key, runFor: dayToDate(today), trigger: 'SCHEDULE' },
          orderBy: { startedAt: 'desc' },
        });
        if (last?.status === 'SUCCEEDED') {
          const every = job.repeatEveryMinutes;
          if (!every || last.startedAt.getTime() > now.getTime() - every * 60_000) continue;
          await this.runNow(job.key, { trigger: 'SCHEDULE' }, 1).catch((err: unknown) =>
            logger.error({ err, job: job.key }, 'scheduled job failed'),
          );
          continue;
        }
        if (last?.status === 'RUNNING' && last.leaseUntil && last.leaseUntil > now) continue;
        if (last?.status === 'FAILED' && (last.attempt >= MAX_ATTEMPTS || !last.nextRetryAt || last.nextRetryAt > now))
          continue;
        await this.runNow(job.key, { trigger: 'SCHEDULE' }, last ? last.attempt + 1 : 1).catch((err: unknown) =>
          logger.error({ err, job: job.key }, 'scheduled job failed'),
        );
      }
    } finally {
      this.ticking = false;
    }
  }

  async getRun(id: string): Promise<JobRunView | null> {
    const r = await this.prisma.client.platformJobRun.findUnique({ where: { id } });
    return r ? jobRunView(r) : null;
  }

  async runNow(key: string, opts: RunOptions, attempt = 1): Promise<JobRunView> {
    const job = this.registered.find((j) => j.key === key);
    if (!job) throw new AppError('NOT_FOUND', 'Unknown job');
    const today = todayIn(this.config.JOBS_TIMEZONE);
    const runFor = opts.asOf ?? today;
    if (opts.trigger === 'MANUAL' && runFor > today && !this.config.JOBS_ALLOW_FUTURE_AS_OF) {
      throw new AppError('VALIDATION_FAILED', 'A job cannot run for a future business date', [
        { path: 'asOf', message: `must not be after ${today} (${this.config.JOBS_TIMEZONE})` },
      ]);
    }
    if (opts.tenantId) {
      const t = await this.prisma.client.tenant.findUnique({ where: { id: opts.tenantId }, select: { id: true } });
      if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    }
    const run = await this.claim(job, runFor, opts, attempt);
    if (!run) throw new AppError('CONFLICT', 'This job is already running', { reason: 'JOB_RUNNING' });
    const ctx: JobContext = {
      asOf: runFor,
      asOfFixed: opts.asOf !== undefined,
      trigger: opts.trigger,
      tenantId: opts.tenantId ?? null,
      triggeredBy: opts.triggeredBy ?? null,
    };
    if (opts.trigger === 'MANUAL' && !opts.wait) {
      const p = this.execute(run, job, ctx).finally(() => this.inflight.delete(p));
      this.inflight.add(p);
      return jobRunView(run);
    }
    return this.execute(run, job, ctx);
  }

  private claim(job: ScheduledJob, runFor: string, opts: RunOptions, attempt: number) {
    return this.prisma.client.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 AS ok FROM (SELECT pg_advisory_xact_lock(${lockKey(job.key)})) l`;
      const now = new Date();
      // Crashed runs (lease not renewed) are closed so they never block the job; the next tick may retry.
      await tx.platformJobRun.updateMany({
        where: {
          jobKey: job.key,
          status: 'RUNNING',
          OR: [
            { leaseUntil: { lt: now } },
            { leaseUntil: null, startedAt: { lt: new Date(now.getTime() - LEASE_MS) } },
          ],
        },
        data: {
          status: 'FAILED',
          error: 'Lease expired (the run stopped without finishing)',
          finishedAt: now,
          nextRetryAt: now,
        },
      });
      const running = await tx.platformJobRun.findFirst({ where: { jobKey: job.key, status: 'RUNNING' } });
      if (running) return null;
      const run = await tx.platformJobRun.create({
        data: {
          jobKey: job.key,
          runFor: dayToDate(runFor),
          trigger: opts.trigger,
          status: 'RUNNING',
          triggeredBy: opts.triggeredBy ?? null,
          heartbeatAt: now,
          leaseUntil: new Date(now.getTime() + LEASE_MS),
          attempt,
          scopeTenantId: opts.tenantId ?? null,
          reason: opts.reason ?? null,
        },
      });
      if (opts.trigger === 'MANUAL') {
        // D4: the audit row commits together with the claim, before the job runs.
        await this.audit.record(tx, {
          actorPlatformUserId: opts.triggeredBy ?? null,
          action: 'platform.job.run',
          entity: 'platform_job',
          entityId: job.key,
          tenantId: opts.tenantId ?? null,
          reason: opts.reason ?? null,
          after: { runId: run.id, runFor, tenantId: opts.tenantId ?? null, status: 'RUNNING' },
        });
      }
      return run;
    });
  }

  /** The same context for a run by hand as for one by the clock: none (who started it is in the ledger and the audit). */
  private execute(run: PlatformJobRun, job: ScheduledJob, ctx: JobContext): Promise<JobRunView> {
    return detached(() => this.work(run, job, ctx));
  }

  private async work(run: PlatformJobRun, job: ScheduledJob, ctx: JobContext): Promise<JobRunView> {
    const heartbeat = setInterval(() => {
      const now = Date.now();
      void this.prisma.client.platformJobRun
        .updateMany({
          where: { id: run.id, status: 'RUNNING' },
          data: { heartbeatAt: new Date(now), leaseUntil: new Date(now + LEASE_MS) },
        })
        .catch((err: unknown) => logger.warn({ err, runId: run.id }, 'job heartbeat failed'));
    }, HEARTBEAT_MS);
    heartbeat.unref();
    const retryAt = () =>
      ctx.trigger === 'SCHEDULE' && run.attempt < MAX_ATTEMPTS
        ? new Date(Date.now() + RETRY_BASE_MS * 2 ** (run.attempt - 1))
        : null;
    let data: Prisma.PlatformJobRunUpdateInput;
    try {
      const summary = await job.run(ctx);
      const failed = allFailed(summary);
      data = {
        status: failed ? 'FAILED' : 'SUCCEEDED',
        summary: summary as Prisma.InputJsonValue,
        error: failed ? 'Every organization failed' : null,
        nextRetryAt: failed ? retryAt() : null,
      };
    } catch (err) {
      logger.error({ err, job: job.key, runId: run.id }, 'job run failed');
      data = {
        status: 'FAILED',
        error: err instanceof Error ? err.message.slice(0, 2000) : 'failed',
        nextRetryAt: retryAt(),
      };
    } finally {
      clearInterval(heartbeat);
    }
    const done = await this.prisma.client.platformJobRun.update({
      where: { id: run.id },
      data: { ...data, finishedAt: new Date(), leaseUntil: null },
    });
    return jobRunView(done);
  }
}
