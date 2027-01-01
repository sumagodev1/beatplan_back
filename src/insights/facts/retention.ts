import { Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays, addMonths, daysBetween, type IsoDay, todayIn } from '../../common/dates.js';
import { logger } from '../../common/logging/logger.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import { InsightsFactsJob } from '../../jobs/insights-jobs.js';
import type { StepRound, StepTx } from '../../jobs/tenant-steps.job.js';
import { PolicyService } from '../../policy/policy.service.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { retentionCuts } from '../../tracking/tracking-policy.js';
import { PERM } from '../../rbac/permission-keys.js';
import { measureOf, ownMeasures, readFormula } from '../kpi/catalogue.js';
import { type ClosureRow, GPS_MEASURES, nodeMonths, type PersonDay } from './node-months.js';

/** Technical limits of the retention step (§2.6), not organization policy. */
export const RETENTION = {
  /** organization time from which the night's retention runs (once per organization day) */
  at: '02:00',
  /** one run stops after this; the next run goes on */
  budgetMs: 60_000,
  /** daily fact rows one purge transaction deletes at most */
  purgeChunk: 20_000,
  /** snapshot rows one transaction empties at most */
  snapshotChunk: 5_000,
  /** people with figures a node needs in a month for its sums to be kept (§2.6, P11-C29) */
  nodePeople: 5,
  /** a rest of 1 … this many people hides a measure of a node month (§2.6 v2.5, P11-C57) */
  smallRest: 4,
  /**
   * Parts 2–5 (emptying GPS figures, deleting facts and partitions) run: the figures read `kpi_node_months`, and the
   * months that are still whole are written once more before (P11-C62). With `false` only part 1 runs (P11-B73).
   */
  deletes: true,
  /**
   * B3d security review S2: nights the step waits for node sums it cannot make yet (backfill not done, a person-day set
   * aside, an error while writing them or while reading the KPI definitions); then the deletion period wins and the
   * month is deleted without node sums (logged, `nodeMonthsSkipped`). The nights count only with `deletes` on (second
   * review S1): without deletion nothing is lost by waiting.
   */
  waitDays: 7,
} as const;

const POLICY_PATH = 'insights.factsRetentionMonths';

/** First day of the month that is `n` months before the month of `day`, and `day` minus `n` months. */
/** `n` months before `day`, at the end of a shorter month its last day (as PostgreSQL: 31 March − 13 months = 28 February). */
export function monthsBefore(day: IsoDay, n: number): IsoDay {
  return addMonths(day, -n);
}
const monthOf = (day: IsoDay): IsoDay => `${day.slice(0, 7)}-01`;
const nextMonth = (m: IsoDay): IsoDay => monthsBefore(m, -1);
/** The first month of which no day lies before `emptied`. */
export const firstWhole = (emptied: IsoDay): IsoDay =>
  emptied === monthOf(emptied) ? emptied : nextMonth(monthOf(emptied));

/**
 * First day whose facts the organization keeps (`insights.factsRetentionMonths`). Null = the field is off or no number:
 * nothing is deleted; never below the field's own minimum.
 */
export function factsCutOf(today: IsoDay, p: Awaited<ReturnType<PolicyService['orgEffectiveIn']>>): IsoDay | null {
  const def = p.field(POLICY_PATH);
  const kept = Number(p.effective.insights?.factsRetentionMonths);
  return def && Number.isFinite(kept) ? monthsBefore(today, Math.max(kept, def.minValue ?? kept)) : null;
}

/**
 * KPI codes of which any version (or the current definition) uses a GPS measure, directly or through a component of a
 * score (§2.7 v2.5): asked from the catalogue, no list of codes. A GPS measure is one whose source needs
 * `gps.timeline.view`.
 */
export function gpsKpiCodes(defs: readonly { code: string; definition: unknown }[]): string[] {
  const gps = (k: string) => measureOf(k)?.requires === PERM.gpsTimelineView;
  const formulas = defs.map((d) => ({ code: d.code, f: readFormula(d.definition) }));
  const out = new Set<string>();
  for (const { code, f } of formulas) if (f && f.kind !== 'COMPOSITE' && ownMeasures(f).some(gps)) out.add(code);
  for (let grew = true; grew;) {
    grew = false;
    for (const { code, f } of formulas)
      if (!out.has(code) && f?.kind === 'COMPOSITE' && Object.keys(f.components ?? {}).some((c) => out.has(c))) {
        out.add(code);
        grew = true;
      }
  }
  return [...out].sort();
}

/**
 * Step `retention` of `insights.facts` (PHASE11_CONTRACT §2.6, §2.7 v2.5, B3d), marked `retention: true` (P11-K56): it
 * runs for every organization, whatever its status, modules and subscription, and it only deletes or empties what a
 * promised period is over for — it never calculates a figure again. Once per organization night, from
 * {@link RETENTION.at}:
 *   1. the GPS sums of every whole month that is about to lose days, per reporting node that stood still all month,
 *      without a person, into `kpi_node_months` (§2.6 v2.5, {@link nodeMonths});
 *   2. `distance_km`, `expected_minutes`, `tracked_minutes`, `tracking_rule` and `tracking_gaps` of the LIVE days before
 *      `gps.summaryRetentionMonths` set to NULL (never 0; CLOSED rows never hold them);
 *   3. `actual_value`, `gap` and `achievement_pct` of the GPS KPI codes in `kpi_snapshots` of periods that ended before
 *      that cut set to NULL (people and nodes, frozen or not); a guard on the table keeps them NULL for every writer;
 *   4. every fact of the days before `insights.factsRetentionMonths` deleted (daily facts and period facts through
 *      their purge functions, node months of older months);
 *   5. the monthly partitions older than the longest time any organization may keep facts (the field's maximum).
 * Parts 2–5 run only with {@link RETENTION.deletes} on. What they delete can't be made again: only figures, never a
 * source record (visits, attendance, orders).
 * Each part works in short transactions; when the budget runs out the next run goes on, and the night counts as done
 * only after the last part. The counts go to the job log; no audit row per value.
 */
/** Every column of the LIVE facts that comes from positions: all of them are emptied together (part 2) */
export const GPS_COLUMNS = [...GPS_MEASURES, 'tracking_rule', 'tracking_gaps'] as const;

/** a day after every real one: the backfill has not begun, so it has filled nothing */
const MAX_DAY = '9999-12-31';

@Injectable()
export class FactsRetention implements OnModuleInit {
  /** a test may narrow them */
  readonly limits: { budgetMs: number; purgeChunk: number; snapshotChunk: number; deletes: boolean } = {
    deletes: RETENTION.deletes,
    budgetMs: RETENTION.budgetMs,
    purgeChunk: RETENTION.purgeChunk,
    snapshotChunk: RETENTION.snapshotChunk,
  };

  constructor(
    private readonly job: InsightsFactsJob,
    private readonly policy: PolicyService,
    private readonly tracking: TrackingAdminService,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'retention',
      // before the backfill in the late pass (third look M1): an organization whose backfill throws after the budget is
      // spent can then never keep the deletion of every organization waiting
      order: 24,
      retention: true,
      // second review: after today's figures of every organization, with the budget of the whole round (the first night
      // of deletion would otherwise take up to the budget per organization before the figures of the next one)
      late: true,
      runChunked: (inTx, tenantId, day, hhmm, now, round) => this.run(inTx, tenantId, day, hhmm, round, now),
    });
  }

  /**
   * `day`: the day of the night. A run started by hand may name a day that has not begun for the organization; every part
   * then works as on its own today. The first night of an organization (`retention_day` is NULL, as after the update that
   * brings the deletion) only notes that today: an update in the daytime deletes nothing within minutes, the next night
   * (from {@link RETENTION.at} of the next organization day) is the first that deletes (P11-B218).
   */
  async run(
    inTx: StepTx,
    tenantId: string,
    day: IsoDay,
    hhmm: string,
    round: StepRound = { startedMs: performance.now() },
    now: Date = new Date(),
  ): Promise<Record<string, number>> {
    if (hhmm < RETENTION.at) return {};
    const over = () => performance.now() - round.startedMs > this.limits.budgetMs;
    // the budget of the round is spent: this organization waits for the next round (which begins with it)
    if (round.worked && over()) {
      if (!round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: false });
      return {};
    }
    const plan = await inTx(async (tx) => {
      const [s] = await tx.$queryRaw<
        {
          day: string | null;
          months: string | null;
          first: string | null;
          filled: string | null;
          done: boolean;
          since: string | null;
          walk: string | null;
          emptied: string | null;
          zone: string;
        }[]
      >`
        INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
        ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
        RETURNING retention_day::text AS day, node_months_through::text AS months,
                  (SELECT min(f.date)::text FROM kpi_daily_facts f WHERE f.edition = 'LIVE') AS first,
                  backfill_from::text AS filled, backfill_done_at IS NOT NULL AS done,
                  retention_waiting_since::text AS since, node_months_day::text AS walk,
                  gps_emptied_before::text AS emptied,
                  (SELECT t.timezone FROM tenants t WHERE t.id = kpi_fact_state.tenant_id) AS zone`;
      const own = todayIn(s!.zone, now);
      const today = day < own ? day : own;
      if (s?.day && s.day >= today) return null;
      if (!s?.day && this.limits.deletes) {
        // its own today, also when the run names an earlier day: the job would otherwise delete a few minutes later
        await tx.$executeRaw`
          UPDATE kpi_fact_state SET retention_day = ${own}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid`;
        logger.info({ tenantId, today: own }, 'insights.facts retention begins with the next night');
        return null;
      }
      const gpsCut = retentionCuts(today, await this.tracking.orgPolicy(tx, tenantId)).summaryFrom;
      const policy = await this.policy.orgEffectiveIn(tx, tenantId);
      const def = policy.field(POLICY_PATH);
      const factsCut = factsCutOf(today, policy);
      const dropBefore = def?.maxValue ? monthOf(monthsBefore(today, def.maxValue)) : null;
      // B3d review: the months the backfill has filled completely (every day from backfill_from on holds facts)
      const filled = s?.done ? null : (s?.filled ?? MAX_DAY);
      return {
        today,
        gpsCut,
        factsCut,
        dropBefore,
        months: s?.months ?? null,
        first: s?.first ?? null,
        filled,
        since: s?.since ?? null,
        walk: s?.walk ?? null,
        emptied: s?.emptied ?? null,
      };
    });
    if (!plan) return {};
    const { today } = plan;
    round.worked = true;
    const out: Record<string, number> = {};
    const add = (k: string, n: number) => {
      if (n) out[k] = (out[k] ?? 0) + n;
    };
    // third look M1: where the round stopped is recorded also when a part throws, so the next round goes on after it
    try {
      const clock = new WaitClock(inTx, tenantId, today, plan.since, this.limits.deletes);
      // deletion off: the nights do not count, so the first night with it on begins to wait afresh (second review S1)
      if (!this.limits.deletes) await clock.reset();
      let complete = await this.nodeMonths(inTx, tenantId, today, plan, clock, over, add);
      // deletion switched off (RETENTION.deletes): the night stays open, so the first night with it on does every part
      if (!this.limits.deletes) {
        if (Object.keys(out).length) logger.info({ tenantId, today, ...out }, 'insights.facts retention (no deletes)');
        return out;
      }
      if (complete) complete = await this.gpsNull(inTx, tenantId, plan.gpsCut, over, add);
      if (complete) complete = await this.snapshots(inTx, tenantId, plan.gpsCut, clock, over, add);
      if (complete && plan.factsCut) complete = await this.purge(inTx, tenantId, plan.factsCut, over, add);
      if (complete && plan.dropBefore) {
        const r = await inTx(async (tx) => {
          const [x] = await tx.$queryRaw<{ dropped: number; busy: number }[]>`
            SELECT dropped, busy FROM drop_kpi_fact_partitions_before(${plan.dropBefore}::date)`;
          return x;
        });
        add('factPartitionsDropped', Number(r?.dropped ?? 0));
        // second look: a partition in use is left for the next night — in the summary, so one left every night is seen
        add('factPartitionsBusy', Number(r?.busy ?? 0));
      }
      // the night is done: nothing waits any more
      if (complete)
        await inTx(
          (tx) => tx.$executeRaw`
            UPDATE kpi_fact_state SET retention_day = ${today}::date, retention_waiting_since = NULL, updated_at = now()
             WHERE tenant_id = ${tenantId}::uuid`,
        );
      if (Object.keys(out).length) logger.info({ tenantId, today, ...out }, 'insights.facts retention');
      return out;
    } finally {
      this.stop(round, tenantId, out, over);
    }
  }

  /** The budget ran out in this organization: the next round goes on after it (it worked in this round). */
  private stop(round: StepRound, tenantId: string, out: Record<string, number>, over: () => boolean) {
    if (over() && !round.stoppedAt) Object.assign(round, { stoppedAt: tenantId, stoppedWorked: true });
    return out;
  }

  /**
   * Part 1: every month from the one after `node_months_through` (or the first stored month) whose first day is before
   * the GPS cut — the night the cut enters a month, the month is still whole. One month per transaction. With deletion
   * on, every night first goes back to the first month of which no day was emptied yet ({@link firstWhole}) and writes
   * the months from there once more, so a correction that came after a month was written reaches its sums; a month that
   * has lost a day keeps the sums it had that night (`computed_at`): without its days they cannot be made again.
   * `filled`: the backfill has filled every day from here on (null = all of them); a month before it waits (B3d
   * review: its sums would miss the days still to come), and so does a month with a person-day set aside (B3d code
   * review) or whose sums end in an error (second review S2) — and the rest of the night: no GPS figure is emptied
   * before its month's node sums exist. B3d security review S2: the deletion period wins — after {@link
   * RETENTION.waitDays} nights of waiting ({@link WaitClock}, only with deletion on) the month is passed without node
   * sums (logged, `nodeMonthsSkipped`), and so is every month after it that cannot be made in the same night: the
   * clock is reset only when a night is done, so several bad months wait once.
   */
  private async nodeMonths(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    p: {
      gpsCut: IsoDay;
      months: IsoDay | null;
      first: IsoDay | null;
      filled: IsoDay | null;
      walk: IsoDay | null;
      emptied: IsoDay | null;
    },
    clock: WaitClock,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
    const { gpsCut, first, filled } = p;
    let through = p.months;
    if (this.limits.deletes && p.walk !== today) {
      through = p.emptied && monthsBefore(firstWhole(p.emptied), 1);
      await inTx(
        (tx) => tx.$executeRaw`
          UPDATE kpi_fact_state SET node_months_through = ${through}::date, node_months_day = ${today}::date,
                 updated_at = now()
           WHERE tenant_id = ${tenantId}::uuid`,
      );
    }
    if (!first && !through) return true;
    const passed = (m: IsoDay) => monthDone(tenantId, m);
    for (let m = through ? nextMonth(through) : monthOf(first!); m < gpsCut; m = nextMonth(m)) {
      const last = addDays(nextMonth(m), -1);
      const aside =
        !filled || filled <= m
          ? await inTx(async (tx) => {
              const [x] = await tx.$queryRaw<{ n: number }[]>`
                SELECT count(*)::int AS n FROM kpi_set_aside_days
                 WHERE tenant_id = ${tenantId}::uuid AND date BETWEEN ${m}::date AND ${last}::date`;
              return x?.n ?? 0;
            })
          : 0;
      let waiting: string | null = filled && filled > m ? 'backfill' : aside > 0 ? 'setAside' : null;
      // corrections of the month that the job has not calculated yet: its next runs do, so one night is enough (an
      // organization that does not operate has nobody to do it: then the sums are written without them)
      if (!waiting && this.limits.deletes && (await this.hasMarks(inTx, m, last)) && !(await clock.waited(1))) {
        add('nodeMonthsWaiting', 1);
        logger.info(
          { tenantId, month: m, why: 'marks' },
          'insights.facts retention waits for corrections of the month',
        );
        return false;
      }
      if (!waiting)
        try {
          add(
            'nodeMonths',
            await inTx(async (tx) => {
              const n = await this.writeNodeMonths(tx, tenantId, m, last);
              await passed(m)(tx);
              return n;
            }),
          );
        } catch (e) {
          logger.error({ tenantId, month: m, err: e }, 'insights.facts retention: the node sums of the month failed');
          waiting = 'error';
        }
      if (waiting) {
        if (!(await clock.waited())) {
          add('nodeMonthsWaiting', 1);
          logger.info(
            { tenantId, month: m, filledFrom: filled, setAside: aside, why: waiting, since: clock.since },
            'insights.facts retention waits for the node sums of the month',
          );
          return false;
        }
        logger.warn(
          { tenantId, month: m, filledFrom: filled, setAside: aside, why: waiting, since: clock.since },
          'insights.facts retention: the node sums of the month cannot be made, its GPS figures are deleted without them',
        );
        await inTx(passed(m));
        add('nodeMonthsSkipped', 1);
      }
      if (over()) return false;
    }
    return true;
  }

  /** Is a day of the month still marked to be calculated again? (one that was set aside has its own wait) */
  private async hasMarks(inTx: StepTx, m: IsoDay, last: IsoDay): Promise<boolean> {
    const [r] = await inTx(
      (tx) => tx.$queryRaw<{ any: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM kpi_dirty_marks k
                        WHERE k.date BETWEEN ${m}::date AND ${last}::date AND k.reason NOT LIKE 'failed:%') AS any`,
    );
    return !!r?.any;
  }

  /**
   * The node sums of one month of the reporting tree (§2.6 v2.5): the facts and the tree of the month, {@link nodeMonths}.
   * They replace those of an earlier night together: a node is only allowed its sum beside the sums below it.
   */
  async writeNodeMonths(tx: Tx, tenantId: string, m: IsoDay, last: IsoDay): Promise<number> {
    await tx.$executeRaw`DELETE FROM kpi_node_months WHERE tenant_id = ${tenantId}::uuid AND month = ${m}::date`;
    const days = await tx.$queryRaw<PersonDay[]>`
      SELECT f.user_id::text AS "user", f.date::text AS "date", f.org_node_id::text AS "node",
             f.distance_km::float8 AS distance_km, f.expected_minutes, f.tracked_minutes
        FROM kpi_daily_facts f
       WHERE f.edition = 'LIVE' AND f.date BETWEEN ${m}::date AND ${last}::date AND f.org_node_id IS NOT NULL`;
    if (!days.length) return 0;
    const closure = await tx.$queryRaw<ClosureRow[]>`
      SELECT h.ancestor_id::text AS ancestor, h.descendant_id::text AS descendant, h.depth,
             h.valid_from::text AS "from", h.valid_to::text AS "to"
        FROM hierarchy_closure_history h
       WHERE h.tree_key = ${REPORTING_TREE} AND h.valid_from <= ${last}::date
         AND (h.valid_to IS NULL OR h.valid_to > ${m}::date)`;
    const rows = nodeMonths(m, last, days, closure, { people: RETENTION.nodePeople, smallRest: RETENTION.smallRest });
    if (!rows.length) return 0;
    const col = (k: (typeof GPS_MEASURES)[number]) => rows.map((r) => r[k]);
    return tx.$executeRaw`
      INSERT INTO kpi_node_months (tenant_id, tree_key, node_id, month, people, distance_km, expected_minutes,
                                   tracked_minutes)
      SELECT ${tenantId}::uuid, ${REPORTING_TREE}, x.node, ${m}::date, x.people, round(x.km::numeric, 3), x.ex, x.tr
        FROM unnest(${rows.map((r) => r.node)}::uuid[], ${rows.map((r) => r.people)}::int[],
                    ${col('distance_km')}::float8[], ${col('expected_minutes')}::bigint[],
                    ${col('tracked_minutes')}::bigint[]) AS x(node, people, km, ex, tr)`;
  }

  /**
   * Part 2: one day at a time, oldest first, the GPS figures of the LIVE days before the cut become NULL. The cut is
   * stored before the first of them: from then on the months it runs through are never written again.
   */
  private async gpsNull(
    inTx: StepTx,
    tenantId: string,
    gpsCut: IsoDay,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
    const any = Prisma.raw(GPS_COLUMNS.map((x) => `f.${x} IS NOT NULL`).join(' OR '));
    // the days once for all: looking for the oldest again after each day would read every emptied day again
    const due = await inTx(async (tx) => {
      await tx.$executeRaw`
        UPDATE kpi_fact_state SET gps_emptied_before = GREATEST(gps_emptied_before, ${gpsCut}::date), updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid`;
      return tx.$queryRaw<{ d: string }[]>`
        SELECT DISTINCT f.date::text AS d FROM kpi_daily_facts f
         WHERE f.edition = 'LIVE' AND f.date < ${gpsCut}::date
           AND (${any}) ORDER BY 1`;
    });
    for (const [i, { d }] of due.entries()) {
      add(
        'gpsDaysEmptied',
        await inTx(
          (tx) => tx.$executeRaw`
            UPDATE kpi_daily_facts f
               SET ${Prisma.raw(GPS_COLUMNS.map((x) => `${x} = NULL`).join(', '))}
             WHERE f.edition = 'LIVE' AND f.date = ${d}::date
               AND (${any})`,
        ),
      );
      if (over() && i < due.length - 1) return false;
    }
    return true;
  }

  /**
   * Part 3 (§2.7 v2.5): the GPS KPI codes and the cut go to `kpi_fact_state` (the table's guard reads them), then the
   * values of the snapshots of periods that ended before the cut are emptied in chunks; target and planned stay.
   */
  private async snapshots(
    inTx: StepTx,
    tenantId: string,
    gpsCut: IsoDay,
    clock: WaitClock,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
    let codes: string[];
    try {
      codes = await inTx(async (tx) => {
        const defs = await tx.$queryRaw<{ code: string; definition: unknown }[]>`
          SELECT d.code, d.definition FROM kpi_definitions d
          UNION ALL
          SELECT d.code, v.definition FROM kpi_versions v JOIN kpi_definitions d ON d.id = v.kpi_id`;
        const list = gpsKpiCodes(defs);
        await tx.$executeRaw`
          UPDATE kpi_fact_state SET gps_cut = ${gpsCut}::date, gps_codes = ${list}::text[], updated_at = now()
           WHERE tenant_id = ${tenantId}::uuid`;
        return list;
      });
    } catch (e) {
      // second review S2: the definitions cannot be read — wait like for node sums, then go on with the codes of the
      // last night that read them (the table's guard keeps using those too)
      logger.error({ tenantId, err: e }, 'insights.facts retention: the GPS KPI codes cannot be read');
      if (!(await clock.waited())) return false;
      codes = await inTx(async (tx) => {
        const [r] = await tx.$queryRaw<{ codes: string[] | null }[]>`
          UPDATE kpi_fact_state SET gps_cut = ${gpsCut}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid
          RETURNING gps_codes AS codes`;
        return r?.codes ?? [];
      });
    }
    if (!codes.length) return true;
    for (;;) {
      const n = await inTx(
        (tx) => tx.$executeRaw`
          UPDATE kpi_snapshots s SET actual_value = NULL, gap = NULL, achievement_pct = NULL
           WHERE s.id IN (
             SELECT x.id FROM kpi_snapshots x JOIN planning_periods p ON p.id = x.period_id
              WHERE p.end_date < ${gpsCut}::date AND x.kpi_code = ANY(${codes}::text[])
                AND (x.actual_value IS NOT NULL OR x.gap IS NOT NULL OR x.achievement_pct IS NOT NULL)
              LIMIT ${this.limits.snapshotChunk})`,
      );
      add('snapshotsEmptied', n);
      if (n < this.limits.snapshotChunk) return true;
      if (over()) return false;
    }
  }

  /** Part 4: every fact older than `insights.factsRetentionMonths`. The day is stored first, for a longer time set later. */
  private async purge(
    inTx: StepTx,
    tenantId: string,
    factsCut: IsoDay,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
    await inTx(
      (tx) => tx.$executeRaw`
        UPDATE kpi_fact_state SET facts_deleted_before = GREATEST(facts_deleted_before, ${factsCut}::date),
               updated_at = now()
         WHERE tenant_id = ${tenantId}::uuid`,
    );
    for (;;) {
      const n = await inTx(async (tx) => {
        const [r] = await tx.$queryRaw<{ n: number }[]>`
          SELECT kpi_purge_daily_facts(${factsCut}::date, ${this.limits.purgeChunk}::int) AS n`;
        return Number(r?.n ?? 0);
      });
      add('factDaysPurged', n);
      if (n < this.limits.purgeChunk) break;
      if (over()) return false;
    }
    // second review: a person-day set aside goes with the facts of its day (nothing is calculated for it any more)
    add(
      'setAsideDaysPurged',
      await inTx((tx) => tx.$executeRaw`DELETE FROM kpi_set_aside_days WHERE date < ${factsCut}::date`),
    );
    // third look: and its mark, which the rollover would otherwise give back every night for a day that is gone
    add(
      'setAsideMarksPurged',
      await inTx(
        (tx) => tx.$executeRaw`DELETE FROM kpi_dirty_marks WHERE reason LIKE 'failed:%' AND date < ${factsCut}::date`,
      ),
    );
    const old = await inTx(
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`
        SELECT pp.id::text FROM planning_periods pp WHERE pp.end_date < ${factsCut}::date
           AND (EXISTS (SELECT 1 FROM kpi_period_facts f WHERE f.period_id = pp.id)
                OR EXISTS (SELECT 1 FROM kpi_period_marks m WHERE m.period_id = pp.id))`,
    );
    for (const p of old) {
      add(
        'periodFactsPurged',
        await inTx(async (tx) => {
          const [r] = await tx.$queryRaw<{ n: number }[]>`SELECT kpi_purge_period_facts(${p.id}::uuid) AS n`;
          return Number(r?.n ?? 0);
        }),
      );
      if (over()) return false;
    }
    add(
      'nodeMonthsPurged',
      await inTx((tx) => tx.$executeRaw`DELETE FROM kpi_node_months WHERE month < ${monthOf(factsCut)}::date`),
    );
    return true;
  }
}

/** `node_months_through` = `m`: the month is done (written or passed). */
function monthDone(tenantId: string, m: IsoDay) {
  return (t: Tx) => t.$executeRaw`
    UPDATE kpi_fact_state SET node_months_through = ${m}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid`;
}

/**
 * Nights the retention has been waiting (`kpi_fact_state.retention_waiting_since`, B3d security review S2): one clock for
 * every reason to wait in one night; it starts the first night that waits, counts only with deletion on (second review
 * S1), and is reset when a night is done.
 */
class WaitClock {
  constructor(
    private readonly inTx: StepTx,
    private readonly tenantId: string,
    private readonly today: IsoDay,
    public since: IsoDay | null,
    private readonly deletes: boolean,
  ) {}

  /** true = waited long enough, go on without; false = wait (the clock starts now if it does not run yet). */
  async waited(nights: number = RETENTION.waitDays): Promise<boolean> {
    if (!this.deletes) return false;
    // third look: a start after today (a clock moved back, a hand edit) counts as "starts today" and is stored so, or
    // the wait would last until that day plus the nights of the rule
    if (this.since && this.since <= this.today) return daysBetween(this.since, this.today) >= nights;
    this.since = this.today;
    await this.inTx(
      (t) => t.$executeRaw`
        UPDATE kpi_fact_state SET retention_waiting_since = ${this.today}::date, updated_at = now()
         WHERE tenant_id = ${this.tenantId}::uuid`,
    );
    return false;
  }

  async reset(): Promise<void> {
    if (!this.since) return;
    this.since = null;
    await this.inTx(
      (t) => t.$executeRaw`
        UPDATE kpi_fact_state SET retention_waiting_since = NULL, updated_at = now() WHERE tenant_id = ${this.tenantId}::uuid`,
    );
  }
}
