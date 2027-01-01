import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { KpiDirection, KpiFormula } from './catalogue.js';

/**
 * The arithmetic of figures (PHASE11_CONTRACT §2.2 "Rounding"): PostgreSQL `numeric` only, one statement for all cells
 * of an answer. Parts are added first and divided once; round(x, 2) half away from zero, once, at the end. A part of a
 * score keeps at least 30 decimals, and the score is rounded to 10 decimals before the last rounding (without it the tie
 * 59.375 of KPI-FIX becomes 59.37). TypeScript only passes the strings on.
 */
/** weight, value (numeric text) */
export type Term = readonly [number, string];
export type Leaf = { scale: number; n: Term[]; /** none = a sum */ d?: Term[] };
export type Score = { scale: number; parts: { weight: number; leaf: number }[] };
export type LeafValue = { value: string | null; n: string; d: string | null };

export async function calculate(
  tx: Tx,
  leaves: Leaf[],
  scores: Score[],
): Promise<{ leaves: LeafValue[]; scores: (string | null)[] }> {
  const out = { leaves: [] as LeafValue[], scores: scores.map((): string | null => null) };
  if (!leaves.length) return out;
  const rows = await tx.$queryRaw<{ kind: string; i: number; v: string | null; n: string | null; d: string | null }[]>`
    WITH p AS (
      SELECT (t.ord - 1)::int AS i, (t.x ->> 's')::numeric AS s, t.x ? 'd' AS ratio, sn.v AS n, sd.v AS d
        FROM jsonb_array_elements(${JSON.stringify(leaves.map((l) => ({ s: l.scale, n: l.n, ...(l.d ? { d: l.d } : {}) })))}::jsonb)
             WITH ORDINALITY AS t(x, ord)
       CROSS JOIN LATERAL (SELECT COALESCE(sum((e ->> 0)::numeric * (e ->> 1)::numeric), 0) AS v
                             FROM jsonb_array_elements(t.x -> 'n') e) sn
       CROSS JOIN LATERAL (SELECT COALESCE(sum((e ->> 0)::numeric * (e ->> 1)::numeric), 0) AS v
                             FROM jsonb_array_elements(COALESCE(t.x -> 'd', '[]'::jsonb)) e) sd),
    r AS MATERIALIZED (
      SELECT i, ratio, n, d, CASE WHEN NOT ratio THEN s * n WHEN d > 0 THEN round(s * n, 30) / d END AS raw FROM p),
    c AS (
      SELECT (t.ord - 1)::int AS i,
             (t.x ->> 's')::numeric * sum((q ->> 0)::numeric * r.raw) / NULLIF(sum((q ->> 0)::numeric), 0) AS raw
        FROM jsonb_array_elements(${JSON.stringify(scores.map((s) => ({ s: s.scale, p: s.parts.map((p) => [p.weight, p.leaf]) })))}::jsonb)
             WITH ORDINALITY AS t(x, ord)
       CROSS JOIN LATERAL jsonb_array_elements(t.x -> 'p') q
        JOIN r ON r.i = (q ->> 1)::int AND r.raw IS NOT NULL
       GROUP BY t.ord, t.x)
    SELECT 'L' AS kind, i, round(raw, 2)::text AS v, round(n, 2)::text AS n,
           CASE WHEN ratio THEN round(d, 2)::text END AS d FROM r
    UNION ALL
    SELECT 'S', i, round(round(raw, 10), 2)::text, NULL, NULL FROM c`;
  for (const r of rows)
    if (r.kind === 'L') out.leaves[r.i] = { value: r.v, n: r.n!, d: r.d };
    else out.scores[r.i] = r.v;
  return out;
}

/** The arithmetic of `calculate` for one leaf inside a larger statement: `measure` = the sum of a measure as a number. */
export function leafSql(f: KpiFormula, measure: (key: string) => Prisma.Sql): Prisma.Sql {
  const terms = (w: Record<string, number> | undefined) => {
    const all = Object.entries(w ?? {}).map(([m, weight]) => Prisma.sql`${weight}::numeric * ${measure(m)}`);
    return all.length ? Prisma.sql`(${Prisma.join(all, ' + ')})` : Prisma.sql`0::numeric`;
  };
  const top = Prisma.sql`${f.scale}::numeric * ${terms(f.numerator)}`;
  if (!f.denominator) return Prisma.sql`round(${top}, 2)`;
  const under = terms(f.denominator);
  return Prisma.sql`CASE WHEN ${under} > 0 THEN round(round(${top}, 30) / ${under}, 2) END`;
}

export type Change = { value: string; previous: string; percent: boolean };
/** Change of a figure from the two values as sent (§8.2a): points for a percentage, else per cent (null on base 0). */
export async function changes(tx: Tx, list: Change[]): Promise<(string | null)[]> {
  if (!list.length) return [];
  const rows = await tx.$queryRaw<{ i: number; c: string | null }[]>`
    SELECT ord::int AS i, round(CASE WHEN pct THEN v - p WHEN p <> 0 THEN 100 * (v - p) / abs(p) END, 2)::text AS c
      FROM unnest(${list.map((x) => x.value)}::numeric[], ${list.map((x) => x.previous)}::numeric[],
                  ${list.map((x) => x.percent)}::boolean[]) WITH ORDINALITY AS t(v, p, pct, ord)`;
  const out = list.map((): string | null => null);
  for (const r of rows) out[r.i - 1] = r.c;
  return out;
}

const POW = 10_000n;
/** A decimal with at most 4 places as a whole number of ten-thousandths: comparisons without a binary fraction. */
function exact(x: string): bigint {
  const [, sign, whole, part = ''] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(x) ?? [];
  if (whole === undefined) throw new Error(`not a decimal: ${x}`);
  const v = BigInt(whole) * POW + BigInt(part.slice(0, 4).padEnd(4, '0'));
  return sign ? -v : v;
}
export function compareDec(a: string, b: string): number {
  const d = exact(a) - exact(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}
/** GOOD, WARN or LOW of a value as sent; UP = more is better. */
export function levelOf(
  value: string,
  t: { good: number; warn: number },
  direction: 'UP' | 'DOWN' | 'NONE',
): 'GOOD' | 'WARN' | 'LOW' | undefined {
  if (direction === 'NONE') return undefined;
  const reached = (limit: number) => {
    const c = compareDec(value, limit.toFixed(4));
    return direction === 'UP' ? c >= 0 : c <= 0;
  };
  return reached(t.good) ? 'GOOD' : reached(t.warn) ? 'WARN' : 'LOW';
}

type Limits = { good: number; warn: number };
type Judge = { direction: KpiDirection; thresholds: Limits | null };
/**
 * Direction and limits by which a value is judged (P11-B220), the same for every place that shows one. The two figures
 * about targets take the direction of their target: where its KPI says "lower is better" the target is an allowed maximum.
 * The limits of the organization are for a target that is to be reached, so they count from the other side of "exactly
 * reached" (100 %, a gap of 0): 80 and 60 become 120 and 140. But a maximum that is exceeded is missed (P11-B210): never good.
 */
export function judgeOf(
  v: { direction: KpiDirection; thresholds: Limits | null; formula: KpiFormula | null },
  type: { direction: KpiDirection } | null,
): Judge {
  const own = { direction: v.direction, thresholds: v.thresholds };
  if (v.formula?.kind !== 'TARGET' || type?.direction !== 'DOWN' || v.direction === 'NONE') return own;
  const share = !!v.formula.denominator;
  const reached = share ? v.formula.scale : 0;
  // less of the maximum is better; the gap is what is left of it, so there more is
  const direction = share ? 'DOWN' : 'UP';
  if (!v.thresholds) return { direction, thresholds: null };
  const turned = (x: number) => (v.direction === direction ? x : 2 * reached - x);
  const good = turned(v.thresholds.good);
  const kept = share ? Math.min(good, reached) : Math.max(good, reached);
  return { direction, thresholds: { good: kept, warn: turned(v.thresholds.warn) } };
}

/** An empty statement for a predicate list that has no parts. */
export const andAll = (parts: Prisma.Sql[]): Prisma.Sql =>
  parts.length ? Prisma.join(parts, ' AND ') : Prisma.sql`TRUE`;
