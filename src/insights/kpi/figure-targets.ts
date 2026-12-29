import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { KpiUnit } from '../../contracts/insights.js';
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

/** Whose target: a person or a node of the reporting tree. */
export type TargetOwner = { kind: 'NODE' | 'USER'; id: string };
/** Rows of a breakdown that can have a target: every row that matches, the page and the total are parts of it. */
export type TargetRows = { kind: 'NODE' | 'USER'; treeKey: string | null; ids: string[] };
/** A value of the master list `target_type`: the KPI it is measured with, and its unit. */
export type TargetType = { code: string; kpiKey: string; unit: z.output<typeof KpiUnit> };
/** The list is typed by the organization: a unit it does not know is read as the unit of the KPI. */
export const targetTypeOf = (m: MasterEntry, unitOf: (kpi: string) => string | undefined): TargetType => ({
  code: m.code,
  kpiKey: typeof m.metadata.kpiKey === 'string' ? m.metadata.kpiKey : '',
  unit: KpiUnit.safeParse(m.metadata.unit).data ?? KpiUnit.catch('COUNT').parse(unitOf(String(m.metadata.kpiKey))),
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
  ): Promise<void> {
    const leaves: Leaf[] = [];
    const parts: {
      key: string;
      next: Map<string, Cell>;
      /** null = PARTIAL */
      value: number | null;
      at: number;
      people: Cell['people'];
      closedMissing: Cell['closedMissing'];
    }[] = [];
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
        const counts = item.asks!.find((a) => a.id === id)?.counts ?? null;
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
          ? await this.actuals(tx, p, item, id, rows, [...sides.keys()])
          : new Map([[ids[0]!, subject?.get(TOTAL)]]);
        const f = item.version.formula!;
        const add = (key: string, target: string[], actual: string[], cell: Cell | undefined, partial: boolean) => {
          const value = partial ? null : leaves.push(leafOf(f, { target, actual })) - 1;
          const terms = (list: string[]) => list.map((x) => [1, x] as const);
          const at = leaves.push({ scale: 1, n: terms(actual), d: terms(target) }) - 1;
          parts.push({ key, next, at, value, people: cell?.people, closedMissing: cell?.closedMissing });
        };
        const known: { target: string; actual: string }[] = [];
        const behind: (Cell | undefined)[] = [];
        const reasons = new Set<Cell['reason']>();
        for (const [owner, side] of sides) {
          const live = actuals.get(owner);
          // the frozen actual of a node holds the location data of its whole team (§2.8b): everybody else gets the live
          // one, of the people they may see. The frozen actual of a person is that person's
          const denied = side.frozen && kind === 'NODE' && !!live?.people && !!counts;
          const actual = side.frozen && !denied ? side.actual : (live?.value ?? null);
          const cell: Cell | undefined = live && {
            ...live,
            ...(side.frozen && !denied && live.people ? { people: { one: live.people.one } } : {}),
            ...(denied ? { closedMissing: true } : {}),
          };
          behind.push(cell);
          const key = rows ? owner : TOTAL;
          if (actual === null) {
            const reason = live?.reason ?? 'NO_BASE';
            if (reason !== 'NO_BASE') reasons.add(reason);
            if (next.has(key))
              next.set(key, {
                value: null,
                reason,
                ...(cell?.people ? { people: cell.people } : {}),
                ...(denied ? { closedMissing: true } : {}),
              });
            continue;
          }
          // the target is for the whole node, this actual only for a part of it: no percentage, no gap
          const partial = kind === 'NODE' && !!cell?.people?.left;
          if (partial) reasons.add('PARTIAL');
          known.push({ target: side.target, actual });
          if (next.has(key)) add(key, [side.target], [actual], cell, partial);
        }
        if (!rows || !next.has(TOTAL)) continue;
        // the parts of the rows that have a target; percentages cannot be added, an unknown part makes the sum unknown
        const reason = (['RETENTION', 'BUILDING', 'SCOPE'] as const).find((x) => reasons.has(x));
        if (reason) next.set(TOTAL, { ...sumOf(behind), reason });
        else if (known.length && type.unit !== PERCENT)
          add(
            TOTAL,
            known.map((x) => x.target),
            known.map((x) => x.actual),
            sumOf(behind),
            reasons.has('PARTIAL'),
          );
      }
    }
    if (!leaves.length) return;
    const v = (await calculate(tx, leaves, [])).leaves;
    for (const { key, next, value, at, people, closedMissing } of parts) {
      const x = value === null ? null : v[value]!.value;
      next.set(key, {
        value: x,
        ...(x === null ? { reason: value === null ? ('PARTIAL' as const) : ('NO_BASE' as const) } : {}),
        numerator: v[at]!.n,
        denominator: v[at]!.d!,
        ...(people ? { people } : {}),
        ...(closedMissing ? { closedMissing } : {}),
      });
    }
  }

  /** The figure of the type for whole people or nodes. */
  private async actuals(
    tx: Tx,
    p: FigurePlan,
    item: Planned,
    askId: string,
    rows: TargetRows,
    ids: string[],
  ): Promise<Map<string, Cell>> {
    const ask = item.asks!.find((a) => a.id === askId);
    if (!ask) return new Map();
    const of: RowsOf =
      rows.kind === 'USER' ? { by: 'USER', ids } : { by: 'NODE', treeKey: rows.treeKey ?? REPORTING_TREE, ids };
    const scoped: Scoped = {
      subject: { kind: 'ORG' },
      filters: {},
      limit: rows.kind === 'NODE' ? item.opening.limit : null,
    };
    const loaded = await this.engine.load(tx, p.c, p.c.since, scoped, [ask], of);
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

/** Who is behind the total of several rows: one person only when all of them have the same one. */
function sumOf(cells: readonly (Cell | undefined)[]): Cell {
  const all = cells.flatMap((c) => (c?.people ? [c.people] : []));
  const ones = new Set(all.map((x) => x.one));
  const [one] = ones;
  const left = all.map((x) => x.left ?? '');
  const people = {
    ...(ones.size === 1 && one ? { one } : {}),
    ...(left.some(Boolean) ? { left: left.join(' ') } : {}),
  };
  return {
    value: null,
    ...(all.length ? { people } : {}),
    ...(cells.some((c) => c?.closedMissing) ? { closedMissing: true } : {}),
  };
}

function leafOf(f: KpiFormula, v: { target: string[]; actual: string[] }): Leaf {
  const terms = (w: Record<string, number> | undefined) =>
    Object.entries(w ?? {}).flatMap(([k, weight]) => v[k as 'target' | 'actual'].map((x) => [weight, x] as const));
  return { scale: f.scale, n: terms(f.numerator), ...(f.denominator ? { d: terms(f.denominator) } : {}) };
}
