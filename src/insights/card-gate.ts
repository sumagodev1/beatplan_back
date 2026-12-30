import { Inject, Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';

type Waiting = { start: () => void; refuse: (scope: 'PERSON' | 'SERVER') => void };

/** Seconds after which a refused card is worth another try */
const RETRY_SECONDS = 5;
/** A card is a few short transactions of at most 15 seconds each; after this time its connection went silent. */
const LOST_AFTER_MS = 60_000;

/** Whom a card is counted for: the same person in two organizations is two. */
export const personOf = (auth: AuthContext) => `${auth.tenantId}|${auth.userId}`;

/** The card was given up, so that its place is free again. */
export class CardLostError extends Error {}

/**
 * How many cards, figures, calendars and maps are calculated at once on this server (P11-K81). Each of them holds a database connection
 * while it is calculated: one person with many slow cards took every connection, and everybody else got 503. A dashboard
 * asks for all its cards at once, so what is too much waits here, without a connection, and nobody is refused for having
 * many cards. A free place goes to the person with the fewest running; people with equally many take turns. Who waits too
 * long, or has too many waiting (the oldest: a page that was opened again has left it behind), gets 429 `RATE_LIMITED`,
 * `reason: TOO_MANY_RUNNING`, as from the reports. Never call `run` inside `run`: the inner one could wait for the outer.
 */
@Injectable()
export class CardGate {
  private readonly all: number;
  private readonly each: number;
  private running = 0;
  private readonly people = new Map<string, number>();
  /** By person, in the order in which the people began to wait */
  private readonly queues = new Map<string, Waiting[]>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    // whatever is configured: half of the connections stay for everything else, and one place for another person
    this.all = Math.max(1, Math.min(config.CARD_RUNS_MAX, Math.floor(config.DB_POOL_MAX / 2)));
    this.each = Math.max(1, Math.min(config.CARD_RUNS_PER_PERSON, this.all - 1));
  }

  /** Until when a request that begins now may wait (on the clock that never jumps); one for all cards of a page. */
  until(): number {
    return performance.now() + this.config.CARD_WAIT_MS;
  }

  async run<T>(person: string, work: () => Promise<T>, until = this.until()): Promise<T> {
    await this.place(person, until);
    let timer: NodeJS.Timeout | undefined;
    try {
      const lost = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CardLostError('The card was given up')), LOST_AFTER_MS);
      });
      return await Promise.race([work(), lost]);
    } finally {
      clearTimeout(timer);
      this.running--;
      const left = this.people.get(person)! - 1;
      if (left > 0) this.people.set(person, left);
      else this.people.delete(person);
      this.next();
    }
  }

  private place(person: string, until: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.leave(person, me);
          me.refuse((this.people.get(person) ?? 0) >= this.each ? 'PERSON' : 'SERVER');
        },
        Math.max(0, until - performance.now()),
      );
      const me: Waiting = {
        start: () => {
          clearTimeout(timer);
          this.running++;
          this.people.set(person, (this.people.get(person) ?? 0) + 1);
          resolve();
        },
        refuse: (scope) => {
          clearTimeout(timer);
          reject(
            new AppError('RATE_LIMITED', 'Too many cards are being calculated. Please wait a moment', {
              reason: 'TOO_MANY_RUNNING',
              scope,
              max: scope === 'PERSON' ? this.each : this.all,
              retryAfterSeconds: RETRY_SECONDS,
            }),
          );
        },
      };
      const queue = this.queues.get(person) ?? [];
      this.queues.set(person, queue);
      queue.push(me);
      this.next();
      if (queue.length > this.config.CARD_WAITING_PER_PERSON) queue.shift()!.refuse('PERSON');
    });
  }

  private leave(person: string, w: Waiting) {
    const queue = this.queues.get(person);
    const at = queue?.indexOf(w) ?? -1;
    if (at >= 0) queue!.splice(at, 1);
    if (!queue?.length) this.queues.delete(person);
  }

  private next() {
    while (this.running < this.all) {
      let who: string | null = null;
      let fewest = this.each;
      for (const person of this.queues.keys()) {
        const n = this.people.get(person) ?? 0;
        if (n < fewest) [who, fewest] = [person, n];
      }
      if (who === null) return;
      const queue = this.queues.get(who)!;
      const first = queue.shift()!;
      // the next turn of this person comes after everybody who waits already
      this.queues.delete(who);
      if (queue.length) this.queues.set(who, queue);
      first.start();
    }
  }
}
