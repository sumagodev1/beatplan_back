import { Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { logger } from '../../common/logging/logger.js';
import { InsightsFactsJob } from '../../jobs/insights-jobs.js';
import type { StepRound, StepTx } from '../../jobs/tenant-steps.job.js';
import { PolicyService } from '../../policy/policy.service.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { recheckProductive } from '../../visits/visit-productive.js';
import { nextChunk } from './chunk-size.js';
import { FactsService, SET_ASIDE, setAsideSql } from './facts.service.js';

/** Technical limits of the backfill (§2.6), not organization policy. */
export const BACKFILL = {
  /** days before the first day the rollover covered */
  days: 400,
  /** one run stops after this; the next run (5 minutes later) goes on where it stopped */
  budgetMs: 60_000,
  /** visits per transaction of the one-time productive filling */
  visitChunk: 500,
  /** person-days one run sets aside at most before the step counts as failed */
  setAsideMax: 10,
} as const;

type State = {
  backfill_from: string | null;
  backfill_until: string | null;
  backfill_user: string | null;
  backfill_done: boolean;
  productive_before: Date | null;
  productive_after: string | null;
  productive_done: boolean;
};

/**
 * Step `backfill` of `insights.facts` (PHASE11_CONTRACT §2.6, B3d): first `visits.productive` of the visits completed
 * before the upgrade (with the policy that applies to the person at the time of filling), then the facts of the 400
 * days before the first rollover, newest day first. Chunks of person-days sized like the `marks` step (about one
 * second each, short transactions), at most 60 s per run; the progress is kept in `kpi_fact_state` in the same
 * transaction as each chunk, so a stop goes on at the next person. Until it is done, days before `backfill_from` answer
 * BUILDING (FactsReader.filled). Days that later changes queue (a new `dyn` key, a time zone) go through the range
 * marks of the `marks` step.
 */
@Injectable()
export class FactsBackfill implements OnModuleInit {
  /** a test may narrow the budget and the visit chunk */
  readonly limits: { budgetMs: number; visitChunk: number } = {
    budgetMs: BACKFILL.budgetMs,
    visitChunk: BACKFILL.visitChunk,
  };
  private readonly chunk = new Map<string, number>();

  constructor(
    private readonly job: InsightsFactsJob,
    private readonly facts: FactsService,
    private readonly policy: PolicyService,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'backfill',
      order: 25,
      // B3d review: after the work of every organization, one budget for all of them (today's figures go first)
      late: true,
      // B3d security review S2: also for an organization that does not operate (any more), so its retention can make
      // the node sums of the months it deletes; done once, it does nothing
      retention: true,
      runChunked: (inTx, tenantId, day, _h, now, round) => this.run(inTx, tenantId, day, now, round),
    });
  }

  private state(tx: Tx, tenantId: string): Promise<State[]> {
    return tx.$queryRaw<State[]>`
      INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
      ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
      RETURNING backfill_from::text, backfill_until::text, backfill_user::text, backfill_done_at IS NOT NULL AS backfill_done,
                productive_before, productive_after::text, productive_done_at IS NOT NULL AS productive_done`;
  }

  async run(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    now: Date = new Date(),
    round: StepRound = { startedMs: performance.now() },
  ): Promise<Record<string, number>> {
    // the budget of the whole round of the job, shared by every organization (B3d review)
    const spent = () => performance.now() - round.startedMs > this.limits.budgetMs;
    // an organization after the budget is spent waits for the next round (which begins with it)
    if (round.worked && spent()) {
      if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: false });
      return {};
    }
    round.worked = true;
    const over = () => {
      if (!spent()) return false;
      // it worked in this round: the next round begins with the organization after it
      if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: true });
      return true;
    };
    try {
      const p = await this.productive(inTx, tenantId, over);
      const out: Record<string, number> = p.checked ? { productiveChecked: p.checked } : {};
      // the facts read visits.productive: they wait until the filling is complete
      if (!p.done) return out;
      return { ...out, ...(await this.days(inTx, tenantId, today, now, over)) };
    } finally {
      // third look M1: a part that throws after the budget is spent still records where the round stopped
      over();
    }
  }

  /** The one-time filling of `visits.productive`, in chunks of visits by id until done or the budget is spent. */
  private async productive(
    inTx: StepTx,
    tenantId: string,
    over: () => boolean,
  ): Promise<{ done: boolean; checked: number }> {
    let checked = 0;
    for (;;) {
      const r = await inTx(async (tx) => {
        const [s] = await this.state(tx, tenantId);
        if (s!.productive_done) return { done: true, n: 0 };
        // visits completed from now on get the full rule at completion (§8.1)
        if (!s!.productive_before)
          await tx.$executeRaw`UPDATE kpi_fact_state SET productive_before = now() WHERE tenant_id = ${tenantId}::uuid`;
        const ids = await tx.$queryRaw<{ id: string }[]>`
          SELECT v.id::text FROM visits v
           WHERE v.completed_at IS NOT NULL AND v.deleted_at IS NULL
             AND v.completed_at < COALESCE(${s!.productive_before}::timestamptz, now())
             AND v.id > COALESCE(${s!.productive_after}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
           ORDER BY v.id LIMIT ${this.limits.visitChunk}`;
        const list = ids.map((x) => x.id);
        await recheckProductive(tx, this.policy, tenantId, list, { bump: false });
        const done = list.length < this.limits.visitChunk;
        await tx.$executeRaw`
          UPDATE kpi_fact_state
             SET productive_after = COALESCE(${list[list.length - 1] ?? null}::uuid, productive_after),
                 productive_done_at = ${done ? new Date() : null}::timestamptz, updated_at = now()
           WHERE tenant_id = ${tenantId}::uuid`;
        return { done, n: list.length };
      });
      checked += r.n;
      if (r.done) return { done: true, checked };
      if (over()) return { done: false, checked };
    }
  }

  /** The facts of the days before the first rollover, newest first, in chunks of person-days. */
  private async days(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    now: Date,
    over: () => boolean,
  ): Promise<Record<string, number>> {
    let written = 0;
    let chunks = 0;
    let setAside = 0;
    // B3d review: a chunk that fails is repeated at half the size; a single person-day that still fails is set aside
    // (a failed mark, tried again once a day by the marks step; counted in kpi_fact_state and logged), like the marks
    // step, so one bad row never stops the backfill
    let probe: number | null = null;
    for (;;) {
      const size =
        probe ??
        Math.min(
          this.facts.limits.max,
          Math.max(this.facts.limits.min, this.chunk.get(tenantId) ?? this.facts.limits.first),
        );
      const t0 = performance.now();
      let n: number | null;
      try {
        n = await inTx((tx) => this.chunkOnce(tx, tenantId, today, now, size));
      } catch (e) {
        if (size > 1) {
          probe = Math.floor(size / 2);
          continue;
        }
        if (setAside >= BACKFILL.setAsideMax) throw e;
        const pair = await inTx((tx) => this.chunkOnce(tx, tenantId, today, now, 1, { setAside: true }));
        if (!pair) throw e;
        setAside++;
        probe = null;
        logger.error({ tenantId, err: e }, 'insights.facts backfill: a person-day could not be written: set aside');
        continue;
      }
      if (n === null) break;
      const ms = performance.now() - t0;
      if (n > 0 && probe == null) this.chunk.set(tenantId, nextChunk(n, ms, this.facts.limits));
      probe = null;
      written += n;
      chunks++;
      if (over()) break;
    }
    return written || chunks || setAside
      ? { backfillDays: written, backfillChunks: chunks, ...(setAside ? { backfillSetAside: setAside } : {}) }
      : {};
  }

  /**
   * One chunk: the next `size` person-days going back from `backfill_from` (people in id order within a day), written
   * under the same locks as every writer of facts, the progress kept in the same transaction. null = nothing left.
   */
  async chunkOnce(
    tx: Tx,
    tenantId: string,
    today: IsoDay,
    now: Date,
    size: number,
    o: { setAside?: boolean } = {},
  ): Promise<number | null> {
    const [s] = await this.state(tx, tenantId);
    if (s!.backfill_done) return null;
    let from = s!.backfill_from;
    let until = s!.backfill_until;
    if (!from || !until) {
      // the rollover covers yesterday and today from its first run (§2.6): the backfill begins the day before
      from = addDays(today, -1);
      until = addDays(from, -BACKFILL.days);
      await tx.$executeRaw`
        UPDATE kpi_fact_state SET backfill_from = ${from}::date, backfill_until = ${until}::date, updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid`;
    }
    const [t] = await tx.$queryRaw<{ tz: string; first: string }[]>`
      SELECT timezone AS tz, (created_at AT TIME ZONE timezone)::date::text AS first FROM tenants WHERE id = ${tenantId}::uuid`;
    // nobody worked here before the organization existed
    const floor = t && t.first > until ? t.first : until;
    const users: string[] = [];
    const days: IsoDay[] = [];
    let day = addDays(from, -1);
    let after = s!.backfill_user;
    let complete = from; // every day >= complete is done
    while (users.length < size && day >= floor) {
      const want = size - users.length;
      const people = await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id::text FROM users u
         WHERE (u.created_at AT TIME ZONE ${t!.tz})::date <= ${day}::date
           AND u.id > COALESCE(${after}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         ORDER BY u.id LIMIT ${want}`;
      for (const p of people) {
        users.push(p.id);
        days.push(day);
      }
      if (people.length < want) {
        complete = day;
        day = addDays(day, -1);
        after = null;
      } else after = people[people.length - 1]!.id;
    }
    const done = day < floor;
    if (users.length && o.setAside) {
      // the person-day that failed alone: a failed mark instead of its facts; the backfill goes on after it. B3d code
      // review M1: a range mark once given back (after the fresh marks), its try noted (given back after 1, 2, 4 … days)
      await tx.$executeRaw`
        INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
        SELECT ${tenantId}::uuid, x.u, x.d, ${SET_ASIDE + 'range:backfill'}
          FROM unnest(${users}::uuid[], ${days}::date[]) AS x(u, d)
        ON CONFLICT DO NOTHING`;
      await tx.$executeRaw(setAsideSql(tenantId, users, days, today));
      await tx.$executeRaw`
        UPDATE kpi_fact_state SET backfill_set_aside = backfill_set_aside + ${users.length}::int
         WHERE tenant_id = ${tenantId}::uuid`;
    } else if (users.length) {
      await this.facts.lockPeople(tx, tenantId, [...new Set(users)]);
      await this.facts.write(tx, await this.facts.context(tx, tenantId, today, now), { userIds: users, days });
      // the weeks and months of these days are calculated by the next `period` step (periods before the upgrade)
      const lo = days[days.length - 1]!;
      await tx.$executeRaw`
        INSERT INTO kpi_period_marks (tenant_id, period_id)
        SELECT ${tenantId}::uuid, pp.id FROM planning_periods pp
         WHERE pp.kind IN ('WEEK', 'MONTH') AND pp.end_date >= ${lo}::date AND pp.start_date <= ${days[0]!}::date
           AND NOT EXISTS (SELECT 1 FROM kpi_period_marks m WHERE m.period_id = pp.id)`;
    }
    // an organization younger than the window: nothing before its first day (and never after `from`)
    const keep = done ? (floor < from ? floor : from) : complete;
    await tx.$executeRaw`
      UPDATE kpi_fact_state
         SET backfill_from = ${keep}::date, backfill_user = ${done ? null : after}::uuid,
             backfill_done_at = ${done ? now : null}::timestamptz, updated_at = now()
       WHERE tenant_id = ${tenantId}::uuid`;
    if (done) logger.info({ tenantId, from: floor }, 'insights.facts backfill done');
    return users.length;
  }
}
