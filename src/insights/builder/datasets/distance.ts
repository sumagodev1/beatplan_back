import { Prisma } from '../../../generated/prisma/client.js';
import { DISTANCE_LIMIT, distanceLimit, distanceOverSql, limitedDistanceSql } from '../../../rbac/position-access.js';
import type { SourceContext } from '../builder-types.js';

/** One limit and one rule for the whole server (§4.2d, B6d): the builder reads those of `PositionAccess`. */
export { DISTANCE_LIMIT, distanceLimit };

/**
 * A limited value above the limit: the limit and half a metre, so that the order, a filter and MIN / MAX see "more than
 * the limit" and the cell says `over` (the number shown is the limit). A limited value is otherwise a full 100.
 */
export const overMark = (limitM: number): number => limitM + 0.5;

/**
 * The check-in distance of a visit as the caller may see it (§4.2d, P11-C72, P11-B161): exact while the GPS module is
 * off, for the person of the visit, for whoever has that person in scope with `gps.timeline.view`, and when the result is
 * INSIDE; otherwise rounded up to the next 100 m and at most the limit (`limitedDistanceSql`), above it the mark
 * (`distanceOverSql`). Every use of the field (column, filter, sort, group, aggregate, rollup) reads this one
 * expression, so none of them tells the stored value.
 */
export function checkInDistance(s: Prisma.Sql, ctx: SourceContext): Prisma.Sql {
  const d = Prisma.sql`${s}.check_in_distance_m`;
  const rule = ctx.distance;
  if (!rule) return Prisma.sql`(${d})::numeric`;
  const result = Prisma.sql`${s}.radius_result`;
  const exact = rule.exact(Prisma.sql`${s}.__user`);
  return Prisma.sql`(CASE WHEN ${distanceOverSql(d, result, exact, rule.limitM)} THEN ${overMark(rule.limitM)}::numeric
      ELSE ${limitedDistanceSql(d, result, exact, rule.limitM)} END)`;
}
