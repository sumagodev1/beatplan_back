import { Injectable } from '@nestjs/common';
import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { StepTx } from '../../jobs/tenant-steps.job.js';
import { countedItemSql, livePlanKeys } from '../../planning/kpi-engine.js';
import type { Tx } from '../../prisma/prisma.service.js';

/**
 * Period facts (coverage, PHASE11_CONTRACT §2.4): per week or month, one row per assigned person (or none) and
 * customer territory (or none), both on the last day of the period — today in a running period. A customer is in
 * exactly one row, so rows can be added. Written in blocks of people, each block its own short transaction (§2.6); the
 * customers without a person are the last block. Intervals come from the masters (`visit_frequency.everyNDays`,
 * `customer_class.visitFrequency`), active customers from `customer_status.active`: no list in code.
 */
export type PeriodRow = { id: string; kind: string; start: IsoDay; end: IsoDay };

export const PERIOD_FACTS = { firstBlock: 500, minBlock: 20, maxBlock: 5_000, goalMs: 1_000 } as const;

@Injectable()
export class PeriodFactsService {
  private readonly block = new Map<string, number>();

  /** The running and the last week and month on `today` (planning periods that exist). */
  async periodsOn(tx: Tx, today: IsoDay): Promise<PeriodRow[]> {
    return tx.$queryRaw<PeriodRow[]>`
      SELECT id::text, kind, start_date::text AS start, end_date::text AS "end" FROM (
        SELECT DISTINCT ON (y.kind, y.past) y.* FROM (
          SELECT pp.*, pp.end_date < ${today}::date AS past FROM planning_periods pp
           WHERE pp.kind IN ('WEEK', 'MONTH') AND pp.start_date <= ${today}::date) y
         ORDER BY y.kind, y.past, y.start_date DESC) x
       ORDER BY kind, start_date`;
  }

  /** Step `period`: every period of `periodsOn`, in blocks of people. */
  async run(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    _now: Date,
    took: (ms: number) => void,
  ): Promise<Record<string, number>> {
    const periods = await inTx((tx) => this.periodsOn(tx, today));
    let rows = 0;
    for (const p of periods) rows += await this.writePeriod(inTx, tenantId, p, today, took);
    return { periodFacts: rows, periods: periods.length };
  }

  /** All rows of one period (LIVE), block by block. */
  async writePeriod(
    inTx: StepTx,
    tenantId: string,
    p: PeriodRow,
    today: IsoDay,
    took: (ms: number) => void = () => {},
  ): Promise<number> {
    const last = p.end < today ? p.end : today;
    const people = await inTx(async (tx) => {
      const tz = await this.timezone(tx, tenantId);
      const r = await tx.$queryRaw<{ id: string }[]>`
        WITH e AS (SELECT ((${last}::date + 1)::timestamp AT TIME ZONE ${tz}) AS at)
        SELECT DISTINCT a.user_id::text AS id FROM (${this.assignedSql(Prisma.sql`(SELECT at FROM e)`)}) a
         WHERE a.user_id IS NOT NULL
        UNION
        SELECT DISTINCT user_id::text FROM kpi_period_facts
         WHERE period_id = ${p.id}::uuid AND edition = 'LIVE' AND user_id IS NOT NULL
        ORDER BY 1`;
      return r.map((x) => x.id);
    });
    let written = 0;
    let i = 0;
    const key = `${tenantId}:period`;
    while (i <= people.length) {
      const size = this.block.get(key) ?? PERIOD_FACTS.firstBlock;
      // the last block (i = people.length) holds the customers without a person
      const block = i < people.length ? people.slice(i, i + size) : null;
      const t0 = Date.now();
      written += await inTx((tx) => this.writeBlock(tx, tenantId, p, last, block));
      const ms = Date.now() - t0;
      took(ms);
      if (block) {
        const next =
          ms > PERIOD_FACTS.goalMs ? Math.floor((size * PERIOD_FACTS.goalMs) / ms / 1.2) : ms < 500 ? size * 1.5 : size;
        this.block.set(key, Math.min(PERIOD_FACTS.maxBlock, Math.max(PERIOD_FACTS.minBlock, Math.ceil(next))));
        i += block.length;
      } else break;
    }
    return written;
  }

  private async timezone(tx: Tx, tenantId: string): Promise<string> {
    const [t] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = ${tenantId}::uuid`;
    return t?.timezone ?? 'UTC';
  }

  /**
   * (customer, user_id, territory_node_id) at the instant `at` (end of the last day): the assignment history when the
   * customer has one, else the customer's current columns.
   */
  private assignedSql(at: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`
      SELECT c.id AS customer_id,
             CASE WHEN h.found THEN ca.user_id ELSE c.assigned_user_id END AS user_id,
             CASE WHEN h.found THEN ca.territory_node_id ELSE c.territory_node_id END AS territory_node_id
        FROM customers c
        LEFT JOIN LATERAL (SELECT x.user_id, x.territory_node_id FROM customer_assignments x
                            WHERE x.customer_id = c.id AND x.valid_from < ${at} AND (x.valid_to IS NULL OR x.valid_to >= ${at})
                            ORDER BY x.valid_from DESC LIMIT 1) ca ON true
        CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM customer_assignments y WHERE y.customer_id = c.id) AS found) h
       WHERE c.deleted_at IS NULL AND c.created_at < ${at}`;
  }

  /** Rows of one block (people, or `null` = customers without a person) for one period: replaced in one statement pair. */
  async writeBlock(tx: Tx, tenantId: string, p: PeriodRow, last: IsoDay, people: string[] | null): Promise<number> {
    const tz = await this.timezone(tx, tenantId);
    const live = await livePlanKeys(tx);
    const who = people ? Prisma.sql`a.user_id = ANY(${people}::uuid[])` : Prisma.sql`a.user_id IS NULL`;
    await tx.$executeRaw`
      DELETE FROM kpi_period_facts f WHERE f.period_id = ${p.id}::uuid AND f.edition = 'LIVE'
         AND ${people ? Prisma.sql`f.user_id = ANY(${people}::uuid[])` : Prisma.sql`f.user_id IS NULL`}`;
    return tx.$executeRaw`
      WITH e AS (SELECT ((${last}::date + 1)::timestamp AT TIME ZONE ${tz}) AS at, ((${p.end}::date + 1)::timestamp AT TIME ZONE ${tz}) AS end_at),
      freq AS (
        SELECT mv.code, (mv.metadata ->> 'everyNDays')::int AS days FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'visit_frequency' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
           AND (mv.metadata ->> 'everyNDays') ~ '^[0-9]+$'),
      cls AS (
        SELECT mv.code, mv.metadata ->> 'visitFrequency' AS freq FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'customer_class' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL),
      active AS (
        SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'customer_status' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
           AND (mv.metadata ->> 'active')::boolean IS TRUE),
      done AS (
        SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
      a AS (${this.assignedSql(Prisma.sql`(SELECT at FROM e)`)}),
      cc AS (
        SELECT a.user_id, a.territory_node_id, c.id,
               COALESCE(c.visit_every_days, f1.days, f2.days) AS every,
               c.created_at < (SELECT end_at FROM e) AS exists_in_period
          FROM a JOIN customers c ON c.id = a.customer_id
          LEFT JOIN freq f1 ON f1.code = c.visit_frequency
          LEFT JOIN cls ON cls.code = c.customer_class
          LEFT JOIN freq f2 ON f2.code = cls.freq
         WHERE ${who} AND c.status IN (SELECT code FROM active)),
      dv AS (
        SELECT v.customer_id, v.planned_date FROM visits v JOIN cc ON cc.id = v.customer_id
         WHERE v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags)) AND v.planned_date <= ${p.end}::date
           AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status)),
      m AS (
        SELECT cc.*,
               (SELECT max(dv.planned_date) FROM dv WHERE dv.customer_id = cc.id AND dv.planned_date < ${p.start}::date) AS last_before,
               EXISTS (SELECT 1 FROM dv WHERE dv.customer_id = cc.id AND dv.planned_date >= ${p.start}::date) AS visited,
               EXISTS (SELECT 1 FROM plan_items i JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL
                         AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
                         AND (pl.workflow_version || ':' || pl.status) = ANY(${live}::text[])
                        WHERE i.customer_id = cc.id AND i.item_type = 'VISIT' AND i.deleted_at IS NULL
                          AND i.state <> 'CANCELLED' AND i.date BETWEEN ${p.start}::date AND ${p.end}::date) AS planned
          FROM cc),
      d AS (
        SELECT m.*, (m.every IS NOT NULL AND m.exists_in_period
                     AND (m.last_before IS NULL OR m.last_before + m.every <= ${p.end}::date)) AS due
          FROM m),
      po AS (
        SELECT DISTINCT ON (x.user_id) x.user_id, a2.node_id
          FROM (SELECT DISTINCT user_id FROM d WHERE user_id IS NOT NULL) x
          JOIN node_user_assignments a2 ON a2.user_id = x.user_id AND a2.tree_key = ${REPORTING_TREE} AND a2.is_primary
               AND a2.effective_from <= ${last}::date AND (a2.effective_to IS NULL OR a2.effective_to >= ${last}::date)
         ORDER BY x.user_id, a2.effective_from DESC, a2.created_at DESC)
      INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, customer_territory_node_id, edition, org_node_id,
        coverage_due, coverage_visited, coverage_planned, visited_not_due, no_frequency, computed_at)
      SELECT ${tenantId}::uuid, ${p.id}::uuid, d.user_id, d.territory_node_id, 'LIVE', po.node_id,
             count(*) FILTER (WHERE due), count(*) FILTER (WHERE due AND visited), count(*) FILTER (WHERE due AND planned),
             count(*) FILTER (WHERE every IS NOT NULL AND exists_in_period AND NOT due AND visited),
             count(*) FILTER (WHERE every IS NULL AND exists_in_period), clock_timestamp()
        FROM d LEFT JOIN po ON po.user_id = d.user_id
       GROUP BY d.user_id, d.territory_node_id, po.node_id`;
  }
}
