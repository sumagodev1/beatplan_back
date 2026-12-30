import { Prisma } from '../../../generated/prisma/client.js';
import type { SourceContext } from '../builder-types.js';

/** Default of `gps.checkInDistanceLimitM` and its range (PHASE11_CONTRACT §4.2d). */
export const DISTANCE_LIMIT = { default: 1000, min: 100, max: 10_000, step: 100 } as const;

/**
 * The limit of §4.2d: the organization's `gps.checkInDistanceLimitM` (orgOnly; the policy field comes with B6d), else
 * 1,000 m; a value that is not a full 100 counts as the next 100; never below the organization's visit radius.
 */
export function distanceLimit(stored: unknown, radiusM: unknown): number {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const step = DISTANCE_LIMIT.step;
  const up = (v: number) => Math.ceil(v / step) * step;
  const radius = up(Math.max(0, n(radiusM) ?? 0));
  const set = n(stored);
  const limit = set === null ? Math.max(DISTANCE_LIMIT.default, radius) : Math.max(up(set), radius);
  return Math.min(Math.max(limit, DISTANCE_LIMIT.min), Math.max(DISTANCE_LIMIT.max, radius));
}

/**
 * A limited value above the limit: the limit and half a metre, so that the order, a filter and MIN / MAX see "more than
 * the limit" and the cell says `over` (the number shown is the limit). A limited value is otherwise a full 100.
 */
export const overMark = (limitM: number): number => limitM + 0.5;

/**
 * The check-in distance of a visit as the caller may see it (§4.2d, P11-C72, P11-B161): exact while the GPS module is off, for the
 * person of the visit, for whoever has that person in scope with `gps.timeline.view`, and when the result is INSIDE;
 * otherwise rounded up to the next 100 m and at most the limit. Every use of the field (column, filter, sort, group,
 * aggregate, rollup) reads this one expression, so none of them tells the stored value.
 */
export function checkInDistance(s: Prisma.Sql, ctx: SourceContext): Prisma.Sql {
  const d = Prisma.sql`(${s}.check_in_distance_m)::numeric`;
  const rule = ctx.distance;
  if (!rule) return d;
  return Prisma.sql`(CASE WHEN ${s}.check_in_distance_m IS NULL THEN NULL
      WHEN ${rule.exact(Prisma.sql`${s}.__user`)} OR ${s}.radius_result = 'INSIDE' THEN ${d}
      WHEN ${d} > ${rule.limitM}::numeric THEN ${overMark(rule.limitM)}::numeric
      ELSE ceil(${d} / ${DISTANCE_LIMIT.step}::numeric) * ${DISTANCE_LIMIT.step}::numeric END)`;
}
