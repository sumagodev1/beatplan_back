import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JobScheduler, SCHEDULED_JOBS, type JobTrigger, type ScheduledJob } from './scheduled-job.js';

function localTime(tz: string, at = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

/** 64-bit advisory lock key of a job + date (stable across instances). */
function lockKey(jobKey: string, runFor: string): bigint {
  let h = 1469598103934665603n;
  for (const ch of `${jobKey}:${runFor}`) h = BigInt.asIntN(64, (h ^ BigInt(ch.charCodeAt(0))) * 1099511628211n);
  return h;
}

@Injectable()
export class InProcessJobScheduler extends JobScheduler implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    @Inject(SCHEDULED_JOBS) private readonly registered: ScheduledJob[],
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  jobs(): ScheduledJob[] {
    return this.registered;
  }

  private get enabled(): boolean {
    return this.config.JOBS_ENABLED ?? this.config.NODE_ENV !== 'test';
  }

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    this.timer = setInterval(() => void this.tick(), this.config.JOBS_TICK_SECONDS * 1000);
    this.timer.unref();
    logger.info({ jobs: this.registered.map((j) => j.key) }, 'in-process job scheduler started');
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Runs every job whose daily time has passed and that has no RUNNING / SUCCEEDED run for today. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const tz = this.config.JOBS_TIMEZONE;
      const today = todayIn(tz);
      const now = localTime(tz);
      for (const job of this.registered) {
        if (now < job.runAt) continue;
        const done = await this.prisma.client.platformJobRun.findFirst({
          where: {
            jobKey: job.key,
            runFor: dayToDate(today),
            trigger: 'SCHEDULE',
            status: { in: ['RUNNING', 'SUCCEEDED'] },
          },
        });
        if (done) continue;
        await this.runNow(job.key, { trigger: 'SCHEDULE' }).catch((err: unknown) =>
          logger.error({ err, job: job.key }, 'scheduled job failed'),
        );
      }
    } finally {
      this.ticking = false;
    }
  }

  async runNow(key: string, opts: { asOf?: IsoDay; trigger: JobTrigger; triggeredBy?: string | null }) {
    const job = this.registered.find((j) => j.key === key);
    if (!job) throw new AppError('NOT_FOUND', 'Unknown job');
    const runFor = opts.asOf ?? todayIn(this.config.JOBS_TIMEZONE);
    // Claim the run: one instance per job + date at a time.
    const run = await this.prisma.client.$transaction(async (tx) => {
      const [lock] = await tx.$queryRaw<
        { ok: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(${lockKey(key, runFor)}) AS ok`;
      const running = await tx.platformJobRun.findFirst({
        where: { jobKey: key, status: 'RUNNING', startedAt: { gt: new Date(Date.now() - 60 * 60_000) } },
      });
      if (!lock?.ok || running) return null;
      return tx.platformJobRun.create({
        data: {
          jobKey: key,
          runFor: dayToDate(runFor),
          trigger: opts.trigger,
          status: 'RUNNING',
          triggeredBy: opts.triggeredBy ?? null,
        },
      });
    });
    if (!run) throw new AppError('CONFLICT', 'This job is already running', { reason: 'JOB_RUNNING' });
    try {
      const summary = await job.run({ asOf: runFor, asOfFixed: opts.asOf !== undefined, trigger: opts.trigger });
      await this.prisma.client.platformJobRun.update({
        where: { id: run.id },
        data: { status: 'SUCCEEDED', summary: summary as Prisma.InputJsonValue, finishedAt: new Date() },
      });
      return { id: run.id, jobKey: key, runFor, status: 'SUCCEEDED', summary };
    } catch (err) {
      await this.prisma.client.platformJobRun.update({
        where: { id: run.id },
        data: {
          status: 'FAILED',
          error: err instanceof Error ? err.message.slice(0, 2000) : 'failed',
          finishedAt: new Date(),
        },
      });
      throw err;
    }
  }
}
