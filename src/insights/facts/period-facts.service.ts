import { Injectable } from '@nestjs/common';
import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { StepTx } from '../../jobs/tenant-steps.job.js';
import { countedItemSql, livePlanKeys } from '../../planning/kpi-engine.js';
import { type ChunkLimits, nextBlock } from './chunk-size.js';
import { lockFactPeople } from './facts-locks.js';
import type { Tx } from '../../prisma/prisma.service.js';

/**
 * Period facts (coverage, PHASE11_CONTRACT §2.4): per week or month, one row per assigned person (or none) and
 * customer territory (or none), both on the last day of the period — today in a running period. A customer is in
 * exactly one row, so rows can be added. Written in blocks of people, each block its own short transaction (§2.6); the
 * customers without a person are the last block. Intervals come from the masters (`visit_frequency.everyNDays`,
 * `customer_class.visitFrequency`), active customers from `customer_status.active`: no list in code.
 */
export type PeriodRow = { id: string; kind: string; start: IsoDay; end: IsoDay };

/** Block limits when no configuration is given (FACTS_TX_GOAL_MS, FACTS_CHUNK_MIN/MAX otherwise). */
export type Slice = { after: string; upto: string };
/** A slice of customer ids, or one customer */
type Customers = Slice | { only: string };
/** Lock key of the block of customers without a person (no user has this id). */
const NOBODY = '00000000-0000-0000-0000-000000000000';
/** The five counts of a group of customers (`d` of blockCte), in the order of the columns. */
const COVERAGE_COUNTS = Prisma.sql`
  count(*) FILTER (WHERE due) AS coverage_due, count(*) FILTER (WHERE due AND visited) AS coverage_visited,
  count(*) FILTER (WHERE due AND planned) AS coverage_planned,
  count(*) FILTER (WHERE every IS NOT NULL AND exists_in_period AND NOT due AND visited) AS visited_not_due,
  count(*) FILTER (WHERE every IS NULL AND exists_in_period) AS no_frequency`;
const PERIOD_FACTS: ChunkLimits = { first: 200, min: 20, max: 2_000, goalMs: 500 };

@Injectable()
export class PeriodFactsService {
  /** customers per read of the block without a person (review should); a test may narrow it */
  nobodySlice = 5_000;
  private readonly block = new Map<string, number>();
  /** the last block's size and time per organization (a shrink that did not pay is not repeated, review W1) */
  private readonly lastBlock = new Map<string, { size: number; ms: number }>();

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

  /** What the next run writes: the periods of `periodsOn`, and every older one that a mark reached (ids of the marks). */
  private async nextRun(tx: Tx, today: IsoDay): Promise<{ periods: PeriodRow[]; marks: Map<string, bigint[]> }> {
    const on = await this.periodsOn(tx, today);
    const rows = await tx.$queryRaw<(PeriodRow & { ids: bigint[] })[]>`
      SELECT pp.id::text, pp.kind, pp.start_date::text AS start, pp.end_date::text AS "end", array_agg(m.id) AS ids
        FROM kpi_period_marks m JOIN planning_periods pp ON pp.id = m.period_id
       GROUP BY pp.id ORDER BY pp.start_date DESC, pp.kind`;
    const seen = new Set(on.map((p) => p.id));
    return {
      periods: [...on, ...rows.filter((p) => !seen.has(p.id)).map(({ ids: _i, ...p }) => p)],
      marks: new Map(rows.map((r) => [r.id, r.ids])),
    };
  }

  /** Will the next run store coverage of exactly these days? All other ranges are never stored. */
  async storedNext(tx: Tx, d: { from: IsoDay; to: IsoDay }, today: IsoDay): Promise<boolean> {
    const { periods } = await this.nextRun(tx, today);
    return periods.some((p) => p.start === d.from && p.end === d.to && p.start <= today);
  }

  /** Step `period`: every period of `nextRun`, in blocks of people. */
  async run(
    inTx: StepTx,
    tenantId: string,
    today: IsoDay,
    _now: Date,
    took: (ms: number, n: number) => void,
    limits: ChunkLimits = PERIOD_FACTS,
  ): Promise<Record<string, number>> {
    // §2.6 "Older periods" (v2.2): the periods a mark reached, however old. Marks are append-only (review P11-B42):
    // the ids read here are deleted after their period is calculated; a mark written meanwhile stays for the next run
    const { periods, marks } = await inTx((tx) => this.nextRun(tx, today));
    let rows = 0;
    for (const p of periods) {
      // a period that has not begun has no coverage yet (review should): its marks go, it is calculated once it begins
      if (p.start <= today) rows += await this.writePeriod(inTx, tenantId, p, today, took, limits);
      else
        await inTx(async (tx) => {
          await lockFactPeople(tx, tenantId, []);
          await tx.$executeRaw`DELETE FROM kpi_period_facts WHERE period_id = ${p.id}::uuid AND edition = 'LIVE'`;
          await tx.$executeRaw`DELETE FROM kpi_period_calculated WHERE period_id = ${p.id}::uuid`;
        });
      const ids = marks.get(p.id);
      if (ids?.length)
        await inTx((tx) => tx.$executeRaw`DELETE FROM kpi_period_marks WHERE id = ANY(${ids}::bigint[])`);
    }
    return { periodFacts: rows, periods: periods.length };
  }

  /** All rows of one period (LIVE), block by block. */
  async writePeriod(
    inTx: StepTx,
    tenantId: string,
    p: PeriodRow,
    today: IsoDay,
    took: (ms: number, n: number) => void = () => {},
    limits: ChunkLimits = PERIOD_FACTS,
  ): Promise<number> {
    const last = p.end < today ? p.end : today;
    const kept = p.end < today ? await this.keepInputs(inTx, tenantId, p) : false;
    const people = await inTx(async (tx) => {
      const tz = await this.timezone(tx, tenantId);
      const r = await tx.$queryRaw<{ id: string }[]>`
        WITH e AS (SELECT ((${last}::date + 1)::timestamp AT TIME ZONE ${tz}) AS at)
        SELECT DISTINCT a.user_id::text AS id FROM (${this.assignedSql(tenantId, Prisma.sql`(SELECT at FROM e)`)}) a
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
      const size = this.block.get(key) ?? limits.first;
      // the last block (i = people.length) holds the customers without a person, in slices of customer ids
      const block = i < people.length ? people.slice(i, i + size) : null;
      const t0 = performance.now();
      written += block
        ? await inTx((tx) => this.writeBlock(tx, tenantId, p, last, block, kept))
        : await this.writeNobody(inTx, tenantId, p, last, kept);
      const ms = performance.now() - t0;
      took(ms, block?.length ?? 0);
      if (block) {
        const now = { size: block.length, ms };
        const n = nextBlock(this.lastBlock.get(key) ?? null, now, limits);
        this.block.set(key, n.size);
        this.lastBlock.set(key, n.ref);
        i += block.length;
      } else break;
    }
    return written;
  }

  /**
   * §2.4 (v2.2): the first run after the end of a period keeps, for every customer, whether it was active and its
   * interval (in chunks of customers, short transactions); the period reads them once they are complete.
   */
  async keepInputs(inTx: StepTx, tenantId: string, p: PeriodRow): Promise<boolean> {
    const done = await inTx(
      async (tx) =>
        (
          await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM kpi_period_kept WHERE period_id = ${p.id}::uuid`
        )[0]!.n > 0n,
    );
    if (done) return true;
    let after = '00000000-0000-0000-0000-000000000000';
    const tz = await inTx((tx) => this.timezone(tx, tenantId));
    const endAt = Prisma.sql`((${p.end}::date + 1)::timestamp AT TIME ZONE ${tz})`;
    for (;;) {
      const n = await inTx(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          -- the short lists are read once, as in blockCte
          WITH freq AS MATERIALIZED (
            SELECT mv.code, (mv.metadata ->> 'everyNDays')::int AS days FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
             WHERE ml.key = 'visit_frequency' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
               AND (mv.metadata ->> 'everyNDays') ~ '^[0-9]+$'),
          cls AS MATERIALIZED (
            SELECT mv.code, mv.metadata ->> 'visitFrequency' AS freq FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
             WHERE ml.key = 'customer_class' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL),
          active AS MATERIALIZED (
            SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
             WHERE ml.key = 'customer_status' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
               AND (mv.metadata ->> 'active')::boolean IS TRUE),
          c0 AS (
            SELECT c.* FROM customers c
             WHERE c.deleted_at IS NULL AND c.created_at < ${endAt} AND c.id > ${after}::uuid ORDER BY c.id LIMIT 5000),
          c AS (${this.stateSql(Prisma.sql`c0`, endAt)}),
          ins AS (
          INSERT INTO kpi_period_inputs (tenant_id, period_id, customer_id, active, every_days)
          -- a customer without a status (or created after the end: no history row holds its status) is not active
          SELECT ${tenantId}::uuid, ${p.id}::uuid, c.id, COALESCE(c.status IN (SELECT code FROM active), false),
                 COALESCE(c.visit_every_days, f1.days, f2.days)
            FROM c LEFT JOIN freq f1 ON f1.code = c.visit_frequency
            LEFT JOIN cls ON cls.code = c.customer_class
            LEFT JOIN freq f2 ON f2.code = cls.freq
          ON CONFLICT DO NOTHING)
          SELECT c.id::text FROM c`;
        if (!rows.length) {
          await tx.$executeRaw`INSERT INTO kpi_period_kept (tenant_id, period_id) VALUES (${tenantId}::uuid, ${p.id}::uuid)
                               ON CONFLICT DO NOTHING`;
          return 0;
        }
        after = rows.map((r) => r.id).reduce((a, b) => (a > b ? a : b));
        return rows.length;
      });
      if (!n) return true;
    }
  }

  /**
   * The customer's own fields (status, interval, class) as of the instant `at`: a change made later is taken back
   * (customer_history). `from`: a relation of customers.
   */
  private stateSql(from: Prisma.Sql, at: Prisma.Sql, more = Prisma.empty): Prisma.Sql {
    return Prisma.sql`
      SELECT c0.id, ${more}
             CASE WHEN h.status IS NULL THEN c0.status ELSE h.status #>> '{}' END AS status,
             CASE WHEN h.visit_frequency IS NULL THEN c0.visit_frequency ELSE h.visit_frequency #>> '{}' END AS visit_frequency,
             CASE WHEN h.visit_every_days IS NULL THEN c0.visit_every_days
                  ELSE (h.visit_every_days #>> '{}')::int END AS visit_every_days,
             CASE WHEN h.customer_class IS NULL THEN c0.customer_class ELSE h.customer_class #>> '{}' END AS customer_class
        FROM ${from} c0 LEFT JOIN LATERAL (
          SELECT (array_agg(ch -> 'from' ORDER BY x.created_at, x.version) FILTER (WHERE ch ->> 'field' = 'status'))[1] AS status,
                 (array_agg(ch -> 'from' ORDER BY x.created_at, x.version) FILTER (WHERE ch ->> 'field' = 'visitFrequency'))[1] AS visit_frequency,
                 (array_agg(ch -> 'from' ORDER BY x.created_at, x.version) FILTER (WHERE ch ->> 'field' = 'visitEveryDays'))[1] AS visit_every_days,
                 (array_agg(ch -> 'from' ORDER BY x.created_at, x.version) FILTER (WHERE ch ->> 'field' = 'customerClass'))[1] AS customer_class
            FROM customer_history x CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN jsonb_typeof(x.changes) = 'array' THEN x.changes ELSE '[]'::jsonb END) ch
           WHERE x.customer_id = c0.id AND x.created_at >= ${at}) h ON true`;
  }

  private async timezone(tx: Tx, tenantId: string): Promise<string> {
    const [t] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = ${tenantId}::uuid`;
    return t?.timezone ?? 'UTC';
  }

  /**
   * (customer, user_id, territory_node_id) at the instant `at` (end of the last day): the assignment history when the
   * customer has one, else the customer's current columns.
   */
  private assignedSql(
    tenantId: string,
    at: Prisma.Sql,
    people: string[] | null = null,
    slice: Customers | null = null,
  ): Prisma.Sql {
    // a block of people reads only their customers, found through the two indexes the person can come from
    // (customers.assigned_user_id, customer_assignments.user_id) — the cost of a block follows its size (review W1).
    // Each is then read by its id (LIMIT 1 keeps it a look-up): without statistics the list was compared with every
    // customer of the organization, 6 of 6.5 s for 200 people
    const from = people
      ? Prisma.sql`(SELECT c2.* FROM (SELECT c1.id FROM customers c1
                                       WHERE c1.tenant_id = ${tenantId}::uuid AND c1.assigned_user_id = ANY(${people}::uuid[])
                                      UNION
                                      SELECT z.customer_id FROM customer_assignments z
                                       WHERE z.tenant_id = ${tenantId}::uuid AND z.user_id = ANY(${people}::uuid[])) k
                     CROSS JOIN LATERAL (SELECT c3.* FROM customers c3
                                          WHERE c3.tenant_id = ${tenantId}::uuid AND c3.id = k.id LIMIT 1) c2) c`
      : slice
        ? Prisma.sql`(SELECT c.* FROM customers c WHERE c.tenant_id = ${tenantId}::uuid AND ${
            'only' in slice
              ? Prisma.sql`c.id = ${slice.only}::uuid`
              : Prisma.sql`c.id > ${slice.after}::uuid AND c.id <= ${slice.upto}::uuid`
          }) c`
        : Prisma.sql`customers c`;
    return Prisma.sql`
      SELECT c.id, c.created_at, c.status, c.visit_frequency, c.visit_every_days, c.customer_class,
             CASE WHEN h.found THEN ca.user_id ELSE c.assigned_user_id END AS user_id,
             CASE WHEN h.found THEN ca.territory_node_id ELSE c.territory_node_id END AS territory_node_id
        FROM ${from}
        LEFT JOIN LATERAL (SELECT x.user_id, x.territory_node_id FROM customer_assignments x
                            WHERE x.tenant_id = ${tenantId}::uuid AND x.customer_id = c.id AND x.valid_from < ${at}
                              AND (x.valid_to IS NULL OR x.valid_to >= ${at})
                            ORDER BY x.valid_from DESC LIMIT 1) ca ON true
        -- one probe per customer (LIMIT 1), never a scan of all assignments
        CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM customer_assignments y
                                            WHERE y.tenant_id = ${tenantId}::uuid AND y.customer_id = c.id LIMIT 1) AS found) h
       WHERE c.tenant_id = ${tenantId}::uuid AND c.deleted_at IS NULL AND c.created_at < ${at}`;
  }

  /**
   * The customers of a block with due / visited / planned (CTE chain ending in `d`): a block of people, or
   * (`null`) the customers without a person — all of them, or one slice by customer id; 'ALL' = every customer. `kept`:
   * true = the inputs kept at the end of the period, 'HISTORY' = a finished range without kept inputs (the customer's
   * own fields are taken back to its last day), false = the fields of today (a running range). `visits`: COUNTED reads
   * only the visits that can change due, visited and planned; then `last_before` and `last_visit` are empty for a
   * customer whose visits are all older. Whoever reads one of them (RPT-10) leaves it at ALL.
   */
  private async blockCte(
    tx: Tx,
    tenantId: string,
    p: PeriodRow,
    last: IsoDay,
    people: string[] | null | 'ALL',
    kept: boolean | 'HISTORY',
    slice: Customers | null = null,
    visits: 'ALL' | 'COUNTED' = 'ALL',
  ): Promise<Prisma.Sql> {
    const tz = await this.timezone(tx, tenantId);
    const live = await livePlanKeys(tx);
    const who =
      people === 'ALL'
        ? Prisma.sql`TRUE`
        : people
          ? Prisma.sql`a.user_id = ANY(${people}::uuid[])`
          : Prisma.sql`a.user_id IS NULL`;
    const endAt = Prisma.sql`((${p.end}::date + 1)::timestamp AT TIME ZONE ${tz})`;
    // A visit that lies a whole interval or more before the end leaves the customer due, as no visit at all does: every
    // visit ever made was read and sorted for that. The interval is the one `d` compares with, of this customer in this
    // statement. Without one, or when it reaches further back than dates go, there is no limit.
    const counted = Prisma.sql`AND v.planned_date > CASE
           WHEN cc.every IS NULL OR cc.every > ${p.end}::date - DATE '0001-01-01' THEN DATE '-infinity'
           ELSE LEAST(${p.start}::date - 1, ${p.end}::date - cc.every) END`;
    return Prisma.sql`
      WITH e AS (SELECT ((${last}::date + 1)::timestamp AT TIME ZONE ${tz}) AS at, ((${p.end}::date + 1)::timestamp AT TIME ZONE ${tz}) AS end_at),
      -- short lists, read once: put into the joins they were read again for every customer when the tables had no
      -- statistics (5.5 of 7.3 s for 50 000 customers of a finished period)
      freq AS MATERIALIZED (
        SELECT mv.code, (mv.metadata ->> 'everyNDays')::int AS days FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'visit_frequency' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
           AND (mv.metadata ->> 'everyNDays') ~ '^[0-9]+$'),
      cls AS MATERIALIZED (
        SELECT mv.code, mv.metadata ->> 'visitFrequency' AS freq FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'customer_class' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL),
      active AS MATERIALIZED (
        SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'customer_status' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
           AND (mv.metadata ->> 'active')::boolean IS TRUE),
      done AS MATERIALIZED (
        SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
      a AS (${this.assignedSql(tenantId, Prisma.sql`(SELECT at FROM e)`, people === 'ALL' ? null : people, slice)}),
      cc AS (${
        kept === true
          ? Prisma.sql`
        SELECT a.user_id, a.territory_node_id, a.id, k.every_days AS every,
               a.created_at < (SELECT end_at FROM e) AS exists_in_period
          FROM a
          -- one probe per customer through the key (review P11-B43): right after a period ends the new rows have no
          -- statistics yet, and a hash join over all kept inputs took 17–28 s in one write transaction
          CROSS JOIN LATERAL (SELECT i.active, i.every_days FROM kpi_period_inputs i
                               WHERE i.tenant_id = ${tenantId}::uuid AND i.period_id = ${p.id}::uuid AND i.customer_id = a.id
                               LIMIT 1) k
         WHERE ${who} AND k.active`
          : Prisma.sql`
        SELECT a.user_id, a.territory_node_id, a.id,
               COALESCE(a.visit_every_days, f1.days, f2.days) AS every,
               a.created_at < (SELECT end_at FROM e) AS exists_in_period
          -- the fields come with the customer that was read already: joined to all customers once more, they were
          -- compared pair by pair without statistics
          FROM ${
            kept === 'HISTORY'
              ? Prisma.sql`(${this.stateSql(
                  Prisma.sql`a`,
                  endAt,
                  Prisma.sql`c0.user_id, c0.territory_node_id, c0.created_at,`,
                )})`
              : Prisma.sql`a`
          } a
          LEFT JOIN freq f1 ON f1.code = a.visit_frequency
          LEFT JOIN cls ON cls.code = a.customer_class
          LEFT JOIN freq f2 ON f2.code = cls.freq
         WHERE ${who} AND a.status IN (SELECT code FROM active)`
      }),
      -- the visits of a customer are read through the customer, one pass each: as a list of its own, joined afterwards, it
      -- was read again for every customer when the tables had no statistics yet (after an import: 20 s for 381 customers)
      m AS (
        SELECT cc.*, dg.last_before, COALESCE(dg.visited, false) AS visited, dg.visits, dg.last_visit,
               EXISTS (SELECT 1 FROM plan_items i JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL
                         AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
                         AND (pl.workflow_version || ':' || pl.status) = ANY(${live}::text[])
                        WHERE i.customer_id = cc.id AND i.item_type = 'VISIT' AND i.deleted_at IS NULL
                          AND i.state <> 'CANCELLED' AND i.date BETWEEN ${p.start}::date AND ${p.end}::date) AS planned
          FROM cc CROSS JOIN LATERAL (
            SELECT max(v.planned_date) FILTER (WHERE v.planned_date < ${p.start}::date) AS last_before,
                   bool_or(v.planned_date >= ${p.start}::date) AS visited,
                   count(*) FILTER (WHERE v.planned_date >= ${p.start}::date) AS visits,
                   max(v.planned_date) FILTER (WHERE v.planned_date <= ${last}::date) AS last_visit
              FROM visits v
             WHERE v.tenant_id = ${tenantId}::uuid AND v.customer_id = cc.id AND v.deleted_at IS NULL
               ${visits === 'COUNTED' ? counted : Prisma.empty} AND v.planned_date <= ${p.end}::date
               AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
               AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status)) dg),
      d AS (
        SELECT m.*, (m.every IS NOT NULL AND m.exists_in_period
                     AND (m.last_before IS NULL OR m.last_before + m.every <= ${p.end}::date)) AS due
          FROM m)`;
  }

  /**
   * `d` of blockCte counted per person and customer territory (`g`), each with the person's place in the organization on
   * day `last` (`po`). Counted first, then one look-up per row through the index of the person: as a list of all places,
   * joined to every customer, it was read again for each of them when the tables had no statistics yet (19 of 21 s for
   * 50 000 customers right after an import).
   */
  private countedSql(tenantId: string, last: IsoDay): Prisma.Sql {
    return Prisma.sql`(SELECT d.user_id, d.territory_node_id AS customer_territory_node_id, ${COVERAGE_COUNTS}
                         FROM d GROUP BY d.user_id, d.territory_node_id) g
        LEFT JOIN LATERAL (SELECT a2.node_id FROM node_user_assignments a2
                            WHERE a2.tenant_id = ${tenantId}::uuid AND a2.user_id = g.user_id
                              AND a2.tree_key = ${REPORTING_TREE} AND a2.is_primary AND a2.effective_from <= ${last}::date
                              AND (a2.effective_to IS NULL OR a2.effective_to >= ${last}::date)
                            ORDER BY a2.effective_from DESC, a2.created_at DESC LIMIT 1) po ON true`;
  }

  /**
   * Coverage of ANY range of days (§2.1 "calculated on request"), with the rules of the stored periods: a relation with
   * the columns of kpi_period_facts. `last` = its last day, or today while it runs. Reads only. With `person` only that
   * person's rows, from their customers alone: the phone asks for it, and all customers of a large organization take
   * more than a second.
   */
  async rangeSql(
    tx: Tx,
    tenantId: string,
    d: { from: IsoDay; to: IsoDay },
    last: IsoDay,
    person: string | null = null,
  ): Promise<Prisma.Sql> {
    const p = { id: '', kind: 'RANGE', start: d.from, end: d.to };
    const who = person ? [person] : 'ALL';
    const cte = await this.blockCte(tx, tenantId, p, last, who, last < d.to ? false : 'HISTORY', null, 'COUNTED');
    return Prisma.sql`(${cte}
      SELECT g.user_id, g.customer_territory_node_id, po.node_id AS org_node_id, g.coverage_due, g.coverage_visited,
             g.coverage_planned, g.visited_not_due, g.no_frequency
        FROM ${this.countedSql(tenantId, last)})`;
  }

  /** Coverage of ONE customer in a range of days: due and visited by the rules of `rangeSql` (the card with this filter). */
  async customerCoverage(
    tx: Tx,
    tenantId: string,
    d: { from: IsoDay; to: IsoDay },
    last: IsoDay,
    customerId: string,
  ): Promise<{ due: boolean; visited: boolean; userId: string | null }> {
    const p = { id: '', kind: 'RANGE', start: d.from, end: d.to };
    const only = { only: customerId };
    const cte = await this.blockCte(tx, tenantId, p, last, 'ALL', last < d.to ? false : 'HISTORY', only, 'COUNTED');
    const [r] = await tx.$queryRaw<{ due: boolean; visited: boolean; userId: string | null }[]>`${cte}
      SELECT d.due, d.visited, d.user_id::text AS "userId" FROM d`;
    return r ?? { due: false, visited: false, userId: null };
  }

  /**
   * The customers behind the coverage of these days, one row each (RPT-10): the same rule and the same inputs as the
   * figure, also those that were kept when a week or month ended. `day` is the last counted day: person and territory are
   * those of that day.
   */
  async customersSql(tx: Tx, tenantId: string, d: { from: IsoDay; to: IsoDay }, today: IsoDay): Promise<Prisma.Sql> {
    const last = d.to < today ? d.to : today;
    const [kept] = await tx.$queryRaw<PeriodRow[]>`
      SELECT pp.id::text, pp.kind, pp.start_date::text AS start, pp.end_date::text AS "end"
        FROM planning_periods pp JOIN kpi_period_kept k ON k.period_id = pp.id
       WHERE pp.kind IN ('WEEK', 'MONTH') AND pp.start_date = ${d.from}::date AND pp.end_date = ${d.to}::date
       ORDER BY pp.kind LIMIT 1`;
    const p = kept ?? { id: '', kind: 'RANGE', start: d.from, end: d.to };
    const cte = await this.blockCte(tx, tenantId, p, last, 'ALL', kept ? true : last < d.to ? false : 'HISTORY');
    return Prisma.sql`(${cte}
      SELECT d.id AS customer_id, d.user_id, d.territory_node_id, ${last}::date AS day, d.every, d.last_before,
             d.visits, d.last_visit, d.visited, d.due
        FROM d WHERE d.exists_in_period)`;
  }

  /** Rows of one block (people, or `null` = customers without a person) for one period: replaced in one statement pair. */
  async writeBlock(
    tx: Tx,
    tenantId: string,
    p: PeriodRow,
    last: IsoDay,
    people: string[] | null,
    kept = false,
  ): Promise<number> {
    // the same lock as every other writer of facts (§2.6): the organization shared, then the block's people; the block
    // of customers without a person has a key of its own (two calculations of it at once ended in 23505 on
    // kpi_period_facts_key without the job's session lock — review of 6bb6db4)
    await lockFactPeople(tx, tenantId, people ?? [NOBODY]);
    const cte = await this.blockCte(tx, tenantId, p, last, people, kept, null, 'COUNTED');
    await tx.$executeRaw`
      DELETE FROM kpi_period_facts f WHERE f.period_id = ${p.id}::uuid AND f.edition = 'LIVE'
         AND ${people ? Prisma.sql`f.user_id = ANY(${people}::uuid[])` : Prisma.sql`f.user_id IS NULL`}`;
    return tx.$executeRaw`
      ${cte}
      INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, customer_territory_node_id, edition, org_node_id,
        coverage_due, coverage_visited, coverage_planned, visited_not_due, no_frequency, computed_at)
      SELECT ${tenantId}::uuid, ${p.id}::uuid, g.user_id, g.customer_territory_node_id, 'LIVE', po.node_id,
             g.coverage_due, g.coverage_visited, g.coverage_planned, g.visited_not_due, g.no_frequency, clock_timestamp()
        FROM ${this.countedSql(tenantId, last)}`;
  }

  /**
   * The LIVE rows of these people for one period, calculated and not written (the preview of an open week, B4b): the
   * same statement as {@link writeBlock} into a table of the caller's (`into`, a temporary table with the columns of
   * kpi_period_facts). Takes no lock: it changes no stored fact.
   */
  async blockInto(
    tx: Tx,
    tenantId: string,
    p: PeriodRow,
    last: IsoDay,
    people: string[],
    into: string,
  ): Promise<number> {
    if (!people.length) return 0;
    const cte = await this.blockCte(tx, tenantId, p, last, people, false, null, 'COUNTED');
    return tx.$executeRaw`
      ${cte}
      INSERT INTO ${Prisma.raw(into)} (tenant_id, period_id, user_id, customer_territory_node_id, edition, org_node_id,
        coverage_due, coverage_visited, coverage_planned, visited_not_due, no_frequency, computed_at)
      SELECT ${tenantId}::uuid, ${p.id}::uuid, g.user_id, g.customer_territory_node_id, 'LIVE', po.node_id,
             g.coverage_due, g.coverage_visited, g.coverage_planned, g.visited_not_due, g.no_frequency, clock_timestamp()
        FROM ${this.countedSql(tenantId, last)}`;
  }

  /**
   * The customers without a person (review should): their counts are read in slices of customer ids, each a short
   * read-only transaction (one statement over every customer of a large organization took 8.6 s), added up here, and
   * written in one short transaction. A customer that moves between two slices may count in neither or both until the
   * next run (every 30 minutes); the period's rows are never seen half written.
   */
  async writeNobody(inTx: StepTx, tenantId: string, p: PeriodRow, last: IsoDay, kept: boolean): Promise<number> {
    const sums = new Map<string, number[]>();
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const upto = await inTx(async (tx) => {
        const [b] = await tx.$queryRaw<{ upto: string | null }[]>`
          SELECT x.id::text AS upto FROM (SELECT c.id FROM customers c WHERE c.tenant_id = ${tenantId}::uuid
            AND c.id > ${after}::uuid ORDER BY c.id LIMIT ${this.nobodySlice}) x ORDER BY x.id DESC LIMIT 1`;
        if (!b?.upto) return null;
        const cte = await this.blockCte(tx, tenantId, p, last, null, kept, { after, upto: b.upto }, 'COUNTED');
        const rows = await tx.$queryRaw<{ t: string | null; n: number[] }[]>`
          ${cte}
          SELECT d.territory_node_id::text AS t,
                 ARRAY[count(*) FILTER (WHERE due), count(*) FILTER (WHERE due AND visited),
                       count(*) FILTER (WHERE due AND planned),
                       count(*) FILTER (WHERE every IS NOT NULL AND exists_in_period AND NOT due AND visited),
                       count(*) FILTER (WHERE every IS NULL AND exists_in_period)]::int[] AS n
            FROM d GROUP BY d.territory_node_id`;
        for (const r of rows) {
          const k = r.t ?? '';
          const cur = sums.get(k) ?? [0, 0, 0, 0, 0];
          sums.set(
            k,
            cur.map((v, x) => v + Number(r.n[x])),
          );
        }
        return b.upto;
      });
      if (!upto) break;
      after = upto;
    }
    return inTx(async (tx) => {
      await lockFactPeople(tx, tenantId, [NOBODY]);
      await tx.$executeRaw`
        DELETE FROM kpi_period_facts f WHERE f.period_id = ${p.id}::uuid AND f.edition = 'LIVE' AND f.user_id IS NULL`;
      // the last block of the period: from now on its rows are complete (§2.6 v2.5)
      await tx.$executeRaw`
        INSERT INTO kpi_period_calculated (tenant_id, period_id, calculated_at)
        VALUES (${tenantId}::uuid, ${p.id}::uuid, clock_timestamp())
        ON CONFLICT (tenant_id, period_id) DO UPDATE SET calculated_at = EXCLUDED.calculated_at`;
      if (!sums.size) return 0;
      const keys = [...sums.keys()];
      const col = (x: number) => keys.map((k) => sums.get(k)![x]!);
      return tx.$executeRaw`
        INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, customer_territory_node_id, edition, org_node_id,
          coverage_due, coverage_visited, coverage_planned, visited_not_due, no_frequency, computed_at)
        SELECT ${tenantId}::uuid, ${p.id}::uuid, NULL, NULLIF(x.t, '')::uuid, 'LIVE', NULL, x.a, x.b, x.c, x.d, x.e,
               clock_timestamp()
          FROM unnest(${keys}::text[], ${col(0)}::int[], ${col(1)}::int[], ${col(2)}::int[], ${col(3)}::int[],
                      ${col(4)}::int[]) AS x(t, a, b, c, d, e)`;
    });
  }
}
