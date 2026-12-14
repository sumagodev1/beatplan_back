import type { IsoDay } from '../common/dates.js';

export type JobTrigger = 'SCHEDULE' | 'MANUAL';

export type JobContext = {
  /** Business date of the run. SCHEDULE: today in JOBS_TIMEZONE; MANUAL: body.asOf or today. */
  asOf: IsoDay;
  /** true when asOf was given explicitly (jobs then use it for every organization instead of its local date) */
  asOfFixed: boolean;
  trigger: JobTrigger;
};

/**
 * A nightly job. Jobs are idempotent per business date (re-running the same date never sends a reminder twice or
 * double-counts usage), so a missed or repeated tick is harmless.
 */
export interface ScheduledJob {
  readonly key: string;
  readonly description: string;
  /** Local time (JOBS_TIMEZONE) after which the daily run is due, HH:MM */
  readonly runAt: string;
  run(ctx: JobContext): Promise<Record<string, unknown>>;
}

export const SCHEDULED_JOBS = Symbol('SCHEDULED_JOBS');

/**
 * Scheduler boundary. Today: InProcessJobScheduler (interval tick + platform_job_runs as the run ledger, a PostgreSQL
 * advisory lock against double runs). Tomorrow: a BullMQ repeatable-job implementation (GAPS: Redis / BullMQ).
 */
export abstract class JobScheduler {
  abstract jobs(): ScheduledJob[];
  abstract runNow(
    key: string,
    opts: { asOf?: IsoDay; trigger: JobTrigger; triggeredBy?: string | null },
  ): Promise<{ id: string; jobKey: string; runFor: IsoDay; status: string; summary: unknown }>;
}
