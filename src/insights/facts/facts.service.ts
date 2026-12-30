import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays, type IsoDay, startOfDayIn } from '../../common/dates.js';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import { logger } from '../../common/logging/logger.js';
import { isOverTime } from '../../common/prisma-errors.js';
import { Prisma } from '../../generated/prisma/client.js';
import { InsightsFactsJob } from '../../jobs/insights-jobs.js';
import type { StepTx } from '../../jobs/tenant-steps.job.js';
import { livePlanKeys } from '../../planning/kpi-engine.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { dynMeasuresOf } from '../kpi/definitions.js';
import { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';
import { type ChunkLimits, chunkLimitsOf, nextChunk } from './chunk-size.js';
import { queueNewDynKeys } from './dyn-keys.js';
import { AttendanceFacts } from './sources/attendance-facts.js';
import { TrackingFacts } from './sources/tracking-facts.js';
import { writeWorkSql, zeroFutureSql } from './sources/work-sql.js';
import { lockFactPeople, orgFactsKey, sortIds } from './facts-locks.js';
import { type FactContext, writeFactsSql } from './facts-sql.js';
import { PeriodFactsService } from './period-facts.service.js';

/**
 * Daily facts (PHASE11_CONTRACT §2.6, B3b). Three programs write them — the job, a request on demand and (B4b) the
 * week closure — and each takes its locks BEFORE it deletes marks and reads sources (READ COMMITTED, so the statements
 * after the lock see everything committed before it): job and request the organization lock SHARED, then one lock per
 * person in id order; the closure the organization lock EXCLUSIVE. Every transaction is short (§2.6 "short write
 * transactions"): the job works in chunks whose size follows the measured time (chunk-size.ts, FACTS_TX_GOAL_MS).
 */
export const FACTS = {
  /** one run of the `marks` step stops after this (the next run continues; marks keep the work) */
  runBudgetMs: 60_000,
  /** a request waits this long for its locks, then answers the stored value (`asOf`) */
  requestLockWaitMs: 2_000,
  /** a request calculates at most this many marked person-days itself; with more it answers `asOf` (review should) */
  requestMaxDays: 500,
  /** … and at most this many distinct marked days (each day is a pass over the sources; B3c security audit S2) */
  requestMaxDates: 60,
  /** … and reads at most this many mark rows to count them (marks are append-only: many per person-day) */
  requestMaxMarkRows: 20_000,
  /** a request's transaction ends after this; it then answers `asOf` (the job does the work) */
  requestTimeoutMs: 10_000,
  /** organization time of the rollover step (yesterday and today for everybody) */
  rolloverAt: '00:10',
  /** today's figures that change without data (tracking minutes, distance, due tasks) at most this often (§2.4) */
  todayEveryMinutes: 15,
  /** months of partitions kept ahead of today */
  partitionsAhead: 3,
  /** person-days one transaction of the range expansion writes into the marks (about a second) */
  rangeChunk: 20_000,
  /** no range is expanded further while this many marks of expansions are still open (review P11-B44) */
  rangeBacklog: 40_000,
  /** days a rollover that missed days catches up at most (the backfill covers older days) */
  rolloverCatchUpDays: 400,
  /**
   * person-days a run of `marks` sets aside at most (one that cannot be written): then the step fails (review S1), or,
   * when only marks given back by the rollover failed, it ends with its counts (B3d code review M1)
   */
  setAsideMax: 10,
  /** a person-day set aside again waits 1, 2, 4 … days before it is given back, at most this many (B3d review M1) */
  setAsideRetryMaxDays: 32,
} as const;

/** A mark set aside (review S1): its person-day failed alone; the rollover gives it back (see {@link RETRY}). */
export const SET_ASIDE = 'failed:';
/**
 * Reason of a mark the rollover gave back (B3d code review M1): a range mark, so the fresh marks of the day go first, and
 * recognisable, so a run whose only failures are such marks does not fail the organization.
 */
export const RETRY = 'range:retry:';
/**
 * The person-day's try is noted; it is given back after 1, 2, 4 … 32 days (B3d code review M1). A try counts only when
 * the day was due again, so at most one per organization day (second look).
 */
export function setAsideSql(tenantId: string, userIds: string[], days: string[], today: IsoDay): Prisma.Sql {
  return Prisma.sql`
    INSERT INTO kpi_set_aside_days (tenant_id, user_id, date, tries, retry_on)
    SELECT ${tenantId}::uuid, x.u, x.d, 1, ${today}::date + 1
      FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(u, d)
    ON CONFLICT (tenant_id, user_id, date) DO UPDATE
      -- second look: a try counts only when the day was due again (at most one per organization day), not for every
      -- failed change before it; the power is capped before the cast (2^31 overflows an integer)
      SET tries = CASE WHEN kpi_set_aside_days.retry_on <= ${today}::date
                       THEN kpi_set_aside_days.tries + 1 ELSE kpi_set_aside_days.tries END,
          retry_on = CASE WHEN kpi_set_aside_days.retry_on <= ${today}::date
                          THEN ${today}::date + LEAST(power(2, LEAST(kpi_set_aside_days.tries, 30))::bigint,
                                                      ${FACTS.setAsideRetryMaxDays}::bigint)::int
                          ELSE kpi_set_aside_days.retry_on END,
          updated_at = now()`;
}

/** Advisory lock keys (one namespace per organization; persons inside it). */
const orgKey = orgFactsKey;

export type FactPairs = { userIds: string[]; days: IsoDay[] };
/** Person-days written by one statement at most (perf, P11-B112) */
export const FACT_WRITE_SLICE = 500;
/**
 * The person-days in slices of at most `size`, person by person: the days of one person are never cut into two slices
 * (each statement reads the database as it is when it starts, so every person is read in one state; P11-B112). People
 * in the order they first appear, their days in their order; a person with more days than `size` is a slice alone.
 */
export function* slices(pairs: FactPairs, size = FACT_WRITE_SLICE): Generator<FactPairs> {
  const byUser = new Map<string, IsoDay[]>();
  pairs.userIds.forEach((u, i) => {
    const d = byUser.get(u);
    if (d) d.push(pairs.days[i]!);
    else byUser.set(u, [pairs.days[i]!]);
  });
  let part: FactPairs = { userIds: [], days: [] };
  for (const [u, days] of byUser) {
    if (part.userIds.length && part.userIds.length + days.length > size) {
      yield part;
      part = { userIds: [], days: [] };
    }
    for (const d of days) {
      part.userIds.push(u);
      part.days.push(d);
    }
  }
  if (part.userIds.length) yield part;
}
type Gone = { user_id: string; date: string; reason: string };
/** Reason of the marks a tracking batch writes (migration kpi_sources, trigger on tracking_batches). */
const TRACKING_MARK = 'tracking_batches';
export type RefreshResult = { fresh: true } | { fresh: false; asOf: Date | null };

/** PostgreSQL lock_not_available (55P03): the lock was not granted within lock_timeout. */
export function isLockTimeout(e: unknown): boolean {
  const x = e as { code?: string; meta?: { code?: string }; message?: string } | null;
  return x?.code === '55P03' || x?.meta?.code === '55P03' || /55P03|lock timeout/i.test(String(x?.message ?? e));
}

@Injectable()
export class FactsService implements OnModuleInit {
  /** chunk size per organization (in memory: a restart begins with the first size again) */
  private readonly chunk = new Map<string, number>();
  /** longest transaction of each step since start, and the chunk size it had (perf test, §13.B3b) */
  readonly longestTxMs = new Map<string, number>();
  readonly longestTxSize = new Map<string, number>();
  /** from the configuration (FACTS_TX_GOAL_MS, FACTS_CHUNK_MIN/MAX); a test may narrow them */
  readonly limits: ChunkLimits;
  /** slice and backlog of the range expansion ({@link FACTS}); a test may narrow them */
  readonly ranges: { chunk: number; backlog: number } = { chunk: FACTS.rangeChunk, backlog: FACTS.rangeBacklog };

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly job: InsightsFactsJob,
    private readonly kpis: KpiDefinitionsService,
    private readonly periods: PeriodFactsService,
    private readonly attendance: AttendanceFacts,
    private readonly gps: TrackingFacts,
  ) {
    this.limits = chunkLimitsOf(config);
  }

  onModuleInit(): void {
    this.job.addStep({ key: 'partitions', order: 5, runChunked: (inTx, _t, day) => this.partitions(inTx, day) });
    this.job.addStep({
      key: 'rollover',
      order: 10,
      runChunked: (inTx, tenantId, day, hhmm) => this.rollover(inTx, tenantId, day, hhmm),
    });
    this.job.addStep({
      key: 'today',
      order: 15,
      everyMinutes: FACTS.todayEveryMinutes,
      runChunked: (inTx, tenantId, day, _h, now) => this.today(inTx, tenantId, day, now),
    });
    this.job.addStep({
      key: 'marks',
      order: 20,
      runChunked: (inTx, tenantId, day, _h, now) => this.runMarks(inTx, tenantId, day, now),
    });
    this.job.addStep({
      key: 'period',
      order: 30,
      everyMinutes: 30,
      runChunked: (inTx, tenantId, day, _h, now) =>
        this.periods.run(inTx, tenantId, day, now, (ms, n) => this.took('period', ms, n), this.limits),
    });
  }

  private took(step: string, ms: number, size?: number): void {
    if (ms <= (this.longestTxMs.get(step) ?? 0)) return;
    this.longestTxMs.set(step, ms);
    if (size !== undefined) this.longestTxSize.set(step, size);
  }

  /** The chunk size the job starts with for this organization now (tests). */
  chunkSizeOf(tenantId: string): number {
    const l = this.limits;
    return Math.min(l.max, Math.max(l.min, this.chunk.get(tenantId) ?? l.first));
  }

  // ───────────────────────────── context ─────────────────────────────

  /** What a chunk needs besides its pairs (read in the chunk's own transaction). */
  async context(tx: Tx, tenantId: string, today: IsoDay, now: Date = new Date()): Promise<FactContext> {
    const [t] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = ${tenantId}::uuid`;
    return {
      tenantId,
      today,
      now,
      timezone: t?.timezone ?? 'UTC',
      liveKeys: await livePlanKeys(tx),
      dynKeys: dynMeasuresOf(await this.kpis.load(tx)),
    };
  }

  /** Person-days per statement of every write of facts (P11-B112); a field, so a test can cut a small fixture. */
  sliceSize = FACT_WRITE_SLICE;

  /**
   * The measures of plans, visits, forms and customers ({@link writeFactsSql}) of these person-days into the LIVE rows,
   * slice by slice (P11-B112): the statements join the person-days with themselves and PostgreSQL underestimates a list
   * from parameters, so one statement for a whole week of the organization grew with the square of its size; a slice
   * keeps the work linear. Each person is read in one state of the database (person by person, {@link slices}).
   */
  async writeSources(tx: Tx, c: FactContext, pairs: FactPairs): Promise<number> {
    let n = 0;
    for (const part of slices(pairs, this.sliceSize)) n += await this.writeSourcesSlice(tx, c, part);
    return n;
  }

  /**
   * {@link writeSources} for a result that is kept as one whole (the closure, the closed copy, the preview of a week):
   * the slices read the database at different moments, so a change between two of them — a visit handed over from a
   * person already written to one written later — would count for both people or for neither. So the marks of these
   * person-days are noted before the first slice, and after the last one every pair with a mark that was not there is
   * written again, all together in one statement that reads its marks and its sources in one state. A change marks
   * every person it touches (a hand-over both), so it counts for all of them or, committed after that statement, for
   * none (its mark stays: the live value then differs, "changed since the closure"). The moment of a mark
   * (`marked_at`) is not used: it is the start of the writing transaction, which can lie before the first slice although
   * it commits after it.
   * This holds for changes of visits, plans and items, which mark their people. A move of many people between nodes is
   * no such change: it can be read half before and half after, but each person counts exactly once, so the total of the
   * organization stays right. The last statement is one, not sliced: a bulk import during a closure makes it large.
   * The week closure holds the organization EXCLUSIVE, so no job deletes a mark in between; the preview of an open week
   * does not (see WeekClosureService.preview).
   */
  async writeSourcesSteady(tx: Tx, c: FactContext, pairs: FactPairs, from: IsoDay, to: IsoDay): Promise<number> {
    if (!pairs.userIds.length) return 0;
    await tx.$executeRaw`DROP TABLE IF EXISTS pg_temp.fact_marks_seen`;
    await tx.$executeRaw`
      CREATE TEMP TABLE fact_marks_seen ON COMMIT DROP AS
      SELECT m.id FROM kpi_dirty_marks m
       WHERE m.tenant_id = ${c.tenantId}::uuid AND m.date BETWEEN ${from}::date AND ${to}::date`;
    let n = await this.writeSources(tx, c, pairs);
    const parts = [...slices(pairs, this.sliceSize)];
    if (parts.length > 1)
      n += await this.writeSourcesSlice(
        tx,
        c,
        pairs,
        Prisma.sql`NOT EXISTS (SELECT 1 FROM pg_temp.fact_marks_seen s WHERE s.id = m.id)`,
      );
    await tx.$executeRaw`DROP TABLE pg_temp.fact_marks_seen`;
    return n;
  }

  /** One slice of {@link writeSources}: one statement (`marked`: see writeFactsSql). */
  async writeSourcesSlice(tx: Tx, c: FactContext, part: FactPairs, marked?: Prisma.Sql): Promise<number> {
    return tx.$executeRaw(writeFactsSql(c, part.userIds, part.days, marked));
  }

  /** Writes the LIVE facts of these (person, day) pairs from the sources (caller holds the locks). */
  async write(tx: Tx, c: FactContext, pairs: FactPairs): Promise<number> {
    // in slices, person by person (P11-B112, see writeSources): every statement of a slice joins its person-days
    let n = 0;
    for (const part of slices(pairs, this.sliceSize)) n += await this.writeSlice(tx, c, part);
    return n;
  }

  private async writeSlice(tx: Tx, c: FactContext, pairs: FactPairs): Promise<number> {
    // late positions: the summary of a marked past day is made again first (v2.3)
    await this.gps.summarizeLate(tx, c, pairs.userIds, pairs.days);
    const n = await this.writeSourcesSlice(tx, c, pairs);
    // B3c: the other sources into the rows just written (same transaction)
    const cuts = await this.gps.cuts(tx, c);
    await tx.$executeRaw(writeWorkSql(c, pairs.userIds, pairs.days, cuts));
    await this.attendance.write(tx, c, pairs.userIds, pairs.days);
    await this.gps.write(tx, c, pairs.userIds, pairs.days, cuts.rawFrom);
    await tx.$executeRaw(zeroFutureSql(c, pairs.userIds, pairs.days));
    // written: no longer set aside (B3d code review M1), whoever wrote it — the job, a request or the backfill (second
    // look: a day repaired by a request stayed counted, and the retention then waited for it)
    await tx.$executeRaw`
      DELETE FROM kpi_set_aside_days s USING unnest(${pairs.userIds}::uuid[], ${pairs.days}::date[]) AS x(user_id, date)
       WHERE s.tenant_id = ${c.tenantId}::uuid AND s.user_id = x.user_id AND s.date = x.date`;
    return n;
  }

  // ───────────────────────────── locks ─────────────────────────────

  /** Job and request: the organization SHARED, then each person in id order (deadlock-free between them). */
  async lockPeople(tx: Tx, tenantId: string, userIds: string[]): Promise<void> {
    await lockFactPeople(tx, tenantId, userIds);
  }

  /** The week closure (B4b): the organization EXCLUSIVE, which keeps job and requests out. */
  async lockOrganization(tx: Tx, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${orgKey(tenantId)})`;
  }

  // ───────────────────────────── marks ─────────────────────────────

  /**
   * One chunk of the job: the (person, day) pairs of the oldest marks, locked, their marks deleted, then the facts
   * written from the sources — one transaction. A change that commits later leaves its own mark.
   */
  async chunkOnce(tx: Tx, tenantId: string, today: IsoDay, limit: number, now: Date = new Date()): Promise<number> {
    // the oldest marks through the index, never the whole backlog (review P11-B44); fresh marks (a change, the
    // rollover) before the marks of range expansions, so today's work never waits behind a re-calculation
    const oldest = (range: boolean, n: number) => tx.$queryRaw<{ user_id: string; date: string }[]>`
      SELECT DISTINCT x.user_id::text, x.date::text FROM (
        SELECT user_id, date FROM kpi_dirty_marks
         WHERE tenant_id = ${tenantId}::uuid
           AND ${range ? Prisma.sql`reason LIKE 'range:%'` : Prisma.sql`reason NOT LIKE 'range:%' AND reason NOT LIKE 'failed:%'`}
         ORDER BY id LIMIT ${n}) x`;
    const picked = await oldest(false, limit);
    if (picked.length < limit) {
      const seen = new Set(picked.map((r) => `${r.user_id}|${r.date}`));
      for (const r of await oldest(true, limit - picked.length))
        if (!seen.has(`${r.user_id}|${r.date}`)) picked.push(r);
    }
    if (!picked.length) return 0;
    await this.lockPeople(
      tx,
      tenantId,
      picked.map((r) => r.user_id),
    );
    const pairs = { userIds: picked.map((r) => r.user_id), days: picked.map((r) => r.date) };
    const gone = await tx.$queryRaw<Gone[]>`
      DELETE FROM kpi_dirty_marks m USING unnest(${pairs.userIds}::uuid[], ${pairs.days}::date[]) AS x(user_id, date)
       WHERE m.user_id = x.user_id AND m.date = x.date RETURNING m.user_id::text, m.date::text, m.reason`;
    await this.requeueLate(tx, tenantId, today, gone);
    await this.write(tx, await this.context(tx, tenantId, today, now), pairs);
    await this.markPeriods(tx, tenantId, today, pairs.days);
    return picked.length;
  }

  /**
   * The week closure (B4b): every open mark of these days calculated in full now, in the closure's own transaction,
   * which holds the organization lock. Set-aside days ("failed:") stay with the job.
   */
  async writeMarkedDays(tx: Tx, tenantId: string, today: IsoDay, from: IsoDay, to: IsoDay): Promise<number> {
    const gone = await tx.$queryRaw<Gone[]>`
      DELETE FROM kpi_dirty_marks m
       WHERE m.tenant_id = ${tenantId}::uuid AND m.date BETWEEN ${from}::date AND ${to}::date
         AND m.reason NOT LIKE 'failed:%'
      RETURNING m.user_id::text, m.date::text, m.reason`;
    if (!gone.length) return 0;
    const pairs = [...new Map(gone.map((g) => [`${g.user_id}|${g.date}`, g])).values()];
    await this.requeueLate(tx, tenantId, today, gone);
    const days = pairs.map((g) => g.date);
    await this.write(tx, await this.context(tx, tenantId, today), { userIds: pairs.map((g) => g.user_id), days });
    await this.markPeriods(tx, tenantId, today, days);
    return pairs.length;
  }

  /**
   * Late positions (v2.3): a past day marked by a tracking batch gets its summary made again in this chunk. The mark,
   * not the summary queue, carries the request: a batch that commits while its day is summarized leaves a new mark
   * (append-only), while its queue row (one per person and day, ON CONFLICT DO NOTHING) may be taken with the old one.
   */
  private async requeueLate(tx: Tx, tenantId: string, today: IsoDay, gone: Gone[]): Promise<void> {
    // never a day whose raw positions retention deleted (B3c review M1: its stored summary stays)
    const rawFrom = (await this.gps.cuts(tx, { tenantId, today })).rawFrom;
    const late = gone.filter(
      (g) => g.reason.replace(RETRY, '') === TRACKING_MARK && g.date < today && g.date >= rawFrom,
    );
    if (!late.length) return;
    await tx.$executeRaw`
      INSERT INTO location_summary_dirty (tenant_id, user_id, date)
      SELECT ${tenantId}::uuid, x.user_id, x.date
        FROM unnest(${late.map((g) => g.user_id)}::uuid[], ${late.map((g) => g.date)}::date[]) AS x(user_id, date)
      ON CONFLICT DO NOTHING`;
  }

  /**
   * The oldest person-day of the queue (as a chunk of one would take it): its marks become one set-aside mark, and its
   * try is noted ({@link setAsideSql}). `retry`: all its marks were given back by the rollover (none is new).
   */
  async setAsideOldest(
    tx: Tx,
    tenantId: string,
    today: IsoDay,
  ): Promise<{ userId: string; date: IsoDay; retry: boolean } | null> {
    const [r] = await tx.$queryRaw<{ user_id: string; date: string }[]>`
      SELECT user_id::text, date::text FROM (
        (SELECT user_id, date, 0 AS k, id FROM kpi_dirty_marks
          WHERE tenant_id = ${tenantId}::uuid AND reason NOT LIKE 'range:%' AND reason NOT LIKE 'failed:%' ORDER BY id LIMIT 1)
        UNION ALL
        (SELECT user_id, date, 1, id FROM kpi_dirty_marks
          WHERE tenant_id = ${tenantId}::uuid AND reason LIKE 'range:%' ORDER BY id LIMIT 1)) x
       ORDER BY k LIMIT 1`;
    if (!r) return null;
    const [x] = await tx.$queryRaw<{ retry: boolean }[]>`
      WITH d AS (DELETE FROM kpi_dirty_marks WHERE user_id = ${r.user_id}::uuid AND date = ${r.date}::date
                  AND reason NOT LIKE 'failed:%' RETURNING reason),
      i AS (INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
            SELECT ${tenantId}::uuid, ${r.user_id}::uuid, ${r.date}::date, ${SET_ASIDE} || min(reason) FROM d)
      SELECT COALESCE(bool_and(reason LIKE ${RETRY + '%'}), false) AS retry FROM d`;
    await tx.$executeRaw(setAsideSql(tenantId, [r.user_id], [r.date], today));
    return { userId: r.user_id, date: r.date, retry: !!x?.retry };
  }

  /**
   * §2.6 "Older periods" (v2.2): every week and month that contains one of these days, and every later one whose due
   * rule may read a visit of it, up to today, however old; the LIVE rows of a closed week too (its CLOSED value stays).
   */
  async markPeriods(tx: Tx, tenantId: string, today: IsoDay, days: string[]): Promise<void> {
    if (!days.length) return;
    const first = days.reduce((a, b) => (a < b ? a : b));
    await tx.$executeRaw`
      INSERT INTO kpi_period_marks (tenant_id, period_id)
      SELECT ${tenantId}::uuid, pp.id FROM planning_periods pp
       WHERE pp.kind IN ('WEEK', 'MONTH') AND pp.end_date >= ${first}::date AND pp.start_date <= ${today}::date`;
  }

  /** Step `marks`: chunks until no mark is left or the run budget is spent; no transaction outlives its chunk. */
  async runMarks(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    now: Date = new Date(),
  ): Promise<Record<string, number>> {
    const started = performance.now(); // monotonic: a clock set back or forward does not stretch the budget
    const ranges = await this.runRanges(inTx, tenantId, started);
    let rangeMarks = ranges.rangeMarks ?? 0;
    let days = 0;
    let chunks = 0;
    let setAside = 0;
    let setAsideNew = 0;
    let setAsideStopped = 0;
    // review S1: a chunk that fails is repeated at half the size; a single person-day that still fails is set aside
    // (logged, given back by a later rollover), so one bad row never stops the organization
    let probe: number | null = null;
    for (;;) {
      const size = probe ?? this.chunkSizeOf(tenantId);
      const t0 = performance.now();
      let n: number;
      try {
        n = await inTx((tx) => this.chunkOnce(tx, tenantId, today, size, now));
      } catch (e) {
        if (size > 1) {
          probe = Math.floor(size / 2);
          continue;
        }
        if (setAside >= FACTS.setAsideMax) {
          // B3d code review M1: only marks given back by the rollover failed — the step ends with its counts (they
          // wait for the next run, after the fresh marks); a new mark that fails still fails the organization
          if (setAsideNew) throw e;
          setAsideStopped = 1;
          logger.warn({ tenantId, setAside }, 'insights.facts marks given back fail again: the run ends here');
          break;
        }
        const pair = await inTx((tx) => this.setAsideOldest(tx, tenantId, today));
        if (!pair) throw e;
        setAside++;
        if (!pair.retry) setAsideNew++;
        probe = null;
        logger.error({ tenantId, ...pair, err: e }, 'insights.facts a person-day could not be written: set aside');
        continue;
      }
      const ms = performance.now() - t0;
      if (!n) {
        // review W2: the marks are done but range work and budget are left — expand the next slices and go on
        if (performance.now() - started > FACTS.runBudgetMs) break;
        const more = (await this.runRanges(inTx, tenantId, started, false)).rangeMarks ?? 0;
        if (!more) break;
        rangeMarks += more;
        continue;
      }
      this.took('marks', ms, n);
      if (probe == null) this.chunk.set(tenantId, nextChunk(n, ms, this.limits));
      days += n;
      chunks++;
      if (performance.now() - started > FACTS.runBudgetMs) break;
    }
    // person-days set aside and not written yet, in the job's summary so that somebody notices (B3d code review M1)
    const [open] = await inTx(
      (tx) => tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM kpi_set_aside_days WHERE tenant_id = ${tenantId}::uuid`,
    );
    // second look: per organization in the log (the job's totals add every organization up)
    if (open?.n) logger.warn({ tenantId, setAsideOpen: open.n }, 'insights.facts person-days set aside');
    return {
      factDays: days,
      factChunks: chunks,
      ...(setAside ? { setAside } : {}),
      ...(setAsideStopped ? { setAsideStopped } : {}),
      ...(open?.n ? { setAsideOpen: open.n } : {}),
      ...ranges,
      ...(rangeMarks ? { rangeMarks } : {}),
    };
  }

  /** New own measures, then range marks → marks, newest day first, about {@link FACTS.rangeChunk} person-days a transaction. */
  async runRanges(
    inTx: StepTx,
    tenantId: string,
    started = performance.now(),
    keys = true,
  ): Promise<Record<string, number>> {
    const newKeys = keys
      ? await inTx(async (tx) => queueNewDynKeys(tx, tenantId, dynMeasuresOf(await this.kpis.load(tx))))
      : 0;
    let marked = 0;
    for (;;) {
      const t0 = performance.now();
      const open = await inTx(
        async (tx) =>
          (
            await tx.$queryRaw<{ n: bigint }[]>`
              SELECT count(*) AS n FROM (SELECT 1 FROM kpi_dirty_marks
                WHERE tenant_id = ${tenantId}::uuid AND reason LIKE 'range:%' LIMIT ${this.ranges.backlog}) x`
          )[0]!.n,
      );
      // checked BEFORE a slice of about FACTS.rangeChunk (20 000) person-days: the open range marks can reach the
      // backlog plus one slice (45 027 seen in the review, W2), never more
      if (open >= BigInt(this.ranges.backlog)) break;
      const n = await inTx((tx) => this.expandOnce(tx, tenantId));
      if (n < 0) break;
      this.took('ranges', performance.now() - t0);
      marked += n;
      if (performance.now() - started > FACTS.runBudgetMs) break;
    }
    return newKeys || marked ? { newMeasures: newKeys, rangeMarks: marked } : {};
  }

  /** One slice (the newest days) of the oldest range mark; -1 when there is none. */
  async expandOnce(tx: Tx, tenantId: string): Promise<number> {
    const [r] = await tx.$queryRaw<
      { id: bigint; user_id: string | null; from_day: string; to_day: string; only_stored: boolean }[]
    >`
      SELECT id, user_id::text, from_day::text, to_day::text, only_stored FROM kpi_range_marks
       ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!r) return -1;
    const [c] = r.user_id
      ? [{ n: 1n }]
      : await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM users WHERE tenant_id = ${tenantId}::uuid`;
    const k = Math.max(1, Math.floor(this.ranges.chunk / Math.max(1, Number(c?.n ?? 1))));
    const to = r.to_day;
    const lo = addDays(to, 1 - k) > r.from_day ? addDays(to, 1 - k) : r.from_day;
    // only_stored: the stored LIVE days of the range, for one person as for everybody (B3c security check L2)
    const who = r.user_id
      ? r.only_stored
        ? Prisma.sql`SELECT f.user_id, f.date FROM kpi_daily_facts f
                      WHERE f.tenant_id = ${tenantId}::uuid AND f.user_id = ${r.user_id}::uuid AND f.edition = 'LIVE'
                        AND f.date BETWEEN ${lo}::date AND ${to}::date`
        : Prisma.sql`SELECT ${r.user_id}::uuid AS user_id, d::date AS date
                       FROM generate_series(${lo}::date, ${to}::date, INTERVAL '1 day') d`
      : r.only_stored
        ? Prisma.sql`SELECT f.user_id, f.date FROM kpi_daily_facts f
                      WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE' AND f.date BETWEEN ${lo}::date AND ${to}::date`
        : Prisma.sql`SELECT u.id AS user_id, d::date AS date FROM users u
                      CROSS JOIN generate_series(${lo}::date, ${to}::date, INTERVAL '1 day') d
                      WHERE u.tenant_id = ${tenantId}::uuid`;
    const n = await tx.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${tenantId}::uuid, w.user_id, w.date, ${`range:${r.id.toString()}`} FROM (${who}) w`;
    if (lo <= r.from_day) await tx.$executeRaw`DELETE FROM kpi_range_marks WHERE id = ${r.id}`;
    else await tx.$executeRaw`UPDATE kpi_range_marks SET to_day = ${addDays(lo, -1)}::date WHERE id = ${r.id}`;
    return n;
  }

  /**
   * On demand (a request for a few people): their marked days are calculated first, within FACTS.requestLockWaitMs for
   * the locks; otherwise the stored values stay and `asOf` is the oldest open mark of these people.
   */
  async refresh(tenantId: string, userIds: string[], today: IsoDay): Promise<RefreshResult> {
    const ids = sortIds(userIds);
    if (!ids.length) return { fresh: true };
    const asOf = async (): Promise<RefreshResult> => {
      const [r] = await this.prisma.withTenant(
        tenantId,
        (tx) => tx.$queryRaw<{ at: Date | null }[]>`
          SELECT LEAST(
                   (SELECT min(marked_at) FROM kpi_dirty_marks WHERE user_id = ANY(${ids}::uuid[])),
                   (SELECT min(created_at) FROM kpi_range_marks
                     WHERE user_id IS NULL OR user_id = ANY(${ids}::uuid[]))) AS at`,
      );
      return { fresh: false, asOf: r?.at ?? null };
    };
    // review should / B3c comparison + security audit S2: a request calculates at most FACTS.requestMaxDays marked
    // PERSON-DAYS (distinct user and date, not mark rows: marks are append-only) on at most FACTS.requestMaxDates days;
    // more answer the stored value with asOf and the job does them. Counted before the locks (cheap answer) and again
    // after them (marks may have arrived while the request waited).
    const small = async (tx: Tx) => {
      const [c] = await tx.$queryRaw<{ rows: number; pairs: number; dates: number }[]>`
        SELECT count(*)::int AS rows, count(DISTINCT (user_id, date))::int AS pairs, count(DISTINCT date)::int AS dates
          FROM (SELECT user_id, date FROM kpi_dirty_marks
                 WHERE tenant_id = ${tenantId}::uuid AND user_id = ANY(${ids}::uuid[]) AND reason NOT LIKE 'failed:%'
                 LIMIT ${FACTS.requestMaxMarkRows}) x`;
      return (
        !!c && c.rows < FACTS.requestMaxMarkRows && c.pairs <= FACTS.requestMaxDays && c.dates <= FACTS.requestMaxDates
      );
    };
    try {
      const done = await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          if (!(await small(tx))) return false;
          await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${FACTS.requestLockWaitMs}ms`}, true)`;
          await this.lockPeople(tx, tenantId, ids);
          await tx.$executeRaw`SELECT set_config('lock_timeout', '0', true)`;
          if (!(await small(tx))) return false;
          const marked = await tx.$queryRaw<Gone[]>`
            DELETE FROM kpi_dirty_marks WHERE user_id = ANY(${ids}::uuid[]) AND reason NOT LIKE 'failed:%'
            RETURNING user_id::text, date::text, reason`;
          if (marked.length) {
            await this.requeueLate(tx, tenantId, today, marked);
            const seen = new Map(marked.map((r) => [`${r.user_id}|${r.date}`, r]));
            const pairs = {
              userIds: [...seen.values()].map((r) => r.user_id),
              days: [...seen.values()].map((r) => r.date),
            };
            await this.write(tx, await this.context(tx, tenantId, today), pairs);
            // the weeks and months of these days, as the job does (§2.6 "Older periods")
            await this.markPeriods(tx, tenantId, today, pairs.days);
          }
          // B3c security audit S3: not fresh while work of these people waits that a request does not do — a range
          // mark not yet expanded (everybody, or one of them) or a set-aside day
          const [w] = await tx.$queryRaw<{ waits: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM kpi_range_marks r
                            WHERE r.tenant_id = ${tenantId}::uuid AND (r.user_id IS NULL OR r.user_id = ANY(${ids}::uuid[])))
                OR EXISTS (SELECT 1 FROM kpi_dirty_marks m
                            WHERE m.tenant_id = ${tenantId}::uuid AND m.user_id = ANY(${ids}::uuid[])
                              AND m.reason LIKE 'failed:%') AS waits`;
          return !w?.waits;
        },
        { timeoutMs: FACTS.requestTimeoutMs },
      );
      return done ? { fresh: true } : await asOf();
    } catch (e) {
      // the locks did not come in time, or the transaction ran out of time (rolled back: the marks are still there)
      if (!isLockTimeout(e) && !isOverTime(e)) throw e;
      return asOf();
    }
  }

  /**
   * KpiMarks.range (§2.6): a date range for some people (or everybody), from services whose change has no trigger
   * (calendars, holidays, policies, roles, masters). In the caller's transaction.
   */
  async markRange(
    tx: Tx,
    tenantId: string,
    users: string[] | 'ALL',
    from: IsoDay,
    to: IsoDay,
    reason: string,
  ): Promise<number> {
    if (to < from) return 0;
    const who =
      users === 'ALL'
        ? Prisma.sql`SELECT u.id FROM users u WHERE u.tenant_id = ${tenantId}::uuid`
        : Prisma.sql`SELECT unnest(${sortIds(users)}::uuid[]) AS id`;
    return tx.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT ${tenantId}::uuid, w.id, d::date, ${reason}
        FROM (${who}) w CROSS JOIN generate_series(${from}::date, ${to}::date, INTERVAL '1 day') d`;
  }

  // ───────────────────────────── rollover, partitions ─────────────────────────────

  /** Step `rollover` (00:10 organization time, once a day): yesterday and today for everybody. */
  async rollover(inTx: StepTx, tenantId: string, day: IsoDay, hhmm: string): Promise<Record<string, number>> {
    if (hhmm < FACTS.rolloverAt) return {};
    const marked = await inTx(async (tx) => {
      const [s] = await tx.$queryRaw<{ rollover_day: string | null }[]>`
        INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
        ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
        RETURNING rollover_day::text`;
      if (s?.rollover_day && s.rollover_day >= day) return 0;
      // §2.6 (v2.2): it catches up every day from the last day it ran for (at least yesterday) to today
      const floor = addDays(day, -FACTS.rolloverCatchUpDays);
      const ran = s?.rollover_day && s.rollover_day < addDays(day, -1) ? s.rollover_day : addDays(day, -1);
      const from = ran < floor ? floor : ran;
      const n = await this.markRange(tx, tenantId, 'ALL', addDays(day, -1), day, 'rollover');
      // review S1: the person-days set aside are given back — B3d code review M1: each when its wait is over (1, 2, 4 …
      // days after its last try), as a range mark of its own kind (after the fresh marks, recognisable)
      await tx.$executeRaw`
        WITH d AS (DELETE FROM kpi_dirty_marks m WHERE m.tenant_id = ${tenantId}::uuid AND m.reason LIKE 'failed:%'
                      AND NOT EXISTS (SELECT 1 FROM kpi_set_aside_days s
                                       WHERE s.tenant_id = m.tenant_id AND s.user_id = m.user_id AND s.date = m.date
                                         AND s.retry_on > ${day}::date)
                    RETURNING user_id, date, reason)
        INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
        SELECT ${tenantId}::uuid, user_id, date,
               ${RETRY} || regexp_replace(substr(reason, ${SET_ASIDE.length + 1}), '^range:(retry:)?', '') FROM d`;
      // older days through a range mark (short transactions)
      if (from < addDays(day, -1))
        await tx.$executeRaw`
          INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
          VALUES (${tenantId}::uuid, NULL, ${from}::date, ${addDays(day, -2)}::date, false, 'rollover')`;
      await tx.$executeRaw`
        UPDATE kpi_fact_state SET rollover_day = ${day}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid`;
      return n;
    });
    if (marked) logger.info({ tenantId, day, marked }, 'insights.facts rollover marked yesterday and today');
    return { rolloverMarks: marked };
  }

  /**
   * Step `today` (every 15 minutes, §2.4 / §2.6 v2.3): marks today for the people whose figures of today change with
   * time alone — whoever has positions today (distance and tracked minutes), is checked in or checked out since the
   * last run (expected minutes), or has an open task whose `due_at` passed since the last run (`kpi_fact_state.today_at`).
   * The `marks` step of the same run calculates them. Nothing here is deleted and the positions are read anew each
   * time, so a batch that commits while today is calculated is in the next run; a batch of a day that is no longer
   * today carries its own mark (trigger on tracking_batches), and the night summary (01:30) reads after every upload
   * transaction begun before midnight has ended.
   */
  async today(inTx: StepTx, tenantId: string, day: IsoDay, now: Date): Promise<Record<string, number>> {
    const marked = await inTx(async (tx) => {
      const [t] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = ${tenantId}::uuid`;
      const start = startOfDayIn(day, t?.timezone ?? 'UTC');
      const [s] = await tx.$queryRaw<{ prev: Date | null }[]>`
        INSERT INTO kpi_fact_state AS k (tenant_id, today_at) VALUES (${tenantId}::uuid, ${now})
        ON CONFLICT (tenant_id) DO UPDATE SET today_at = EXCLUDED.today_at, updated_at = now()
        RETURNING (SELECT today_at FROM kpi_fact_state o WHERE o.tenant_id = k.tenant_id) AS prev`;
      const from = s?.prev && s.prev > start ? s.prev : start;
      return tx.$executeRaw`
        INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
        SELECT ${tenantId}::uuid, w.user_id, ${day}::date, 'today' FROM (
          SELECT l.user_id FROM location_latest l
           WHERE l.tenant_id = ${tenantId}::uuid AND l.recorded_at >= ${start}
          UNION
          SELECT a.user_id FROM attendance_days a
           WHERE a.tenant_id = ${tenantId}::uuid AND a.date = ${day}::date AND a.check_in_at IS NOT NULL
             AND (a.check_out_at IS NULL OR a.check_out_at >= ${from})
          UNION
          SELECT k.assignee_user_id FROM tasks k
           WHERE k.tenant_id = ${tenantId}::uuid AND k.closed_at IS NULL AND k.deleted_at IS NULL
             AND k.due_at > ${from} AND k.due_at <= ${now}) w`;
    });
    return { todayMarks: marked };
  }

  /** Step `partitions`: monthly partitions of kpi_daily_facts ahead of today. */
  async partitions(inTx: StepTx, day: IsoDay): Promise<Record<string, number>> {
    const [r] = await inTx(
      (tx) => tx.$queryRaw<{ n: number }[]>`
        SELECT ensure_kpi_fact_partitions(${day}::date, ${FACTS.partitionsAhead + 1}::int) AS n`,
    );
    return { factPartitions: Number(r?.n ?? 0) };
  }
}
