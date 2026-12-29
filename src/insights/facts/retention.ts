import { Injectable, type OnModuleInit } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { logger } from '../../common/logging/logger.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { InsightsFactsJob } from '../../jobs/insights-jobs.js';
import type { StepTx } from '../../jobs/tenant-steps.job.js';
import { PolicyService } from '../../policy/policy.service.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { retentionCuts } from '../../tracking/tracking-policy.js';

/** Technical limits of the retention step (§2.6), not organization policy. */
export const RETENTION = {
  /** organization time from which the night's retention runs (once per organization day) */
  at: '02:00',
  /** one run stops after this; the next run goes on */
  budgetMs: 60_000,
  /** daily fact rows one purge transaction deletes at most */
  purgeChunk: 20_000,
  /** ancestor nodes per transaction of the monthly node sums */
  nodeBlock: 200,
  /** people with figures a node needs in a month for its sums to be kept (§2.6, P11-C29) */
  nodePeople: 5,
} as const;

const POLICY_PATH = 'insights.factsRetentionMonths';
const TREES = [
  { key: REPORTING_TREE, place: Prisma.sql`f.org_node_id` },
  { key: TERRITORY_TREE, place: Prisma.sql`f.territory_node_id` },
];

/** First day of the month that is `n` months before the month of `day`, and `day` minus `n` months. */
export function monthsBefore(day: IsoDay, n: number): IsoDay {
  const s = new Date(`${day}T00:00:00Z`);
  s.setUTCMonth(s.getUTCMonth() - n);
  return s.toISOString().slice(0, 10);
}
const monthOf = (day: IsoDay): IsoDay => `${day.slice(0, 7)}-01`;
const nextMonth = (m: IsoDay): IsoDay => monthsBefore(m, -1);

/**
 * Step `retention` of `insights.facts` (PHASE11_CONTRACT §2.6, B3d), marked `retention: true` (P11-K56): it runs for
 * every organization, whatever its status, modules and subscription, and it only deletes or empties what a promised
 * period is over for — it never calculates a figure again. Once per organization night, from {@link RETENTION.at}:
 *   1. the GPS sums of every whole month that is about to lose days, per node of both trees (whole subtree on each
 *      day, without a person) into `kpi_node_months` — only nodes with at least 5 people and only months whose every
 *      day is there and holds the three figures;
 *   2. `distance_km`, `expected_minutes`, `tracked_minutes` and `tracking_rule` of the LIVE days before
 *      `gps.summaryRetentionMonths` set to NULL (never 0; CLOSED rows never hold them);
 *   3. every fact of the days before `insights.factsRetentionMonths` deleted (daily through `kpi_purge_daily_facts`,
 *      period facts of periods that ended before, node months of older months);
 *   4. the monthly partitions older than the longest time any organization may keep facts (the field's maximum).
 * Each part works in short transactions; when the budget runs out the next run goes on, and the night counts as done
 * only after the last part.
 */
@Injectable()
export class FactsRetention implements OnModuleInit {
  /** a test may narrow them */
  readonly limits: { budgetMs: number; purgeChunk: number; nodeBlock: number } = {
    budgetMs: RETENTION.budgetMs,
    purgeChunk: RETENTION.purgeChunk,
    nodeBlock: RETENTION.nodeBlock,
  };

  constructor(
    private readonly job: InsightsFactsJob,
    private readonly policy: PolicyService,
    private readonly tracking: TrackingAdminService,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'retention',
      order: 40,
      retention: true,
      runChunked: (inTx, tenantId, day, hhmm) => this.run(inTx, tenantId, day, hhmm),
    });
  }

  async run(inTx: StepTx, tenantId: string, today: IsoDay, hhmm: string): Promise<Record<string, number>> {
    if (hhmm < RETENTION.at) return {};
    const started = performance.now();
    const over = () => performance.now() - started > this.limits.budgetMs;
    const plan = await inTx(async (tx) => {
      const [s] = await tx.$queryRaw<{ day: string | null; months: string | null; first: string | null }[]>`
        INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
        ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
        RETURNING retention_day::text AS day, node_months_through::text AS months,
                  (SELECT min(f.date)::text FROM kpi_daily_facts f WHERE f.edition = 'LIVE') AS first`;
      if (s?.day && s.day >= today) return null;
      const gpsCut = retentionCuts(today, await this.tracking.orgPolicy(tx, tenantId)).summaryFrom;
      const { effective, field } = await this.policy.orgEffectiveIn(tx, tenantId);
      const def = field(POLICY_PATH);
      const kept = Number(effective.insights?.factsRetentionMonths);
      // the field off or no number: nothing is deleted (never below the field's own minimum)
      const factsCut = def && Number.isFinite(kept) ? monthsBefore(today, Math.max(kept, def.minValue ?? kept)) : null;
      const dropBefore = def?.maxValue ? monthOf(monthsBefore(today, def.maxValue)) : null;
      return { gpsCut, factsCut, dropBefore, months: s?.months ?? null, first: s?.first ?? null };
    });
    if (!plan) return {};
    const out: Record<string, number> = {};
    const add = (k: string, n: number) => {
      if (n) out[k] = (out[k] ?? 0) + n;
    };
    let complete = await this.nodeMonths(inTx, tenantId, plan.gpsCut, plan.months, plan.first, over, add);
    if (complete) complete = await this.gpsNull(inTx, plan.gpsCut, over, add);
    if (complete && plan.factsCut) complete = await this.purge(inTx, plan.factsCut, over, add);
    if (complete && plan.dropBefore)
      add(
        'factPartitionsDropped',
        await inTx(async (tx) => {
          const [r] = await tx.$queryRaw<{ n: number }[]>`
            SELECT drop_kpi_fact_partitions_before(${plan.dropBefore}::date) AS n`;
          return Number(r?.n ?? 0);
        }),
      );
    if (complete)
      await inTx(
        (tx) => tx.$executeRaw`
          UPDATE kpi_fact_state SET retention_day = ${today}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid`,
      );
    if (Object.keys(out).length) logger.info({ tenantId, today, ...out }, 'insights.facts retention');
    return out;
  }

  /**
   * Part 1: every month from the one after `node_months_through` (or the first stored month) whose first day is before
   * the GPS cut — the night the cut enters a month, the month is still whole. A month already written is kept.
   */
  private async nodeMonths(
    inTx: StepTx,
    tenantId: string,
    gpsCut: IsoDay,
    through: IsoDay | null,
    first: IsoDay | null,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
    if (!first && !through) return true;
    for (let m = through ? nextMonth(through) : monthOf(first!); m < gpsCut; m = nextMonth(m)) {
      const last = addDays(nextMonth(m), -1);
      for (const tree of TREES) {
        const nodes = await inTx(
          (tx) =>
            tx.$queryRaw<{ id: string }[]>`
            SELECT DISTINCT h.ancestor_id::text AS id FROM hierarchy_closure_history h
             WHERE h.tree_key = ${tree.key} AND h.valid_from <= ${last}::date
               AND (h.valid_to IS NULL OR h.valid_to > ${m}::date)
             ORDER BY 1`,
        );
        for (let i = 0; i < nodes.length; i += this.limits.nodeBlock) {
          const block = nodes.slice(i, i + this.limits.nodeBlock).map((n) => n.id);
          add('nodeMonths', await inTx((tx) => this.writeNodeMonths(tx, tenantId, tree, block, m, last)));
          if (over()) return false;
        }
      }
      await inTx(
        (tx) => tx.$executeRaw`
          UPDATE kpi_fact_state SET node_months_through = ${m}::date, updated_at = now() WHERE tenant_id = ${tenantId}::uuid`,
      );
      if (over()) return false;
    }
    return true;
  }

  private writeNodeMonths(
    tx: Tx,
    tenantId: string,
    tree: (typeof TREES)[number],
    nodes: string[],
    m: IsoDay,
    last: IsoDay,
  ): Promise<number> {
    const days = Math.round((Date.parse(last) - Date.parse(m)) / 86_400_000) + 1;
    return tx.$executeRaw`
      INSERT INTO kpi_node_months (tenant_id, tree_key, node_id, month, people, distance_km, expected_minutes,
                                   tracked_minutes)
      SELECT ${tenantId}::uuid, ${tree.key}, h.ancestor_id, ${m}::date, count(DISTINCT f.user_id),
             sum(f.distance_km), sum(f.expected_minutes), sum(f.tracked_minutes)
        FROM hierarchy_closure_history h
        JOIN kpi_daily_facts f ON f.edition = 'LIVE' AND ${tree.place} = h.descendant_id
             AND f.date BETWEEN GREATEST(h.valid_from, ${m}::date) AND LEAST(COALESCE(h.valid_to - 1, ${last}::date), ${last}::date)
       WHERE h.tree_key = ${tree.key} AND h.ancestor_id = ANY(${nodes}::uuid[])
         AND h.valid_from <= ${last}::date AND (h.valid_to IS NULL OR h.valid_to > ${m}::date)
       GROUP BY h.ancestor_id
      HAVING count(DISTINCT f.user_id) >= ${RETENTION.nodePeople}
         AND count(DISTINCT f.date) = ${days}
         AND count(*) = count(f.distance_km) AND count(*) = count(f.expected_minutes)
         AND count(*) = count(f.tracked_minutes)
      ON CONFLICT DO NOTHING`;
  }

  /** Part 2: one day at a time, oldest first, the GPS figures of the LIVE days before the cut become NULL. */
  private async gpsNull(
    inTx: StepTx,
    gpsCut: IsoDay,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
    for (;;) {
      const n = await inTx(async (tx) => {
        const [d] = await tx.$queryRaw<{ d: string | null }[]>`
          SELECT min(f.date)::text AS d FROM kpi_daily_facts f
           WHERE f.edition = 'LIVE' AND f.date < ${gpsCut}::date
             AND (f.distance_km IS NOT NULL OR f.expected_minutes IS NOT NULL OR f.tracked_minutes IS NOT NULL
                  OR f.tracking_rule IS NOT NULL)`;
        if (!d?.d) return null;
        return tx.$executeRaw`
          UPDATE kpi_daily_facts f
             SET distance_km = NULL, expected_minutes = NULL, tracked_minutes = NULL, tracking_rule = NULL
           WHERE f.edition = 'LIVE' AND f.date = ${d.d}::date
             AND (f.distance_km IS NOT NULL OR f.expected_minutes IS NOT NULL OR f.tracked_minutes IS NOT NULL
                  OR f.tracking_rule IS NOT NULL)`;
      });
      if (n === null) return true;
      add('gpsDaysEmptied', n);
      if (over()) return false;
    }
  }

  /** Part 3: every fact older than `insights.factsRetentionMonths`. */
  private async purge(
    inTx: StepTx,
    factsCut: IsoDay,
    over: () => boolean,
    add: (k: string, n: number) => void,
  ): Promise<boolean> {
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
    const old = await inTx(
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`
        SELECT pp.id::text FROM planning_periods pp WHERE pp.end_date < ${factsCut}::date
           AND EXISTS (SELECT 1 FROM kpi_period_facts f WHERE f.period_id = pp.id)`,
    );
    for (const p of old) {
      add(
        'periodFactsPurged',
        await inTx(async (tx) => {
          await tx.$executeRaw`DELETE FROM kpi_period_marks WHERE period_id = ${p.id}::uuid`;
          return tx.$executeRaw`DELETE FROM kpi_period_facts WHERE period_id = ${p.id}::uuid`;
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
