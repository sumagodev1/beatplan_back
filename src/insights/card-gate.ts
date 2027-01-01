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
/** The organization of a person as `personOf` names them. */
export const organizationOf = (person: string) => person.split('|', 1)[0]!;
/** How many of `all` places the people of one organization can take together: one stays for the others. */
export const placesOfOne = (all: number) => Math.max(1, all - 1);

/**
 * The card was given up, so that its place is free again: its connection went silent, so it is answered as every lost
 * connection of the database (`isDatabaseBusy`): 503 SERVER_BUSY, try again.
 */
export class CardLostError extends Error {
  readonly kind = 'ConnectionClosed';
}

/**
 * How many cards, figures, calendars and maps are calculated at once on this server (P11-K81). Each of them holds a database connection
 * while it is calculated: one person with many slow cards took every connection, and everybody else got 503. A dashboard
 * asks for all its cards at once, so what is too much waits here, without a connection, and nobody is refused for having
 * many cards. A free place goes to the organization with the fewest running, and there to the person with the fewest;
 * those with equally many take turns. One place is never taken by the organization that has all the others: however many
 * people of it wait, somebody of another one begins at once, and has the next free places too. Who waits too
 * long, or has too many waiting (the oldest: a page that was opened again has left it behind), gets 429 `RATE_LIMITED`,
 * `reason: TOO_MANY_RUNNING`, as from the reports. Never call `run` inside `run`: the inner one could wait for the outer.
 */
@Injectable()
export class CardGate {
  private readonly all: number;
  private readonly each: number;
  private running = 0;
  private readonly people = new Map<string, number>();
  /** By organization that runs or waits: how many run, and when it last got a place */
  private readonly organizations = new Map<string, { running: number; turn: number }>();
  private turns = 0;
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
      this.organizations.get(organizationOf(person))!.running--;
      this.next();
      this.forget(person);
    }
  }

  private place(person: string, until: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.leave(person, me);
          this.forget(person);
          me.refuse((this.people.get(person) ?? 0) >= this.each ? 'PERSON' : 'SERVER');
        },
        Math.max(0, until - performance.now()),
      );
      const me: Waiting = {
        start: () => {
          clearTimeout(timer);
          this.running++;
          this.people.set(person, (this.people.get(person) ?? 0) + 1);
          const own = this.organizations.get(organizationOf(person))!;
          own.running++;
          own.turn = ++this.turns;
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
      const organization = organizationOf(person);
      if (!this.organizations.has(organization)) this.organizations.set(organization, { running: 0, turn: 0 });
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

  /** An organization that neither runs nor waits is not kept. */
  private forget(person: string) {
    const organization = organizationOf(person);
    if (this.organizations.get(organization)?.running !== 0) return;
    for (const waiting of this.queues.keys()) if (organizationOf(waiting) === organization) return;
    this.organizations.delete(organization);
  }

  private next() {
    while (this.running < this.all) {
      let who: string | null = null;
      let best: number[] = [];
      for (const person of this.queues.keys()) {
        const own = this.organizations.get(organizationOf(person))!;
        const mine = this.people.get(person) ?? 0;
        if (mine >= this.each || own.running >= placesOfOne(this.all)) continue;
        const rank = [own.running, own.turn, mine];
        const at = rank.findIndex((x, i) => x !== best[i]);
        if (who === null || (at >= 0 && rank[at]! < best[at]!)) [who, best] = [person, rank];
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
