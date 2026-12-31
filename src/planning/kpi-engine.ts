import { Injectable } from '@nestjs/common';
import { type IsoDay, todayIn } from '../common/dates.js';
import { Prisma } from '../generated/prisma/client.js';
import { visitPlannedSql } from '../visits/visit-counts.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import { KPI_TERM_LABELS } from '../insights/term-labels.js';
import { termsOf, withTerms } from '../masters/term-text.js';
import type { Tx } from '../prisma/prisma.service.js';
import { masterValues } from './planning-masters.js';
import { visitFormValueSql } from './visit-form-value.js';
import { orElse } from '../prisma/or-else.js';

export type Subject = { kind: 'NODE' | 'USER'; id: string };
export type KpiDef = {
  code: string;
  labels: Record<string, string>;
  unit: string;
  aggregation: string;
  definition: Record<string, unknown>;
};
/** Base measures of a subject and period (one pass of SQL), named as KPI definitions reference them. */
export type Measures = Record<string, number>;

const n = (v: unknown): number => (v == null ? 0 : Number(v));
const ratio = (a: number, b: number): number | null => (b > 0 ? Math.round((a / b) * 10000) / 100 : null);

export const subjectKey = (s: Subject): string => `${s.kind}:${s.id}`;

/**
 * (k = subjectKey, user_id, d0, d1): the days of [from, to] on which the work of a person counts for the subject (one
 * statement for many subjects). A person: every day. A node: the days of the primary place in its subtree, by the
 * structure OF THAT DAY (PHASE11_CONTRACT X3): whoever changes team counts each day once, in the team of that day.
 * `history` = the closure history of the reporting tree is filled; until then (the first minutes after an upgrade)
 * today's tree answers, as before.
 */
export function subjectDaysSql(subjects: Subject[], from: IsoDay, to: IsoDay, history: boolean): Prisma.Sql {
  const users = subjects.filter((s) => s.kind === 'USER');
  const nodes = subjects.filter((s) => s.kind === 'NODE');
  const tree = history
    ? Prisma.sql`SELECT descendant_id, ancestor_id, valid_from AS d0, COALESCE(valid_to - 1, ${to}::date) AS d1
                   FROM hierarchy_closure_history WHERE tree_key = ${REPORTING_TREE}`
    : Prisma.sql`SELECT descendant_id, ancestor_id, ${from}::date AS d0, ${to}::date AS d1 FROM hierarchy_closure`;
  return Prisma.sql`
    SELECT x.k, x.id AS user_id, ${from}::date AS d0, ${to}::date AS d1
      FROM unnest(${users.map(subjectKey)}::text[], ${users.map((s) => s.id)}::uuid[]) AS x(k, id)
    UNION ALL
    SELECT * FROM (
      SELECT x.k, a.user_id, GREATEST(h.d0, a.effective_from, ${from}::date) AS d0,
             LEAST(h.d1, COALESCE(a.effective_to, ${to}::date), ${to}::date) AS d1
        FROM unnest(${nodes.map(subjectKey)}::text[], ${nodes.map((s) => s.id)}::uuid[]) AS x(k, id)
        JOIN (${tree}) h ON h.ancestor_id = x.id
        JOIN node_user_assignments a ON a.node_id = h.descendant_id
       WHERE a.tree_key = ${REPORTING_TREE} AND a.is_primary) z
     WHERE z.d0 <= z.d1`;
}

/**
 * SQL "planned work counted once" for a VISIT item `i` (one definition for the week summary / closure and the KPI
 * engine, review M6, P10-T1 / T2): live states count; a moved item (carried / rescheduled / reassigned) counts unless
 * its follow-up is counted too — in the same plan, or (an own daily plan's work, P10-T2) in the worker's weekly plan of
 * the week the item was planned in. Daily copies (`source_item_id`) are never a follow-up: they are not counted.
 * Callers count weekly items and own daily-plan items without `source_item_id` (`countedItemSql`).
 */
export function plannedOnceSql(i: Prisma.Sql, p: Prisma.Sql, liveKeys: readonly string[]): Prisma.Sql {
  // same plan: the follow-up of a move inside a plan; only an own daily plan's item (`p.kind = 'DAY'`) also looks in
  // the worker's weekly plan of its week — weekly items keep the cheap same-plan check (planning perf)
  return Prisma.sql`(${i}.state IN ('PLANNED', 'EXECUTED', 'MISSED', 'PENDING')
    OR (${i}.state IN ('CARRIED_FORWARD', 'RESCHEDULED', 'REASSIGNED')
        AND NOT EXISTS (
         SELECT 1 FROM plan_items f WHERE f.origin_item_id = ${orElse(`${i.sql}.origin_item_id`, `${i.sql}.id`)}
            AND f.plan_id = ${i}.plan_id AND f.id <> ${i}.id AND f.deleted_at IS NULL
            AND f.created_at >= ${i}.created_at)
        AND NOT (${p}.kind = 'DAY' AND EXISTS (
         SELECT 1 FROM plan_items f
           JOIN plans fw ON fw.id = f.plan_id AND fw.kind = 'WEEK' AND fw.owner_user_id = ${i}.user_id
                AND fw.deleted_at IS NULL
                -- review 3 E: only a weekly plan in force counts the follow-up (as the closure / KPI base)
                AND (fw.workflow_version || ':' || fw.status) = ANY(${liveKeys}::text[])
           JOIN planning_periods fwp ON fwp.id = fw.period_id
                AND fwp.start_date <= ${i}.date AND fwp.end_date >= ${i}.date
          WHERE f.origin_item_id = ${orElse(`${i.sql}.origin_item_id`, `${i.sql}.id`)} AND f.id <> ${i}.id
            AND f.deleted_at IS NULL AND f.source_item_id IS NULL AND f.created_at >= ${i}.created_at))))`;
}

/**
 * (version:state) keys of the plan workflow states in force (category IN_PROGRESS / DONE): the plans the week figures,
 * the closure and the KPI base count (draft, waiting for approval, returned / rejected and cancelled plans do not).
 */
export async function livePlanKeys(tx: Tx): Promise<string[]> {
  const rows = await tx.$queryRaw<{ k: string }[]>`
    SELECT wd.version || ':' || (st ->> 'code') AS k
      FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') st
     WHERE wd.key = 'plan' AND st ->> 'category' IN ('IN_PROGRESS', 'DONE')`;
  return rows.map((r) => r.k);
}

/**
 * SQL "item `i` of plan `p` is planned work of its own" (P10-T1): every weekly item, and items of own daily plans that
 * are not daily copies of a weekly item (`source_item_id`). One definition for the week summary and the KPI base.
 */
export function countedItemSql(i: Prisma.Sql, p: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(${p}.kind = 'WEEK' OR (${p}.kind = 'DAY' AND ${p}.origin = 'OWN' AND ${i}.source_item_id IS NULL))`;
}

/**
 * KPI engine (PHASE8_CONTRACT §4, BUILD_GUIDE I.7.1): base measures from plans, visits, visit outcome forms and
 * customers; every KPI value is derived from its organization definition (`definition.source`). Definitions of later
 * phases (attendance, tasks, tracking, claims, approvals) answer null until their data exists.
 */
@Injectable()
export class KpiEngine {
  /** Active KPIs; `also` = codes wanted even when they are switched off now (values frozen in a closed week). */
  async definitions(tx: Tx, also: string[] = []): Promise<KpiDef[]> {
    const rows = await tx.kpiDefinition.findMany({
      where: also.length ? { OR: [{ active: true }, { code: { in: also } }] } : { active: true },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    const terms = await termsOf(tx);
    return rows.map((r) => ({
      code: r.code,
      labels: withTerms((r.labels ?? {}) as Record<string, string>, KPI_TERM_LABELS.get(r.code), terms),
      unit: r.unit,
      aggregation: r.aggregation,
      definition: (r.definition ?? {}) as Record<string, unknown>,
    }));
  }

  async measures(tx: Tx, s: Subject, from: IsoDay, to: IsoDay, defs: KpiDef[]): Promise<Measures> {
    return (await this.measuresMany(tx, [s], from, to, defs)).get(subjectKey(s)) ?? {};
  }

  /**
   * Base measures of many subjects in one pass per source (review H7): subjects → the days of their users once, every
   * aggregate grouped by subject. Same definitions as the week closure (review H3 / M6): DONE-category visits, one form value
   * per visit (latest submission of each form), planned work counted once (moved work counts once).
   */
  async measuresMany(
    tx: Tx,
    subjects: Subject[],
    from: IsoDay,
    to: IsoDay,
    defs: KpiDef[],
    /** the organization's day (X15); tests give the day of their fixture */
    now?: IsoDay,
  ): Promise<Map<string, Measures>> {
    const out = new Map<string, Measures>();
    if (!subjects.length) return out;
    for (const s of subjects) out.set(subjectKey(s), {});
    const [org] = await tx.$queryRaw<{ timezone: string; history: boolean }[]>`
      SELECT t.timezone, NOT EXISTS (SELECT 1 FROM hierarchy_closure_history_fill f
                                      WHERE f.tree_key = ${REPORTING_TREE} AND f.done_at IS NULL) AS history
        FROM tenants t WHERE t.id = current_setting('app.current_tenant_id')::uuid`;
    const today = now ?? todayIn(org!.timezone);
    const su = subjectDaysSql(subjects, from, to, org!.history);
    const productive = [...(await masterValues(tx, 'visit_outcome')).values()]
      .filter((v) => v.metadata.productive === true)
      .map((v) => v.code);
    const outcomeCodes = [
      ...new Set(
        defs
          .filter((d) => d.definition.source === 'VISIT_OUTCOME' && typeof d.definition.outcome === 'string')
          .map((d) => d.definition.outcome as string),
      ),
    ];
    const add = (rows: Record<string, unknown>[]) => {
      for (const r of rows) {
        const m = out.get(String(r.k));
        if (!m) continue;
        for (const [k, val] of Object.entries(r)) if (k !== 'k') m[k] = n(val);
      }
    };
    add(
      await tx.$queryRaw<Record<string, unknown>[]>`
      WITH su AS (${su}),
      done AS (
        SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
      vv AS (
        SELECT v.id, v.user_id, v.planned_date AS date, v.customer_id, v.outcome, v.productive,
               EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status) AS is_done,
               ${visitPlannedSql(Prisma.sql`v`)} AS planned
          FROM visits v
         WHERE v.deleted_at IS NULL AND v.user_id IN (SELECT user_id FROM su)
           -- Phase 9 (§6.2): a rejected unplanned visit is kept for history, never counted
           AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
           AND v.planned_date BETWEEN ${from}::date AND ${to}::date)
      SELECT su.k,
             count(*) FILTER (WHERE is_done) AS completed_visits,
             count(*) FILTER (WHERE is_done AND planned) AS completed_planned_visits,
             count(*) FILTER (WHERE is_done AND NOT planned) AS unplanned_visits,
             count(*) FILTER (WHERE is_done AND (productive OR outcome = ANY(${productive}::text[]))) AS productive_visits,
             count(DISTINCT customer_id) FILTER (WHERE is_done) AS customers_visited
        FROM su JOIN vv ON vv.user_id = su.user_id AND vv.date BETWEEN su.d0 AND su.d1 GROUP BY su.k`,
    );
    add(
      await tx.$queryRaw<Record<string, unknown>[]>`
      WITH su AS (${su}),
      ii AS (
        SELECT i.user_id, i.date, i.item_type, i.state, i.customer_id, ${plannedOnceSql(Prisma.sql`i`, Prisma.sql`pl`, await livePlanKeys(tx))} AS once,
               -- X16: marked missed stays missed, also when it was carried forward (state CARRIED_FORWARD)
               EXISTS (SELECT 1 FROM exception_events e
                        WHERE e.plan_item_id IN (i.id, i.source_item_id) AND e.kind = 'MISSED') AS was_missed
          FROM plan_items i JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL
               -- SEC10-2 M2 / P10-T1: weekly items + items of own daily plans (never the daily copies of weekly items)
               AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
         WHERE i.deleted_at IS NULL AND i.user_id IN (SELECT user_id FROM su)
           AND i.date BETWEEN ${from}::date AND ${to}::date
           AND EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                        WHERE wd.key = 'plan' AND wd.version = pl.workflow_version AND s ->> 'code' = pl.status
                          AND s ->> 'category' IN ('IN_PROGRESS', 'DONE')))
      SELECT su.k,
             count(*) FILTER (WHERE ii.item_type = 'VISIT' AND ii.once) AS planned_visits,
             count(DISTINCT ii.customer_id) FILTER (WHERE ii.item_type = 'VISIT' AND ii.state <> 'CANCELLED') AS customers_planned,
             count(*) FILTER (WHERE ii.item_type = 'VISIT' AND ii.once AND (ii.state = 'MISSED'
                                OR (ii.was_missed AND ii.state NOT IN ('EXECUTED', 'CANCELLED')))) AS missed_visits,
             -- X15: also a visit still PLANNED whose day has passed (the job that sets PENDING has not run yet)
             count(*) FILTER (WHERE ii.item_type = 'VISIT' AND ii.once AND (ii.state = 'PENDING'
                                OR (ii.state = 'PLANNED' AND ii.date < ${today}::date))) AS pending_visits,
             count(*) FILTER (WHERE ii.item_type = 'VISIT' AND ii.state = 'CARRIED_FORWARD') AS carry_forward_count,
             count(*) FILTER (WHERE ii.item_type = 'ACTIVITY' AND ii.state <> 'CANCELLED') AS planned_activities,
             count(*) FILTER (WHERE ii.item_type = 'ACTIVITY' AND ii.state = 'EXECUTED') AS activities_done
        FROM su JOIN ii ON ii.user_id = su.user_id AND ii.date BETWEEN su.d0 AND su.d1 GROUP BY su.k`,
    );
    add(
      await tx.$queryRaw<Record<string, unknown>[]>`
      WITH su AS (${su}),
      active AS (
        SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'customer_status' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
           AND (mv.metadata ->> 'active')::boolean IS TRUE)
      SELECT su.k, count(*) AS customers_in_scope
        FROM (SELECT DISTINCT k, user_id FROM su) su
        JOIN customers c ON c.deleted_at IS NULL AND c.assigned_user_id = su.user_id
                        AND c.status IN (SELECT code FROM active)
       GROUP BY su.k`,
    );
    // X5, X17: a new customer counts once, on the day it became valid: the first verification, or its creation when no
    // verification was asked (no state) or it was created verified; the organization's day, not UTC (review M11)
    add(
      await tx.$queryRaw<Record<string, unknown>[]>`
      WITH su AS (${su}),
      vdone AS (
        SELECT s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'customer_verification' AND s ->> 'category' = 'DONE'),
      nc AS (
        SELECT c.created_by AS user_id, (x.at AT TIME ZONE ${org!.timezone})::date AS date
          FROM customers c
         CROSS JOIN LATERAL (SELECT COALESCE(
                 (SELECT min(ch.created_at) FROM customer_history ch
                   WHERE ch.customer_id = c.id AND ch.action = 'VERIFIED'),
                 CASE WHEN c.verification_status IS NULL OR c.verification_status IN (SELECT code FROM vdone)
                      THEN c.created_at END) AS at) x
         WHERE c.deleted_at IS NULL AND x.at IS NOT NULL AND c.created_by IN (SELECT user_id FROM su))
      SELECT su.k, count(*) AS new_customers
        FROM su JOIN nc ON nc.user_id = su.user_id AND nc.date BETWEEN su.d0 AND su.d1
       GROUP BY su.k`,
    );
    if (outcomeCodes.length) {
      const rows = await tx.$queryRaw<{ k: string; outcome: string; n: bigint }[]>`
        WITH su AS (${su}),
        done AS (
          SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
           WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE')
        SELECT su.k, v.outcome, count(*) AS n
          FROM su JOIN visits v ON v.user_id = su.user_id AND v.planned_date BETWEEN su.d0 AND su.d1
         -- X7: a completed visit is one in a state of the category DONE, as in every other figure of visits
         WHERE v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
           AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status)
           AND v.outcome = ANY(${outcomeCodes}::text[])
         GROUP BY su.k, v.outcome`;
      for (const r of rows) out.get(r.k)![`outcome:${r.outcome}`] = Number(r.n);
    }
    // numeric fields of visit forms (definition.field) — one value per DONE visit (visitFormValueSql)
    const fields = [
      ...new Set(
        defs
          .filter((d) => d.definition.source === 'VISIT_FORM_FIELD' && typeof d.definition.field === 'string')
          .map((d) => d.definition.field as string),
      ),
    ];
    for (const f of fields) {
      const rows = await tx.$queryRaw<{ k: string; s: unknown }[]>`
        WITH su AS (${su}),
        done AS (
          SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
           WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
        fv AS (
          SELECT v.user_id, v.planned_date AS date, ${visitFormValueSql(Prisma.sql`v.id`, f)} AS x
            FROM visits v
           WHERE v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags)) AND v.user_id IN (SELECT user_id FROM su)
             AND v.planned_date BETWEEN ${from}::date AND ${to}::date
             AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status))
        SELECT su.k, COALESCE(sum(fv.x), 0) AS s FROM su JOIN fv ON fv.user_id = su.user_id
               AND fv.date BETWEEN su.d0 AND su.d1 GROUP BY su.k`;
      for (const m of out.values()) m[`field:${f}`] = 0;
      for (const r of rows) out.get(r.k)![`field:${f}`] = n(r.s);
    }
    // a subject with no rows in a source still has zeros for that source's measures
    const zero = [
      'completed_visits',
      'completed_planned_visits',
      'unplanned_visits',
      'productive_visits',
      'customers_visited',
      'planned_visits',
      'customers_planned',
      'missed_visits',
      'pending_visits',
      'carry_forward_count',
      'planned_activities',
      'activities_done',
      'customers_in_scope',
      'new_customers',
    ];
    for (const m of out.values()) for (const k of zero) m[k] ??= 0;
    return out;
  }

  /** Value of one KPI from the base measures (null = not computable yet). */
  value(def: KpiDef, m: Measures): number | null {
    const d = def.definition;
    switch (d.source) {
      case 'PLAN_ITEMS': {
        if (d.itemType === 'ACTIVITY')
          return d.state === 'EXECUTED' ? (m.activities_done ?? 0) : (m.planned_activities ?? 0);
        if (d.state === 'MISSED') return m.missed_visits ?? 0;
        if (d.state === 'PENDING') return m.pending_visits ?? 0;
        if (d.state === 'CARRIED_FORWARD') return m.carry_forward_count ?? 0;
        return m.planned_visits ?? 0;
      }
      case 'VISITS':
        return d.planned === false ? (m.unplanned_visits ?? 0) : (m.completed_visits ?? 0);
      case 'VISIT_OUTCOME':
        return m[`outcome:${String(d.outcome)}`] ?? 0;
      case 'VISIT_FORM_FIELD':
        return m[`field:${String(d.field)}`] ?? 0;
      case 'CUSTOMERS':
        return m.new_customers ?? 0;
      case 'RATIO': {
        const a = m[String(d.numerator)];
        const b = m[String(d.denominator)];
        return a == null || b == null ? null : ratio(a, b);
      }
      default:
        return null;
    }
  }

  /**
   * "Planned" side of a KPI used as a target type, from the definition's `plannedSource` (data, review L10):
   * PLANNED_VISITS | PLANNED_ACTIVITIES | CUSTOMERS_PLANNED_PCT; none → from commitments (null).
   */
  planned(def: KpiDef | undefined, m: Measures): number | null {
    if (!def) return null;
    switch (def.definition.plannedSource) {
      case 'PLANNED_VISITS':
        return m.planned_visits ?? 0;
      case 'PLANNED_ACTIVITIES':
        return m.planned_activities ?? 0;
      case 'CUSTOMERS_PLANNED_PCT':
        return ratio(m.customers_planned ?? 0, m.customers_in_scope ?? 0);
      default:
        return null;
    }
  }
}
