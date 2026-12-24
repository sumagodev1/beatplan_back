import { AttendanceFacts } from './sources/attendance-facts.js';
import { writeWorkSql } from './sources/work-sql.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { logger } from '../../common/logging/logger.js';
import { Prisma } from '../../generated/prisma/client.js';
import { InsightsFactsJob } from '../../jobs/insights-jobs.js';
import type { StepTx } from '../../jobs/tenant-steps.job.js';
import { livePlanKeys } from '../../planning/kpi-engine.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { dynMeasuresOf } from '../kpi/definitions.js';
import { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';
import { type FactContext, writeFactsSql } from './facts-sql.js';
import { PeriodFactsService } from './period-facts.service.js';

/**
 * Daily facts (PHASE11_CONTRACT §2.6, B3b). Three programs write them — the job, a request on demand and (B4b) the
 * week closure — and each takes its locks BEFORE it deletes marks and reads sources (READ COMMITTED, so the statements
 * after the lock see everything committed before it): job and request the organization lock SHARED, then one lock per
 * person in id order; the closure the organization lock EXCLUSIVE. Every transaction is short (§2.6 "short write
 * transactions"): the job works in chunks whose size follows the measured time (goal ≤ 1 s).
 */
export const FACTS = {
  /** person-days of the first chunk; afterwards the chunk follows the measured time */
  firstChunk: 500,
  minChunk: 20,
  maxChunk: 5_000,
  /** goal of one chunk's transaction */
  chunkGoalMs: 1_000,
  /** one run of the `marks` step stops after this (the next run continues; marks keep the work) */
  runBudgetMs: 60_000,
  /** a request waits this long for its locks, then answers the stored value (`asOf`) */
  requestLockWaitMs: 2_000,
  /** organization time of the rollover step (yesterday and today for everybody) */
  rolloverAt: '00:10',
  /** months of partitions kept ahead of today */
  partitionsAhead: 3,
} as const;

/** Advisory lock keys (one namespace per organization; persons inside it). */
const orgKey = (tenantId: string) => Prisma.sql`hashtextextended(${`kpi-facts:${tenantId}`}, 0)`;
const sortIds = (ids: Iterable<string>) => [...new Set(ids)].map((x) => x.toLowerCase()).sort();

export type FactPairs = { userIds: string[]; days: IsoDay[] };
export type RefreshResult = { fresh: true } | { fresh: false; asOf: Date | null };

/** PostgreSQL lock_not_available (55P03): the lock was not granted within lock_timeout. */
export function isLockTimeout(e: unknown): boolean {
  const x = e as { code?: string; meta?: { code?: string }; message?: string } | null;
  return x?.code === '55P03' || x?.meta?.code === '55P03' || /55P03|lock timeout/i.test(String(x?.message ?? e));
}

/** Next chunk size from the last one and its duration (goal: FACTS.chunkGoalMs). */
export function nextChunk(size: number, ms: number): number {
  const goal = FACTS.chunkGoalMs;
  const next = ms > goal ? Math.floor((size * goal) / ms / 1.2) : ms < goal / 2 ? Math.ceil(size * 1.5) : size;
  return Math.min(FACTS.maxChunk, Math.max(FACTS.minChunk, next));
}

@Injectable()
export class FactsService implements OnModuleInit {
  /** chunk size per organization (in memory: a restart begins with FACTS.firstChunk again) */
  private readonly chunk = new Map<string, number>();
  /** longest transaction of each step since start (perf test, §13.B3b) */
  readonly longestTxMs = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly job: InsightsFactsJob,
    private readonly kpis: KpiDefinitionsService,
    private readonly periods: PeriodFactsService,
    private readonly attendance: AttendanceFacts,
  ) {}

  onModuleInit(): void {
    this.job.addStep({ key: 'partitions', order: 5, runChunked: (inTx, _t, day) => this.partitions(inTx, day) });
    this.job.addStep({
      key: 'rollover',
      order: 10,
      runChunked: (inTx, tenantId, day, hhmm) => this.rollover(inTx, tenantId, day, hhmm),
    });
    this.job.addStep({
      key: 'marks',
      order: 20,
      runChunked: (inTx, tenantId, day) => this.runMarks(inTx, tenantId, day),
    });
    this.job.addStep({
      key: 'period',
      order: 30,
      everyMinutes: 30,
      runChunked: (inTx, tenantId, day, _h, now) =>
        this.periods.run(inTx, tenantId, day, now, (ms) => this.took('period', ms)),
    });
  }

  private took(step: string, ms: number): void {
    if (ms > (this.longestTxMs.get(step) ?? 0)) this.longestTxMs.set(step, ms);
  }

  // ───────────────────────────── context ─────────────────────────────

  /** What a chunk needs besides its pairs (read in the chunk's own transaction). */
  async context(tx: Tx, tenantId: string, today: IsoDay): Promise<FactContext> {
    const [t] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = ${tenantId}::uuid`;
    return {
      tenantId,
      today,
      timezone: t?.timezone ?? 'UTC',
      liveKeys: await livePlanKeys(tx),
      dynKeys: dynMeasuresOf(await this.kpis.load(tx)),
    };
  }

  /** Writes the LIVE facts of these (person, day) pairs from the sources (caller holds the locks). */
  async write(tx: Tx, c: FactContext, pairs: FactPairs): Promise<number> {
    if (!pairs.userIds.length) return 0;
    const n = await tx.$executeRaw(writeFactsSql(c, pairs.userIds, pairs.days));
    // B3c: the other sources into the rows just written (same transaction)
    await tx.$executeRaw(writeWorkSql(c, pairs.userIds, pairs.days));
    await this.attendance.write(tx, c, pairs.userIds, pairs.days);
    return n;
  }

  // ───────────────────────────── locks ─────────────────────────────

  /** Job and request: the organization SHARED, then each person in id order (deadlock-free between them). */
  async lockPeople(tx: Tx, tenantId: string, userIds: string[]): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${orgKey(tenantId)})`;
    const ids = sortIds(userIds);
    if (ids.length)
      await tx.$executeRaw`SELECT count(pg_advisory_xact_lock(hashtextextended('kpi-facts:' || ${tenantId} || ':' || u::text, 0)))
                           FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS x(u, n)`;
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
  async chunkOnce(tx: Tx, tenantId: string, today: IsoDay, limit: number): Promise<number> {
    const picked = await tx.$queryRaw<{ user_id: string; date: string }[]>`
      SELECT user_id::text, date::text FROM kpi_dirty_marks GROUP BY user_id, date ORDER BY min(id) LIMIT ${limit}`;
    if (!picked.length) return 0;
    await this.lockPeople(
      tx,
      tenantId,
      picked.map((r) => r.user_id),
    );
    const pairs = { userIds: picked.map((r) => r.user_id), days: picked.map((r) => r.date) };
    await tx.$executeRaw`
      DELETE FROM kpi_dirty_marks m USING unnest(${pairs.userIds}::uuid[], ${pairs.days}::date[]) AS x(user_id, date)
       WHERE m.user_id = x.user_id AND m.date = x.date`;
    await this.write(tx, await this.context(tx, tenantId, today), pairs);
    return picked.length;
  }

  /** Step `marks`: chunks until no mark is left or the run budget is spent; no transaction outlives its chunk. */
  async runMarks(inTx: StepTx, tenantId: string, today: IsoDay): Promise<Record<string, number>> {
    const started = Date.now();
    let days = 0;
    let chunks = 0;
    for (;;) {
      const size = this.chunk.get(tenantId) ?? FACTS.firstChunk;
      const t0 = Date.now();
      const n = await inTx((tx) => this.chunkOnce(tx, tenantId, today, size));
      const ms = Date.now() - t0;
      if (!n) break;
      this.took('marks', ms);
      this.chunk.set(tenantId, nextChunk(size, ms));
      days += n;
      chunks++;
      if (Date.now() - started > FACTS.runBudgetMs) break;
    }
    return { factDays: days, factChunks: chunks };
  }

  /**
   * On demand (a request for a few people): their marked days are calculated first, within FACTS.requestLockWaitMs for
   * the locks; otherwise the stored values stay and `asOf` is the oldest open mark of these people.
   */
  async refresh(tenantId: string, userIds: string[], today: IsoDay): Promise<RefreshResult> {
    const ids = sortIds(userIds);
    if (!ids.length) return { fresh: true };
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${FACTS.requestLockWaitMs}ms`}, true)`;
        await this.lockPeople(tx, tenantId, ids);
        await tx.$executeRaw`SELECT set_config('lock_timeout', '0', true)`;
        const marked = await tx.$queryRaw<{ user_id: string; date: string }[]>`
          DELETE FROM kpi_dirty_marks WHERE user_id = ANY(${ids}::uuid[]) RETURNING user_id::text, date::text`;
        if (!marked.length) return;
        const seen = new Map(marked.map((r) => [`${r.user_id}|${r.date}`, r]));
        const pairs = {
          userIds: [...seen.values()].map((r) => r.user_id),
          days: [...seen.values()].map((r) => r.date),
        };
        await this.write(tx, await this.context(tx, tenantId, today), pairs);
      });
      return { fresh: true };
    } catch (e) {
      if (!isLockTimeout(e)) throw e;
      const [r] = await this.prisma.withTenant(
        tenantId,
        (tx) => tx.$queryRaw<{ at: Date | null }[]>`
          SELECT min(marked_at) AS at FROM kpi_dirty_marks WHERE user_id = ANY(${ids}::uuid[])`,
      );
      return { fresh: false, asOf: r?.at ?? null };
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
      const n = await this.markRange(tx, tenantId, 'ALL', addDays(day, -1), day, 'rollover');
      await tx.$executeRaw`
        UPDATE kpi_fact_state SET rollover_day = ${day}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid`;
      return n;
    });
    if (marked) logger.info({ tenantId, day, marked }, 'insights.facts rollover marked yesterday and today');
    return { rolloverMarks: marked };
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
