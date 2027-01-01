import { Injectable } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { isDynMeasure, measureOf } from '../kpi/catalogue.js';
import { B3B_COLUMNS } from './facts-sql.js';

/**
 * Sums of the facts for a subject and period (PHASE11_CONTRACT §2.8, B3b): what the answers of B4a add up. Values are
 * strings from PostgreSQL `numeric` (never a binary number). A NODE is the sum of the facts whose placement of THAT day
 * lies in the node's subtree on that day (`hierarchy_closure_history`); a tree whose history is not filled yet answers
 * `building` instead of a partial sum (§2.2).
 */
export type FactSubject =
  { kind: 'ORG' } | { kind: 'USER'; ids: string[] } | { kind: 'NODE'; treeKey: string; ids: string[] };
/** measure → numeric text; null = no value (a source not calculated yet, or no data that day) */
export type Sums = Record<string, string | null>;
export type SumsAnswer = { building?: { from: IsoDay }; rows: Map<string, Sums> };

export type Filled = {
  from: IsoDay | null;
  until: IsoDay | null;
  done: boolean;
  deleted: IsoDay | null;
  emptied: IsoDay | null;
};

const COLUMN = /^[a-z_]+$/;

@Injectable()
export class FactsReader {
  /**
   * The frontier of the backfill (B3d, §2.6, P11-C45): days from `from` on hold facts; an older day answers BUILDING
   * while `done` is false, a day before `until` is never filled (RETENTION). `from` null = the backfill has not begun (every day before yesterday is BUILDING).
   * `deleted` / `emptied`: retention deleted the facts / emptied the location figures of the days before it.
   */
  async filled(tx: Tx): Promise<Filled> {
    const [r] = await tx.$queryRaw<Filled[]>`
      SELECT backfill_from::text AS "from", backfill_until::text AS "until", backfill_done_at IS NOT NULL AS done,
             facts_deleted_before::text AS deleted, gps_emptied_before::text AS emptied
        FROM kpi_fact_state`;
    return r ?? { from: null, until: null, done: false, deleted: null, emptied: null };
  }

  /** Is the closure history of the tree complete (no fill waiting, §13.B2)? */
  async treeReady(tx: Tx, treeKey: string): Promise<boolean> {
    const [r] = await tx.$queryRaw<{ waiting: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM hierarchy_closure_history_fill f
                      WHERE f.tree_key = ${treeKey} AND f.done_at IS NULL) AS waiting`;
    return !r?.waiting;
  }

  /**
   * Column names are positions (`m0`, `m1`, … and `x0` … for the newest day without a `dyn` key): PostgreSQL cuts a
   * name after 63 bytes, and a `field:` key can be longer (review N2). {@link daily} maps them back to the keys.
   */
  private select(measures: string[]): Prisma.Sql {
    const parts = measures.map((m, i) => {
      const x = measureOf(m);
      if (!x || x.grain !== 'DAY') throw new Error(`not a daily measure: ${m}`);
      const as = Prisma.raw(`"m${i}"`);
      // a day that does not hold the key is not calculated for it yet (§2.2 v2.2): `building`, never 0
      if (isDynMeasure(m))
        return Prisma.sql`COALESCE(sum((f.dyn ->> ${m})::numeric), 0)::text AS ${as},
                          max(f.date) FILTER (WHERE NOT (f.dyn ? ${m}))::text AS ${Prisma.raw(`"x${i}"`)}`;
      if (!COLUMN.test(m)) throw new Error(`bad measure: ${m}`);
      // every column is written for every computed person-day (0 = none, v2.3); a source column stays NULL only where
      // retention deleted its source: ONE such day makes the sum of the period null (§2.6 RETENTION), never a partial
      // sum and never 0 — and a subject without any row reads 0
      if (!(B3B_COLUMNS as readonly string[]).includes(m)) {
        const col = Prisma.sql`f.${Prisma.raw(m)}`;
        return Prisma.sql`CASE WHEN count(f.date) = 0 THEN '0' WHEN count(${col}) < count(f.date) THEN NULL
                               ELSE sum(${col})::text END AS ${as}`;
      }
      return Prisma.sql`COALESCE(sum(f.${Prisma.raw(m)}), 0)::text AS ${as}`;
    });
    return Prisma.join(parts, ', ');
  }

  /** Daily measures summed over [from, to] (LIVE), one row per subject id ('ORG' for the organization). */
  async daily(tx: Tx, s: FactSubject, from: IsoDay, to: IsoDay, measures: string[]): Promise<SumsAnswer> {
    const cols = this.select(measures);
    const rows = new Map<string, Sums>();
    let missing: IsoDay | null = null;
    const put = (list: Record<string, string | null>[]) => {
      for (const r of list) {
        const rest: Sums = {};
        measures.forEach((m, n) => {
          const day = r[`x${n}`];
          rest[m] = day ? null : (r[`m${n}`] ?? null);
          if (day && (!missing || day > missing)) missing = day;
        });
        rows.set(r.k!, rest);
      }
    };
    const answer = (): SumsAnswer => (missing ? { building: { from: addDays(missing, 1) }, rows } : { rows });
    if (s.kind === 'ORG') {
      put(
        await tx.$queryRaw`SELECT 'ORG' AS k, ${cols} FROM kpi_daily_facts f
                              WHERE f.edition = 'LIVE' AND f.date BETWEEN ${from}::date AND ${to}::date`,
      );
    } else if (s.kind === 'USER') {
      put(
        await tx.$queryRaw`SELECT u.id::text AS k, ${cols} FROM unnest(${s.ids}::uuid[]) u(id)
                               LEFT JOIN kpi_daily_facts f ON f.user_id = u.id AND f.edition = 'LIVE'
                                    AND f.date BETWEEN ${from}::date AND ${to}::date
                              GROUP BY u.id`,
      );
    } else {
      if (!(await this.treeReady(tx, s.treeKey))) return { building: { from: addDays(to, 1) }, rows };
      const place = s.treeKey === TERRITORY_TREE ? Prisma.sql`f.territory_node_id` : Prisma.sql`f.org_node_id`;
      put(
        await tx.$queryRaw`SELECT n.id::text AS k, ${cols} FROM unnest(${s.ids}::uuid[]) n(id)
                               LEFT JOIN hierarchy_closure_history h ON h.ancestor_id = n.id AND h.tree_key = ${s.treeKey}
                                    AND h.valid_from <= ${to}::date AND (h.valid_to IS NULL OR h.valid_to > ${from}::date)
                               LEFT JOIN kpi_daily_facts f ON f.edition = 'LIVE' AND ${place} = h.descendant_id
                                    AND f.date BETWEEN GREATEST(h.valid_from, ${from}::date)
                                                   AND LEAST(COALESCE(h.valid_to - 1, ${to}::date), ${to}::date)
                              GROUP BY n.id`,
      );
    }
    return answer();
  }

  /**
   * Period measures of one period (LIVE): reporting nodes and persons add the rows by PERSON (and that person's place
   * on the last day), territory nodes by the CUSTOMER's territory, ORG all rows (§2.4).
   */
  async period(tx: Tx, s: FactSubject, periodId: string, last: IsoDay, measures: string[]): Promise<SumsAnswer> {
    for (const m of measures)
      if (measureOf(m)?.grain !== 'PERIOD' || !COLUMN.test(m)) throw new Error(`not a period measure: ${m}`);
    const cols = Prisma.join(
      measures.map((m) => Prisma.sql`COALESCE(sum(f.${Prisma.raw(m)}), 0)::text AS ${Prisma.raw(`"${m}"`)}`),
      ', ',
    );
    const rows = new Map<string, Sums>();
    const put = (list: Record<string, string | null>[]) => {
      for (const r of list) {
        const { k, ...rest } = r;
        rows.set(k!, rest);
      }
    };
    if (s.kind === 'ORG') {
      put(
        await tx.$queryRaw`SELECT 'ORG' AS k, ${cols} FROM kpi_period_facts f
                              WHERE f.period_id = ${periodId}::uuid AND f.edition = 'LIVE'`,
      );
    } else if (s.kind === 'USER') {
      put(
        await tx.$queryRaw`SELECT u.id::text AS k, ${cols} FROM unnest(${s.ids}::uuid[]) u(id)
                               LEFT JOIN kpi_period_facts f ON f.user_id = u.id AND f.period_id = ${periodId}::uuid
                                    AND f.edition = 'LIVE'
                              GROUP BY u.id`,
      );
    } else {
      if (!(await this.treeReady(tx, s.treeKey))) return { building: { from: addDays(last, 1) }, rows };
      const place = s.treeKey === REPORTING_TREE ? Prisma.sql`f.org_node_id` : Prisma.sql`f.customer_territory_node_id`;
      put(
        await tx.$queryRaw`SELECT n.id::text AS k, ${cols} FROM unnest(${s.ids}::uuid[]) n(id)
                               LEFT JOIN hierarchy_closure_history h ON h.ancestor_id = n.id AND h.tree_key = ${s.treeKey}
                                    AND h.valid_from <= ${last}::date AND (h.valid_to IS NULL OR h.valid_to > ${last}::date)
                               LEFT JOIN kpi_period_facts f ON f.period_id = ${periodId}::uuid AND f.edition = 'LIVE'
                                    AND ${place} = h.descendant_id
                              GROUP BY n.id`,
      );
    }
    return { rows };
  }
}
