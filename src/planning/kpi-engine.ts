import { Injectable } from '@nestjs/common';
import type { IsoDay } from '../common/dates.js';
import { Prisma } from '../generated/prisma/client.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import type { Tx } from '../prisma/prisma.service.js';
import { masterValues } from './planning-masters.js';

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

/** SQL "users of the subject during [from, to]" (people placed in the node subtree of the reporting tree, or one person). */
export function subjectUsersSql(s: Subject, from: IsoDay, to: IsoDay): Prisma.Sql {
  if (s.kind === 'USER') return Prisma.sql`SELECT ${s.id}::uuid AS id`;
  return Prisma.sql`SELECT DISTINCT a.user_id AS id FROM node_user_assignments a
     JOIN hierarchy_closure h ON h.descendant_id = a.node_id AND h.ancestor_id = ${s.id}::uuid
    WHERE a.tree_key = ${REPORTING_TREE} AND a.is_primary
      AND a.effective_to IS DISTINCT FROM a.effective_from - 1
      AND a.effective_from <= ${to}::date AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)`;
}

/**
 * KPI engine (PHASE8_CONTRACT §4, BUILD_GUIDE I.7.1): base measures from plans, visits, visit outcome forms and
 * customers; every KPI value is derived from its organization definition (`definition.source`). Definitions of later
 * phases (attendance, tasks, tracking, claims, approvals) answer null until their data exists.
 */
@Injectable()
export class KpiEngine {
  async definitions(tx: Tx): Promise<KpiDef[]> {
    const rows = await tx.kpiDefinition.findMany({
      where: { active: true },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    return rows.map((r) => ({
      code: r.code,
      labels: (r.labels ?? {}) as Record<string, string>,
      unit: r.unit,
      aggregation: r.aggregation,
      definition: (r.definition ?? {}) as Record<string, unknown>,
    }));
  }

  async measures(tx: Tx, s: Subject, from: IsoDay, to: IsoDay, defs: KpiDef[]): Promise<Measures> {
    const users = subjectUsersSql(s, from, to);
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
    const [v] = await tx.$queryRaw<Record<string, unknown>[]>`
      WITH done AS (
        SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
      vv AS (
        SELECT v.id, v.customer_id, v.outcome,
               EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status) AS is_done,
               EXISTS (SELECT 1 FROM plan_items i WHERE i.visit_id = v.id AND i.deleted_at IS NULL) AS planned
          FROM visits v
         WHERE v.deleted_at IS NULL AND v.user_id IN (${users})
           AND v.planned_date BETWEEN ${from}::date AND ${to}::date)
      SELECT count(*) FILTER (WHERE is_done) AS completed_visits,
             count(*) FILTER (WHERE is_done AND planned) AS completed_planned_visits,
             count(*) FILTER (WHERE is_done AND NOT planned) AS unplanned_visits,
             count(*) FILTER (WHERE is_done AND outcome = ANY(${productive}::text[])) AS productive_visits,
             count(DISTINCT customer_id) FILTER (WHERE is_done) AS customers_visited
        FROM vv`;
    const [p] = await tx.$queryRaw<Record<string, unknown>[]>`
      SELECT count(*) FILTER (WHERE i.item_type = 'VISIT' AND i.state <> 'CANCELLED') AS planned_visits,
             count(DISTINCT i.customer_id) FILTER (WHERE i.item_type = 'VISIT' AND i.state <> 'CANCELLED') AS customers_planned,
             count(*) FILTER (WHERE i.item_type = 'VISIT' AND i.state = 'MISSED') AS missed_visits,
             count(*) FILTER (WHERE i.item_type = 'VISIT' AND i.state = 'PENDING') AS pending_visits,
             count(*) FILTER (WHERE i.item_type = 'VISIT' AND i.state = 'CARRIED_FORWARD') AS carry_forward_count,
             count(*) FILTER (WHERE i.item_type = 'ACTIVITY' AND i.state <> 'CANCELLED') AS planned_activities,
             count(*) FILTER (WHERE i.item_type = 'ACTIVITY' AND i.state = 'EXECUTED') AS activities_done
        FROM plan_items i JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL AND pl.kind = 'WEEK'
       WHERE i.deleted_at IS NULL AND i.user_id IN (${users}) AND i.date BETWEEN ${from}::date AND ${to}::date
         AND EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                      WHERE wd.key = 'plan' AND wd.version = pl.workflow_version AND s ->> 'code' = pl.status
                        AND s ->> 'category' IN ('IN_PROGRESS', 'DONE'))`;
    const [c] = await tx.$queryRaw<Record<string, unknown>[]>`
        WITH vdone AS (
          SELECT s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
           WHERE wd.key = 'customer_verification' AND s ->> 'category' = 'DONE'),
        active AS (
          SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
           WHERE ml.key = 'customer_status' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
             AND (mv.metadata ->> 'active')::boolean IS TRUE)
        SELECT (SELECT count(*) FROM customers c
                 WHERE c.deleted_at IS NULL AND c.status IN (SELECT code FROM active)
                   AND c.assigned_user_id IN (${users})) AS customers_in_scope,
               (SELECT count(*) FROM customers c
                 WHERE c.deleted_at IS NULL AND c.created_by IN (${users})
                   AND c.created_at >= ${from}::date AND c.created_at < ${to}::date + 1
                   AND c.verification_status IN (SELECT code FROM vdone)) AS new_customers`;
    const m: Measures = {};
    for (const [k, val] of Object.entries({ ...v, ...p, ...c })) m[k] = n(val);
    // visit outcome counts (definition.outcome)
    if (outcomeCodes.length) {
      const rows = await tx.$queryRaw<{ outcome: string; n: bigint }[]>`
        SELECT v.outcome, count(*) AS n FROM visits v
         WHERE v.deleted_at IS NULL AND v.user_id IN (${users}) AND v.completed_at IS NOT NULL
           AND v.planned_date BETWEEN ${from}::date AND ${to}::date AND v.outcome = ANY(${outcomeCodes}::text[])
         GROUP BY v.outcome`;
      for (const r of rows) m[`outcome:${r.outcome}`] = Number(r.n);
    }
    // numeric fields of visit forms (definition.field) — orders / collections until Phase 13
    const fields = [
      ...new Set(
        defs
          .filter((d) => d.definition.source === 'VISIT_FORM_FIELD' && typeof d.definition.field === 'string')
          .map((d) => d.definition.field as string),
      ),
    ];
    for (const f of fields) {
      const [r] = await tx.$queryRaw<{ s: unknown }[]>`
        SELECT COALESCE(sum((fs.data ->> ${f})::numeric), 0) AS s
          FROM form_submissions fs JOIN visits v ON v.id = fs.record_id
         WHERE fs.entity_key = 'visit' AND v.deleted_at IS NULL AND v.user_id IN (${users})
           AND v.planned_date BETWEEN ${from}::date AND ${to}::date
           AND (fs.data ->> ${f}) ~ '^-?[0-9]+(\\.[0-9]+)?$'`;
      m[`field:${f}`] = n(r?.s);
    }
    return m;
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

  /** "Planned" side of a KPI used as a target type (visits, coverage, activities); null = from commitments. */
  planned(def: KpiDef | undefined, m: Measures): number | null {
    if (!def) return null;
    const d = def.definition;
    if (def.code === 'coverage_pct' || (d.numerator === 'customers_visited' && d.denominator === 'customers_in_scope'))
      return ratio(m.customers_planned ?? 0, m.customers_in_scope ?? 0);
    if (d.source === 'VISITS' && d.planned !== false) return m.planned_visits ?? 0;
    if (d.source === 'PLAN_ITEMS' && d.itemType === 'ACTIVITY') return m.planned_activities ?? 0;
    return null;
  }
}
