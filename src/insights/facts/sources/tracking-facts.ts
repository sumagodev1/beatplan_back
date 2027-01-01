import { Injectable } from '@nestjs/common';
import type { IsoDay } from '../../../common/dates.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { type ComplianceRule, complianceMany, complianceRuleOf } from '../../../tracking/compliance.js';
import { storeGaps } from '../../../tracking/gaps.js';
import { TrackingAdminService } from '../../../tracking/tracking-admin.service.js';
import { type RetentionCuts, retentionCuts, type TrackPolicy } from '../../../tracking/tracking-policy.js';
import { TrackingService } from '../../../tracking/tracking.service.js';
import { type FactContext, emptiedBeforeSql } from '../facts-sql.js';

type Pair = { user_id: string; date: string };
/** A person-day whose gaps could not be calculated */
export type FailedDay = Pair & { error: unknown };
const group = (pairs: Pair[]) => {
  const by = new Map<string, string[]>();
  for (const p of pairs) by.set(p.date, [...(by.get(p.date) ?? []), p.user_id]);
  return by;
};

/** The daily summary `l` and the raw positions `raw` of the person and day of the fact `f` … */
const positionsOf = (c: Pick<FactContext, 'timezone'>) => Prisma.sql`
        LEFT JOIN location_daily_summaries l ON l.tenant_id = f.tenant_id AND l.user_id = f.user_id AND l.date = f.date
        -- the positions of the day's window in the organization's zone now, as the summary reads them (tracksOf;
        -- recorded_on is the day in the zone of the upload: after a change of the zone it differs, B3c security L1)
        -- bounds as finished columns (OFFSET 0): only so they go into the index of the positions, see gapsSql
        CROSS JOIN LATERAL (SELECT f.date - 1 AS d0, f.date + 1 AS d1, (f.date::timestamp AT TIME ZONE ${c.timezone}) AS t0,
                                   ((f.date + 1)::timestamp AT TIME ZONE ${c.timezone}) AS t1 OFFSET 0) b
        CROSS JOIN LATERAL (SELECT count(*)::int AS n,
                                   count(*) FILTER (WHERE s.received_at <= l.computed_at)::int AS known
                             FROM location_samples s
                             WHERE s.tenant_id = f.tenant_id AND s.user_id = f.user_id
                               AND s.recorded_on BETWEEN b.d0 AND b.d1 AND s.recorded_at >= b.t0 AND s.recorded_at < b.t1) raw`;
/** … and whether some of them were deleted: the day can't be calculated again (see `write`). */
const LOST = Prisma.sql`(l.raw_deleted_at IS NOT NULL OR raw.known < COALESCE(l.samples, 0)
  OR (raw.n = 0 AND f.tracked_minutes > 0))`;

/** What failed in `work` is undone, and only that: the transaction, its locks and its settings go on. */
async function underSavepoint<T>(tx: Tx, work: () => Promise<T>): Promise<{ value: T } | { error: unknown }> {
  await tx.$executeRaw`SAVEPOINT gap_days`;
  try {
    const value = await work();
    await tx.$executeRaw`RELEASE SAVEPOINT gap_days`;
    return { value };
  } catch (error) {
    // on a lost connection this fails too, and with it the transaction
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT gap_days`;
    await tx.$executeRaw`RELEASE SAVEPOINT gap_days`;
    return { error };
  }
}

/**
 * GPS figures of the daily facts (PHASE11 §2.4, §2.6 v2.3): `expected_minutes`, `tracked_minutes` with the stored
 * `tracking_rule`, the gaps of past days (`tracking_gaps`, P11-C89), today's `distance_km` from the raw positions, and late summaries made again before the fact.
 */
@Injectable()
export class TrackingFacts {
  constructor(
    private readonly admin: TrackingAdminService,
    private readonly tracking: TrackingService,
  ) {}

  /**
   * The first days whose raw positions (`rawFrom`) and daily summaries (`summaryFrom`) the retention job keeps — the
   * same function as the job's (`retentionCuts`), never a second number.
   */
  async cuts(tx: Tx, c: Pick<FactContext, 'tenantId' | 'today'>): Promise<RetentionCuts> {
    return retentionCuts(c.today, await this.admin.orgPolicy(tx, c.tenantId));
  }

  /**
   * Late positions: the past (person, day) pairs that a batch asked to summarise again (`location_summary_dirty`) get
   * their summary first; the marks this writes for the same pairs are not needed (the fact follows in this chunk).
   */
  async summarizeLate(tx: Tx, c: FactContext, userIds: string[], days: IsoDay[]): Promise<number> {
    const due = await tx.$queryRaw<Pair[]>`
      SELECT d.user_id::text, d.date::text FROM location_summary_dirty d
        JOIN unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date) ON x.user_id = d.user_id AND x.date = d.date
       WHERE d.date < ${c.today}::date`;
    if (!due.length) return 0;
    let n = 0;
    for (const [day, ids] of group(due)) n += await this.admin.summarizeIn(tx, c.tenantId, c.timezone, day, ids);
    await tx.$executeRaw`
      DELETE FROM kpi_dirty_marks m USING unnest(${due.map((d) => d.user_id)}::uuid[], ${due.map((d) => d.date)}::date[])
             AS x(user_id, date)
       WHERE m.reason = 'location_daily_summaries' AND m.user_id = x.user_id AND m.date = x.date`;
    return n;
  }

  /**
   * Minutes of every pair up to today whose raw positions are kept; the rule stored with a past day is used again
   * (a later policy change does not alter it); a day older than the raw positions keeps its stored values, and a day
   * before the one up to which retention emptied them stays without ({@link emptiedBeforeSql}). So does a
   * past day that has lost raw positions to retention although it is inside the current raw cut (the period was made
   * shorter, the job ran, then longer again; or part of a day): its daily summary marked final by retention
   * (`raw_deleted_at`, P11-B74), or — for a summary from before that column — fewer left of the positions it counted
   * (received up to its computed_at; late ones do not make up for them, see `summarizeIn`), or
   * none at all while stored tracked minutes exist (B3c security audit S4). Today: the distance from the raw positions
   * with the summary's filter.
   */
  async write(tx: Tx, c: FactContext, userIds: string[], days: IsoDay[], rawCut: IsoDay): Promise<void> {
    const all = await tx.$queryRaw<(Pair & { rule: ComplianceRule | null; lost: boolean })[]>`
      SELECT f.user_id::text, f.date::text, f.tracking_rule AS rule,
             f.date < ${c.today}::date AND ${LOST} AS lost
        FROM kpi_daily_facts f
        JOIN unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date) ON x.user_id = f.user_id AND x.date = f.date
        ${positionsOf(c)}
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.edition = 'LIVE'
         AND f.date <= ${c.today}::date AND f.date >= ${rawCut}::date AND f.date >= ${emptiedBeforeSql(c.tenantId)}`;
    const rows = all.filter((r) => !r.lost);
    if (!rows.length) return;
    const need = [...new Set(rows.filter((r) => !r.rule || r.date === c.today).map((r) => r.user_id))];
    const policies: Map<string, TrackPolicy> = need.length
      ? await this.tracking.policiesOf(tx, c.tenantId, need)
      : new Map<string, TrackPolicy>();
    const fresh = rows.filter((r) => !r.rule || r.date === c.today);
    const closed = await this.tracking.closedMornings(
      tx,
      fresh.map((r) => ({ userId: r.user_id, day: r.date, p: policies.get(r.user_id)! })),
    );
    const inputs = rows.map((r) => ({
      userId: r.user_id,
      day: r.date,
      rule:
        r.rule && r.date < c.today
          ? r.rule
          : complianceRuleOf(policies.get(r.user_id)!, closed.get(`${r.user_id}|${r.date}`)),
    }));
    const m = await complianceMany(tx, c.timezone, c.today, c.now, inputs);
    const todayIds = rows.filter((r) => r.date === c.today).map((r) => r.user_id);
    const km: Map<string, { f: { distanceKm: number } }> = todayIds.length
      ? await this.admin.tracksOf(tx, c.tenantId, c.timezone, c.today, todayIds)
      : new Map<string, { f: { distanceKm: number } }>();
    const u: string[] = [];
    const d: string[] = [];
    const ex: number[] = [];
    const tr: number[] = [];
    const rule: string[] = [];
    const dist: (number | null)[] = [];
    for (const i of inputs) {
      const x = m.get(`${i.userId}|${i.day}`) ?? { expected: 0, tracked: 0 };
      u.push(i.userId);
      d.push(i.day);
      ex.push(x.expected);
      tr.push(x.tracked);
      rule.push(JSON.stringify(i.rule));
      dist.push(i.day === c.today ? Math.round((km.get(i.userId)?.f.distanceKm ?? 0) * 1000) / 1000 : null);
    }
    await tx.$executeRaw`
      UPDATE kpi_daily_facts f
         SET expected_minutes = x.ex, tracked_minutes = x.tr, tracking_rule = x.rule::jsonb,
             distance_km = COALESCE(x.km, f.distance_km)
        FROM unnest(${u}::uuid[], ${d}::date[], ${ex}::int[], ${tr}::int[], ${rule}::text[], ${dist}::numeric[])
             AS x(user_id, date, ex, tr, rule, km)
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'
         AND f.date >= ${emptiedBeforeSql(c.tenantId)}`;
    await storeGaps(tx, c, u, d);
  }

  /**
   * P11-C89: the gaps of up to `size` past days that have none yet although their positions are kept, newest day first:
   * the days from before the column. A day that has lost positions gets JSON null, so it isn't asked for again. The index
   * of these days is the progress: a stop goes on where it was. The people are locked until the transaction ends, and a
   * check-in of theirs waits for it, so no further `slice` of days is begun after `holdMs`; the rest is of the next
   * transaction. A day that can't be calculated is left out, so it never blocks the others: it comes back in `failed`,
   * and `but` are those that failed in this run already. Returns how many days it filled, and whether any can be left.
   */
  async fillGaps(
    tx: Tx,
    c: FactContext,
    o: { chunk: number; slice: number; holdMs: number },
    lock: (users: string[]) => Promise<void>,
    but: readonly Pair[] = [],
  ): Promise<{ filled: number; more: boolean; failed: FailedDay[] }> {
    const { rawFrom } = await this.cuts(tx, c);
    const failed: FailedDay[] = [];
    const due = await tx.$queryRaw<Pair[]>`
      SELECT f.user_id::text, f.date::text FROM kpi_daily_facts f
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.edition = 'LIVE' AND f.tracking_gaps IS NULL
         AND f.expected_minutes > 0 AND f.date >= ${rawFrom}::date AND f.date < ${c.today}::date
         AND f.date >= ${emptiedBeforeSql(c.tenantId)}
         AND NOT EXISTS (SELECT 1 FROM unnest(${but.map((d) => d.user_id)}::uuid[], ${but.map((d) => d.date)}::date[])
                                         AS x(user_id, date) WHERE x.user_id = f.user_id AND x.date = f.date)
       ORDER BY f.date DESC, f.user_id LIMIT ${o.chunk}`;
    if (!due.length) return { filled: 0, more: false, failed };
    const since = performance.now();
    await lock([...new Set(due.map((d) => d.user_id))]);
    let filled = 0;
    // the days in statements of `slice`; those of a statement that failed come again one by one
    const lists: Pair[][] = [];
    for (let i = 0; i < due.length; i += o.slice) lists.push(due.slice(i, i + o.slice));
    let list: Pair[] | undefined;
    // a statement that failed has stored nothing: the first day after it still belongs to this transaction
    let began = false;
    while ((!began || performance.now() - since < o.holdMs) && (list = lists.shift())) {
      const days = list;
      const r = await underSavepoint(tx, () => this.fillDays(tx, c, days));
      if ('value' in r) filled += r.value;
      else if (days.length > 1) lists.unshift(...days.map((d) => [d]));
      else failed.push({ ...days[0]!, error: r.error });
      began ||= 'value' in r || days.length === 1;
    }
    return { filled, more: lists.length > 0 || due.length === o.chunk, failed };
  }

  /** The gaps of these person-days, whose people are locked; how many of them had none (others were first with the rest). */
  private async fillDays(tx: Tx, c: FactContext, due: Pair[]): Promise<number> {
    const lost = await tx.$queryRaw<(Pair & { lost: boolean })[]>`
      SELECT f.user_id::text, f.date::text, ${LOST} AS lost
        FROM kpi_daily_facts f
        JOIN unnest(${due.map((d) => d.user_id)}::uuid[], ${due.map((d) => d.date)}::date[]) AS x(user_id, date)
          ON x.user_id = f.user_id AND x.date = f.date
        ${positionsOf(c)}
       WHERE f.tenant_id = ${c.tenantId}::uuid AND f.edition = 'LIVE' AND f.tracking_gaps IS NULL`;
    const of = (gone: boolean) => {
      const list = lost.filter((x) => x.lost === gone);
      return [list.map((x) => x.user_id), list.map((x) => x.date)] as const;
    };
    const [kept, days] = of(false);
    if (kept.length) await storeGaps(tx, c, kept, days);
    const [gone, on] = of(true);
    if (gone.length)
      await tx.$executeRaw`
        UPDATE kpi_daily_facts f SET tracking_gaps = 'null'::jsonb
          FROM unnest(${gone}::uuid[], ${on}::date[]) AS x(user_id, date)
         WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'`;
    return lost.length;
  }
}
