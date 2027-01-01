import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { KpiUnit } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { MasterEntry } from '../../planning/planning-masters.js';
import { saidPct } from '../../planning/target-rules.js';
import { targetValuesSql } from '../../planning/target-workflow.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { KpiDirection, KpiFormula } from './catalogue.js';
import { plainUnit, type UnitSource } from './target-unit.js';
import { type Cell, FigureEngine, type FirstDay } from './figure-engine.js';
import { calculate, type Leaf } from './figure-math.js';
import type { Days } from './figure-period.js';
import { type RowsOf, type Scoped, together, TOTAL } from './figure-reader.js';
import type { FigurePlan, Planned } from './figures.service.js';

/** Whose target: a person or a node of the reporting tree. */
export type TargetOwner = { kind: 'NODE' | 'USER'; id: string };
/** Rows of a breakdown that can have a target: every row that matches, the page and the total are parts of it. */
export type TargetRows = {
  kind: 'NODE' | 'USER';
  treeKey: string | null;
  ids: string[];
  /** First day of each owner, where the days before it are no gap of theirs; without it the days of the range count */
  first?: FirstDay;
};
/** A value of the master list `target_type`: the KPI it is measured with, and its unit. */
export type TargetType = {
  code: string;
  kpiKey: string;
  unit: z.output<typeof KpiUnit>;
  /** Values of several owners can be added (aggregation SUM; percentages cannot) */
  additive: boolean;
  /** The only type measured with this KPI: `kpi_snapshots` has one row per KPI, so only then its target is this type's */
  alone: boolean;
  /** Direction of the KPI: whether more or less than the target reaches it */
  direction: KpiDirection;
};
/**
 * The list is typed by the organization. P11-B191: the KPI's unit wins when its number is certainly in it (`plainUnit`:
 * km, minutes, percent); otherwise the typed unit when it is one of the KPI units, otherwise the unit of the KPI.
 */
export const targetTypeOf = (
  m: MasterEntry,
  all: Iterable<MasterEntry>,
  kpiOf: (kpi: string) => UnitSource | undefined,
  directionOf?: (kpi: string) => KpiDirection | undefined,
): TargetType => ({
  code: m.code,
  kpiKey: typeof m.metadata.kpiKey === 'string' ? m.metadata.kpiKey : '',
  unit:
    KpiUnit.safeParse(plainUnit(kpiOf(String(m.metadata.kpiKey)))).data ??
    KpiUnit.safeParse(m.metadata.unit).data ??
    KpiUnit.catch('COUNT').parse(kpiOf(String(m.metadata.kpiKey))?.unit),
  additive: m.metadata.aggregation !== 'AVG',
  alone: [...all].filter((x) => x.metadata.kpiKey === m.metadata.kpiKey).length === 1,
  direction: directionOf?.(String(m.metadata.kpiKey)) ?? 'UP',
});
type Side = { target: string; actual: string | null; frozen: boolean };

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
      /** Direction of an achievement; null = the value is none (the gap) */
      said: KpiDirection | null;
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
        // a target belongs to one person or node and one week or month: a filtered part of it has none. Rows that are
        // people stay whole when one of them is chosen
        const whole = Object.keys(p.filters).every((k) => k === 'userId' && rows?.kind === 'USER');
        const period = whole ? await this.periodOf(tx, s.days) : null;
        if (!period) continue;
        const s0 = p.subject.subject;
        const kind = rows?.kind ?? (s0.kind === 'ORG' ? null : s0.kind);
        if (!kind) continue;
        const ids = rows?.ids ?? (s0.kind === 'ORG' ? [] : [s0.id]);
        const sides = await this.sides(tx, period, type, kind, ids);
        if (!sides.size) continue;
        const actuals = rows
          ? await this.actuals(tx, p, item, id, rows, [...sides.keys()])
          : new Map([[ids[0]!, subject?.get(TOTAL)]]);
        const f = item.version.formula!;
        // a scope with a depth ends above the last people of a node: what the caller sees is never the whole node, and
        // saying so for every node tells nothing about who is below (§2.8)
        const cut = kind === 'NODE' && item.opening.limit !== null;
        const add = (key: string, target: string[], actual: string[], cell: Cell | undefined, partial: boolean) => {
          const value = partial ? null : leaves.push(leafOf(f, { target, actual })) - 1;
          const terms = (list: string[]) => list.map((x) => [1, x] as const);
          const at = leaves.push({ scale: 1, n: terms(actual), d: terms(target) }) - 1;
          const said = f.denominator ? type.direction : null;
          parts.push({ key, next, at, value, said, people: cell?.people, closedMissing: cell?.closedMissing });
        };
        const known: { target: string; actual: string }[] = [];
        const behind: (Cell | undefined)[] = [];
        const reasons = new Set<Cell['reason']>();
        for (const [owner, side] of sides) {
          const live = actuals.get(owner);
          // the frozen actual of a node holds its whole team, with location data (§2.8b) and below the caller's depth:
          // they get the live one, of the people they may see. The frozen actual of a person is that person's
          const denied = side.frozen && (cut || (kind === 'NODE' && !!live?.people && !!counts));
          // a closed week that kept nothing for this owner (a week closed by an older version) answers with the present
          // value and says so; values are never frozen afterwards
          const unkept = denied || (!side.frozen && !!s.closed);
          const actual = side.frozen && !denied ? side.actual : (live?.value ?? null);
          const cell: Cell | undefined = live && {
            ...live,
            ...(side.frozen && !denied && live.people ? { people: { ...live.people, left: undefined } } : {}),
            ...(unkept ? { closedMissing: true } : {}),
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
                ...(unkept ? { closedMissing: true } : {}),
              });
            continue;
          }
          // the target is for the whole node, this actual only for a part of it: no percentage, no gap
          const partial = cut || (kind === 'NODE' && !!cell?.people?.left);
          if (partial) reasons.add('PARTIAL');
          known.push({ target: side.target, actual });
          if (next.has(key)) add(key, [side.target], [actual], cell, partial);
        }
        if (!rows || !next.has(TOTAL)) continue;
        // the parts of the rows that have a target; averages cannot be added, an unknown part makes the sum unknown
        const reason = (['RETENTION', 'BUILDING', 'WEB_ONLY', 'SCOPE'] as const).find((x) => reasons.has(x));
        if (reason) next.set(TOTAL, { ...sumOf(behind), reason });
        else if (known.length && type.additive)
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
    for (const { key, next, value, said, at, people, closedMissing } of parts) {
      const exact = value === null ? null : v[value]!.value;
      const gap = Number(v[at]!.d) - Number(v[at]!.n);
      const x = exact === null || !said ? exact : saidPct(Number(exact), gap, said).toFixed(2);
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
      rows.kind === 'USER'
        ? { by: 'USER', ids }
        : { by: 'NODE', treeKey: rows.treeKey ?? REPORTING_TREE, ids, itself: true };
    const scoped: Scoped = {
      subject: { kind: 'ORG' },
      filters: {},
      limit: rows.kind === 'NODE' ? item.opening.limit : null,
    };
    const loaded = await this.engine.load(tx, p.c, p.c.since, scoped, [ask], of, rows.first);
    return (await this.engine.cells(tx, loaded, [ask], ids)).get(askId) ?? new Map<string, Cell>();
  }

  private async periodOf(tx: Tx, d: Days): Promise<string | null> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM planning_periods WHERE kind IN ('WEEK', 'MONTH') AND start_date = ${d.from}::date
         AND end_date = ${d.to}::date LIMIT 1`;
    return r?.id ?? null;
  }

  /**
   * Targets in force of these owners. What the closure froze counts first: always the actual, and the target where it kept
   * one (the only type measured with its KPI, `TargetType.alone`).
   */
  private async sides(
    tx: Tx,
    periodId: string,
    type: TargetType,
    kind: 'NODE' | 'USER',
    ids: string[],
  ): Promise<Map<string, Side>> {
    const of = Prisma.sql`t.period_id = ${periodId}::uuid AND t.type_code = ${type.code}`;
    const rows = await tx.$queryRaw<{ id: string; target: string; actual: string | null; frozen: boolean }[]>`
      SELECT id::text, round(COALESCE(k.target, live.v), 2)::text AS target, round(k.actual, 2)::text AS actual,
             k.frozen IS NOT NULL AS frozen
        FROM (${targetValuesSql(kind, ids, of)}) live
        FULL JOIN (SELECT subject_id AS id, CASE WHEN ${type.alone} THEN target_value END AS target, actual_value AS actual, frozen FROM kpi_snapshots
                    WHERE period_id = ${periodId}::uuid AND subject_kind = ${kind} AND kpi_code = ${type.kpiKey}
                      AND frozen AND subject_id = ANY(${ids}::uuid[])) k USING (id)
       WHERE COALESCE(k.target, live.v) IS NOT NULL`;
    return new Map(rows.map(({ id, ...side }) => [id, side]));
  }
}

/** Who is behind the total of several rows. */
function sumOf(cells: readonly (Cell | undefined)[]): Cell {
  const located = cells.flatMap((c) => (c?.people ? [c.people] : []));
  return {
    value: null,
    ...(located.length ? { people: together(located) } : {}),
    ...(cells.some((c) => c?.closedMissing) ? { closedMissing: true } : {}),
  };
}

function leafOf(f: KpiFormula, v: { target: string[]; actual: string[] }): Leaf {
  const terms = (w: Record<string, number> | undefined) =>
    Object.entries(w ?? {}).flatMap(([k, weight]) => v[k as 'target' | 'actual'].map((x) => [weight, x] as const));
  return { scale: f.scale, n: terms(f.numerator), ...(f.denominator ? { d: terms(f.denominator) } : {}) };
}
