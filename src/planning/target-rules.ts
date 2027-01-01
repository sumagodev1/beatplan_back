import { Prisma } from '../generated/prisma/client.js';
import type { KpiDirection } from '../insights/kpi/catalogue.js';

/**
 * Pure cascade rules of target allocation (PHASE8_CONTRACT §4, unit-tested).
 * SUM types: the children of a parent may not add up to more than the parent; a child may not drop below what it has
 * already allocated further down. AVG / PERCENT types: each value is a level of its own (≤ 100 for percentages), so no
 * sum rule applies.
 */
export type Aggregation = 'SUM' | 'AVG';
export type ChildIn = { key: string; value: number; ownAllocated: number };
export type CascadeIssue =
  | { code: 'EXCEEDS_PARENT'; parentValue: number; allocated: number; remaining: number }
  | { code: 'BELOW_ALLOCATED'; key: string; value: number; allocated: number }
  | { code: 'OUT_OF_RANGE'; key: string; value: number; max: number }
  | { code: 'DUPLICATE'; key: string };

const round2 = (n: number) => Math.round(n * 100) / 100;

export function cascadeIssues(
  aggregation: Aggregation,
  unit: string,
  parentValue: number,
  children: readonly ChildIn[],
): CascadeIssue[] {
  const issues: CascadeIssue[] = [];
  const seen = new Set<string>();
  for (const c of children) {
    if (seen.has(c.key)) issues.push({ code: 'DUPLICATE', key: c.key });
    seen.add(c.key);
    if (unit === 'PERCENT' && c.value > 100)
      issues.push({ code: 'OUT_OF_RANGE', key: c.key, value: c.value, max: 100 });
    if (aggregation === 'SUM' && c.value < c.ownAllocated)
      issues.push({ code: 'BELOW_ALLOCATED', key: c.key, value: c.value, allocated: round2(c.ownAllocated) });
  }
  if (aggregation === 'SUM') {
    const allocated = round2(children.reduce((s, c) => s + c.value, 0));
    if (allocated > parentValue)
      issues.push({ code: 'EXCEEDS_PARENT', parentValue, allocated, remaining: round2(parentValue - allocated) });
  }
  return issues;
}

/**
 * An achievement as it is said (P11-B210): a target that is not reached never shows 100. Between 99.99 and 100 it shows
 * 99.99; where lower is better, an actual above the target shows at least 100.01. `pct` is rounded to 2 decimals, `gap` =
 * target - actual as sent, so percentage and gap never contradict each other. Everything else stays as it was rounded.
 */
export const saidPct = (pct: number, gap: number, direction: KpiDirection): number => {
  if (direction === 'DOWN') return round2(gap) < 0 ? Math.max(pct, 100.01) : pct;
  return round2(gap) > 0 ? Math.min(pct, 99.99) : pct;
};

/** Target / Actual → gap and achievement % (null when there is no target). `direction` = that of the KPI of the target. */
export function achievementOf(
  target: number | null,
  actual: number | null,
  direction: KpiDirection,
): { gap: number | null; achievementPct: number | null } {
  if (target == null) return { gap: null, achievementPct: null };
  const a = actual ?? 0;
  const gap = round2(target - a);
  return { gap, achievementPct: target > 0 ? saidPct(round2((a / target) * 100), gap, direction) : null };
}

/** The same rule (`achievementOf`) inside a statement that writes many rows; `down` = lower is better. NULL stays NULL. */
export const achievementSql = (target: Prisma.Sql, actual: Prisma.Sql, down: Prisma.Sql): Prisma.Sql => {
  const pct = Prisma.sql`round(100.0 * ${actual} / ${target}, 2)`;
  const gap = Prisma.sql`round(${target} - ${actual}, 2)`;
  return Prisma.sql`CASE WHEN ${target} > 0 AND ${actual} IS NOT NULL THEN
    CASE WHEN ${down} IS TRUE THEN CASE WHEN ${gap} < 0 THEN GREATEST(${pct}, 100.01) ELSE ${pct} END
         WHEN ${gap} > 0 THEN LEAST(${pct}, 99.99) ELSE ${pct} END END`;
};
