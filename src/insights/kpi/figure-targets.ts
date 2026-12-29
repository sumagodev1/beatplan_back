import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { MasterEntry } from '../../planning/planning-masters.js';
import { targetInForceSql } from '../../planning/target-workflow.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { KpiFormula } from './catalogue.js';
import { type Cell, FigureEngine } from './figure-engine.js';
import { calculate, type Leaf } from './figure-math.js';
import type { Days } from './figure-period.js';
import { type RowsOf, type Scoped, TOTAL } from './figure-reader.js';
import type { FigurePlan, Planned } from './figures.service.js';
import type { LocationLog } from './location-log.js';

/** Whose target: a person or a node of the reporting tree. */
export type TargetOwner = { kind: 'NODE' | 'USER'; id: string };
/** Rows of a breakdown that can have a target: every row that matches, the page and the total are parts of it. */
export type TargetRows = { kind: 'NODE' | 'USER'; treeKey: string | null; ids: string[] };
/** A value of the master list `target_type`: the KPI it is measured with, and its unit. */
export type TargetType = { code: string; kpiKey: string; unit: string };
export const targetTypeOf = (m: MasterEntry): TargetType => ({
  code: m.code,
  kpiKey: typeof m.metadata.kpiKey === 'string' ? m.metadata.kpiKey : '',
  unit: typeof m.metadata.unit === 'string' ? m.metadata.unit : 'COUNT',
});
type Side = { target: string; actual: string | null; frozen: boolean };

/** Unit of a target type whose values cannot be added. */
const PERCENT = 'PERCENT';

/**
 * KPIs of kind TARGET (PHASE11_CONTRACT §2.5, §8.2a "Targets"): the target of the type in force for exactly this week or
 * month against the KPI of the type, calculated by the same engine. A closed period keeps its frozen target and actual.
 * A row of a breakdown shows the whole person or node, also when it moved in the period (§2.8a).
 */
@Injectable()
export class FigureTargets {
  constructor(private readonly engine: FigureEngine) {}

  /** Replaces the cells of TARGET items; without `rows` they hold the actual of the subject. */
  async apply(
    tx: Tx,
    p: FigurePlan,
    items: readonly Planned[],
    keys: readonly string[],
    cells: Map<string, Map<string, Cell>>,
    rows: TargetRows | null,
    located: (item: Planned) => Scoped['located'],
    location: LocationLog,
  ): Promise<void> {
    const leaves: Leaf[] = [];
    const parts: { key: string; next: Map<string, Cell>; value: number; at: number }[] = [];
    for (const item of items) {
      if (!item.type) continue;
      const { type } = item;
      const spots = [
        { name: 'main', s: item.main },
        ...(item.previous ? [{ name: 'previous', s: item.previous.spot }] : []),
        ...item.trend.map((s, i) => ({ name: `t${i}`, s })),
      ];
      for (const { name, s } of spots) {
        const id = `${item.kpi.code}|${name}|LIVE`;
        const next = new Map<string, Cell>(keys.map((k) => [k, { value: null, reason: 'NO_BASE' as const }]));
        const subject = cells.get(id);
        cells.set(id, next);
        // a target belongs to one person or node and one week or month: a filtered part of it has none
        const period = Object.keys(p.filters).length ? null : await this.periodOf(tx, s.days);
        if (!period) continue;
        const s0 = p.subject.subject;
        const kind = rows?.kind ?? (s0.kind === 'ORG' ? null : s0.kind);
        if (!kind) continue;
        const ids = rows?.ids ?? (s0.kind === 'ORG' ? [] : [s0.id]);
        const sides = await this.sides(tx, period, type.code, type.kpiKey, kind, ids);
        if (!sides.size) continue;
        const actuals = rows
          ? await this.actuals(tx, p, item, id, rows, [...sides.keys()], located(item), location)
          : new Map([[ids[0]!, subject?.get(TOTAL)]]);
        const f = item.version.formula!;
        const add = (key: string, target: string[], actual: string[]) => {
          leaves.push(leafOf(f, { target, actual }));
          const at = leaves.push({ scale: 1, n: actual.map((x) => [1, x]), d: target.map((x) => [1, x]) }) - 1;
          parts.push({ key, next, at, value: at - 1 });
        };
        const known: { target: string; actual: string }[] = [];
        let missing: Cell['reason'];
        for (const [owner, side] of sides) {
          const cell = actuals.get(owner);
          // the location rule goes before a frozen value too: it is the same figure of the same person
          const actual = cell?.reason === 'SCOPE' ? null : side.frozen ? side.actual : (cell?.value ?? null);
          const key = rows ? owner : TOTAL;
          if (actual === null) {
            const reason = cell?.reason ?? 'NO_BASE';
            if (reason !== 'NO_BASE' && missing !== 'RETENTION') missing = reason;
            if (next.has(key)) next.set(key, { value: null, reason });
            continue;
          }
          known.push({ target: side.target, actual });
          if (next.has(key)) add(key, [side.target], [actual]);
        }
        if (!rows || !next.has(TOTAL)) continue;
        // the parts of the rows that have a target; percentages cannot be added, an unknown part makes the sum unknown
        if (missing) next.set(TOTAL, { value: null, reason: missing });
        else if (known.length && type.unit !== PERCENT)
          add(
            TOTAL,
            known.map((x) => x.target),
            known.map((x) => x.actual),
          );
      }
    }
    if (!leaves.length) return;
    const v = (await calculate(tx, leaves, [])).leaves;
    for (const { key, next, value, at } of parts)
      next.set(key, {
        value: v[value]!.value,
        ...(v[value]!.value === null ? { reason: 'NO_BASE' as const } : {}),
        numerator: v[at]!.n,
        denominator: v[at]!.d!,
      });
  }

  /** The figure of the type for whole people or nodes. */
  private async actuals(
    tx: Tx,
    p: FigurePlan,
    item: Planned,
    askId: string,
    rows: TargetRows,
    ids: string[],
    located: Scoped['located'],
    location: LocationLog,
  ): Promise<Map<string, Cell>> {
    const ask = item.asks!.find((a) => a.id === askId);
    if (!ask) return new Map();
    const of: RowsOf =
      rows.kind === 'USER' ? { by: 'USER', ids } : { by: 'NODE', treeKey: rows.treeKey ?? REPORTING_TREE, ids };
    const scoped: Scoped = {
      subject: { kind: 'ORG' },
      filters: {},
      limit: rows.kind === 'NODE' ? item.opening.limit : null,
      located,
    };
    const loaded = await this.engine.load(tx, p.c, p.c.since, scoped, [ask], of);
    location.check(loaded, item, [ask], ids);
    return (await this.engine.cells(tx, loaded, [ask], ids)).get(askId) ?? new Map<string, Cell>();
  }

  private async periodOf(tx: Tx, d: Days): Promise<string | null> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM planning_periods WHERE kind IN ('WEEK', 'MONTH') AND start_date = ${d.from}::date
         AND end_date = ${d.to}::date LIMIT 1`;
    return r?.id ?? null;
  }

  /** Targets in force of these owners: a node's own target, else the shares it got; a person's shares are added. */
  private async sides(
    tx: Tx,
    periodId: string,
    type: string,
    kpiKey: string,
    kind: 'NODE' | 'USER',
    ids: string[],
  ): Promise<Map<string, Side>> {
    const live = await tx.$queryRaw<{ id: string; target: string }[]>`
      WITH t AS (
        SELECT t.id, t.node_id, t.value FROM targets t
         WHERE t.period_id = ${periodId}::uuid AND t.type_code = ${type} AND t.deleted_at IS NULL
           AND ${targetInForceSql(Prisma.sql`t`)}),
      share AS (
        SELECT ${kind === 'USER' ? Prisma.sql`x.user_id` : Prisma.sql`x.node_id`} AS id, sum(x.value) AS v
          FROM t JOIN target_allocations x ON x.target_id = t.id AND x.deleted_at IS NULL GROUP BY 1),
      own AS (SELECT node_id AS id, sum(value) AS v FROM t GROUP BY 1)
      SELECT o.id::text, round(${
        kind === 'NODE' ? Prisma.sql`COALESCE(own.v, share.v)` : Prisma.sql`share.v`
      }, 2)::text AS target
        FROM unnest(${ids}::uuid[]) o(id) LEFT JOIN share ON share.id = o.id
        ${kind === 'NODE' ? Prisma.sql`LEFT JOIN own ON own.id = o.id WHERE COALESCE(own.v, share.v) IS NOT NULL` : Prisma.sql`WHERE share.v IS NOT NULL`}`;
    const out = new Map<string, Side>(live.map((r) => [r.id, { target: r.target, actual: null, frozen: false }]));
    const kept = await tx.$queryRaw<{ id: string; target: string; actual: string | null }[]>`
      SELECT subject_id::text AS id, round(target_value, 2)::text AS target, round(actual_value, 2)::text AS actual
        FROM kpi_snapshots WHERE period_id = ${periodId}::uuid AND subject_kind = ${kind} AND kpi_code = ${kpiKey}
         AND frozen AND target_value IS NOT NULL AND subject_id = ANY(${ids}::uuid[])`;
    for (const r of kept) out.set(r.id, { target: r.target, actual: r.actual, frozen: true });
    return out;
  }
}

function leafOf(f: KpiFormula, v: { target: string[]; actual: string[] }): Leaf {
  const terms = (w: Record<string, number> | undefined) =>
    Object.entries(w ?? {}).flatMap(([k, weight]) => v[k as 'target' | 'actual'].map((x) => [weight, x] as const));
  return { scale: f.scale, n: terms(f.numerator), ...(f.denominator ? { d: terms(f.denominator) } : {}) };
}
