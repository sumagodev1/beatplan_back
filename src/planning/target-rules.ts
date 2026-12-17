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

/** Target / Actual → gap and achievement % (null when there is no target). */
export function achievementOf(
  target: number | null,
  actual: number | null,
): { gap: number | null; achievementPct: number | null } {
  if (target == null) return { gap: null, achievementPct: null };
  const a = actual ?? 0;
  return {
    gap: round2(target - a),
    achievementPct: target > 0 ? round2((a / target) * 100) : null,
  };
}
