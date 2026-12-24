import type { IsoDay } from '../common/dates.js';

export type JobTrigger = 'SCHEDULE' | 'MANUAL';

export type JobContext = {
  /** Business date of the run. SCHEDULE: today in JOBS_TIMEZONE; MANUAL: body.asOf or today. */
  asOf: IsoDay;
  /** true when asOf was given explicitly (jobs then use it for every organization instead of its local date) */
  asOfFixed: boolean;
  trigger: JobTrigger;
  /** Manual run scoped to one organization (undefined / null = all) */
  tenantId?: string | null;
  /** The platform user who started a MANUAL run */
  triggeredBy?: string | null;
};

/**
 * A nightly job. Jobs are idempotent per business date (re-running the same date never sends a reminder twice or
 * double-counts usage), so a missed or repeated tick is harmless. The summary should carry `attempted` and `failed`
 * counts: a run where every attempted organization failed is recorded as FAILED (and retried when scheduled).
 */
export interface ScheduledJob {
  readonly key: string;
  readonly description: string;
  /** Local time (JOBS_TIMEZONE) after which the daily run is due, HH:MM */
  readonly runAt: string;
  /**
   * Optional: run again this many minutes after the last successful run of the same day (jobs that handle each
   * organization at ITS local midnight, e.g. hierarchy.maintenance hourly). Omitted = once a day.
   */
  readonly repeatEveryMinutes?: number;
  run(ctx: JobContext): Promise<Record<string, unknown>>;
}

export const SCHEDULED_JOBS = Symbol('SCHEDULED_JOBS');

export type JobRunView = {
  id: string;
  jobKey: string;
  runFor: IsoDay;
  trigger: JobTrigger;
  status: 'RUNNING' | 'SUCCEEDED' | 'FAILED';
  summary: unknown;
  error: string | null;
  attempt: number;
  tenantId: string | null;
  startedAt: string;
  finishedAt: string | null;
  heartbeatAt: string | null;
  nextRetryAt: string | null;
};

export type RunOptions = {
  asOf?: IsoDay;
  trigger: JobTrigger;
  triggeredBy?: string | null;
  tenantId?: string | null;
  reason?: string | null;
  /** MANUAL runs are asynchronous unless wait = true (scheduled ticks always wait) */
  wait?: boolean;
};

/**
 * Scheduler boundary. Today: InProcessJobScheduler (interval tick + platform_job_runs as the run ledger with a lease /
 * heartbeat, a PostgreSQL advisory lock per job key against double starts). Tomorrow: a BullMQ repeatable-job
 * implementation (GAPS: Redis / BullMQ).
 */
export abstract class JobScheduler {
  abstract jobs(): ScheduledJob[];
  /** Claims a run (409 CONFLICT JOB_RUNNING when one is in progress) and executes it. */
  abstract runNow(key: string, opts: RunOptions): Promise<JobRunView>;
  abstract getRun(id: string): Promise<JobRunView | null>;
}
