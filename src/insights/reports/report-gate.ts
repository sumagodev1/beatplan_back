import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import type { AppConfig } from '../../config/config.schema.js';
import { APP_CONFIG } from '../../config/config.module.js';

/** Seconds after which a refused run is worth another try: a run ends after a few of them */
const RETRY_SECONDS = 5;

/**
 * How many reports run at once on this server. A run holds a database connection until it is finished, so one person
 * with many slow reports could take every connection of the pool. Counted before a connection is taken; nobody waits
 * in a queue here: 429 `RATE_LIMITED`, `reason: TOO_MANY_RUNNING`.
 */
@Injectable()
export class ReportGate {
  private all = 0;
  private readonly people = new Map<string, number>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  async run<T>(person: string, work: () => Promise<T>): Promise<T> {
    const mine = this.people.get(person) ?? 0;
    const refuse = (scope: 'PERSON' | 'SERVER', max: number) =>
      new AppError('RATE_LIMITED', 'Too many reports are running. Please wait a moment', {
        reason: 'TOO_MANY_RUNNING',
        scope,
        max,
        retryAfterSeconds: RETRY_SECONDS,
      });
    if (mine >= this.config.REPORT_RUNS_PER_PERSON) throw refuse('PERSON', this.config.REPORT_RUNS_PER_PERSON);
    if (this.all >= this.config.REPORT_RUNS_MAX) throw refuse('SERVER', this.config.REPORT_RUNS_MAX);
    this.people.set(person, mine + 1);
    this.all++;
    try {
      return await work();
    } finally {
      this.all--;
      const left = this.people.get(person)! - 1;
      if (left > 0) this.people.set(person, left);
      else this.people.delete(person);
    }
  }
}
