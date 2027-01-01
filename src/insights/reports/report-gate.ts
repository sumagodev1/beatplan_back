import { Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import type { AppConfig } from '../../config/config.schema.js';
import { APP_CONFIG } from '../../config/config.module.js';
import { organizationOf, placesOfOne } from '../card-gate.js';

/** Seconds after which a refused run is worth another try: a run ends after a few of them */
const RETRY_SECONDS = 5;
/**
 * After this time a run has lost its connection: its two transactions end by themselves after 15 seconds each, and every
 * query of it after REPORT_TIMEOUT_MS, as long as the database answers at all.
 */
const LOST_AFTER_MS = 60_000;

/** The run was given up: nothing of it may start any more. */
export class RunLostError extends Error {}

/**
 * How many reports run at once on this server. A run holds a database connection until it is finished, so one person
 * with many slow reports could take every connection of the pool. The people of one organization together never have the
 * last place (as at the CardGate). Counted before a connection is taken; nobody waits
 * in a queue here: 429 `RATE_LIMITED`, `reason: TOO_MANY_RUNNING`. A run whose connection went silent never ends by itself,
 * so it is given up after a while; its place is freed once, whatever becomes of the work behind it.
 */
@Injectable()
export class ReportGate {
  private all = 0;
  private readonly people = new Map<string, number>();
  private readonly organizations = new Map<string, number>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** `work` asks `signal` before it begins another transaction. */
  async run<T>(person: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const mine = this.people.get(person) ?? 0;
    const refuse = (scope: 'PERSON' | 'SERVER', max: number) =>
      new AppError('RATE_LIMITED', 'Too many reports are running. Please wait a moment', {
        reason: 'TOO_MANY_RUNNING',
        scope,
        max,
        retryAfterSeconds: RETRY_SECONDS,
      });
    if (mine >= this.config.REPORT_RUNS_PER_PERSON) throw refuse('PERSON', this.config.REPORT_RUNS_PER_PERSON);
    const organization = organizationOf(person);
    const ours = this.organizations.get(organization) ?? 0;
    if (this.all >= this.config.REPORT_RUNS_MAX) throw refuse('SERVER', this.config.REPORT_RUNS_MAX);
    if (ours >= placesOfOne(this.config.REPORT_RUNS_MAX))
      throw refuse('SERVER', placesOfOne(this.config.REPORT_RUNS_MAX));
    this.people.set(person, mine + 1);
    this.organizations.set(organization, ours + 1);
    this.all++;
    const lost = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const givenUp = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            const e = new RunLostError('The report run was given up');
            lost.abort(e);
            reject(e);
          },
          Math.max(LOST_AFTER_MS, 3 * this.config.REPORT_TIMEOUT_MS),
        );
      });
      // whatever the work does after it was given up is no longer waited for, also not its error
      return await Promise.race([work(lost.signal), givenUp]);
    } finally {
      clearTimeout(timer);
      this.all--;
      const left = this.people.get(person)! - 1;
      if (left > 0) this.people.set(person, left);
      else this.people.delete(person);
      const others = this.organizations.get(organization)! - 1;
      if (others > 0) this.organizations.set(organization, others);
      else this.organizations.delete(organization);
    }
  }
}
