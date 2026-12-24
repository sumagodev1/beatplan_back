import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/**
 * One definition of a PLANNED visit for every "done of planned" figure (simulator part 2; PHASE10_CONTRACT §11.11) and
 * the KPI (`completed_planned_visits` / `unplanned_visits`): a visit is planned when a live plan item points at it —
 * a weekly item, its daily copy, an item of my own daily plan. EXISTS counts a visit once however many items (week +
 * day copy, moved / carried-forward work) link it.
 */
export const visitPlannedSql = (visit: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM plan_items vpi WHERE vpi.visit_id = ${visit}.id AND vpi.deleted_at IS NULL)`;

/** Of `ids`, the visits that are planned (`visitPlannedSql`) — one query. */
export async function plannedVisitIds(tx: Tx, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT v.id::text FROM visits v WHERE v.id = ANY(${ids}::uuid[]) AND ${visitPlannedSql(Prisma.sql`v`)}`;
  return new Set(rows.map((r) => r.id));
}

/** `done` split into planned / unplanned (plannedDone + unplannedDone = done). */
export const doneSplit = (done: number, plannedDone: number) => ({
  plannedDone,
  unplannedDone: Math.max(0, done - plannedDone),
});
