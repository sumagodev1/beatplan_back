import { Prisma } from '../generated/prisma/client.js';

/**
 * One definition of a PLANNED visit for every "done of planned" figure (simulator part 2; PHASE10_CONTRACT §11.11) and
 * the KPI (`completed_planned_visits` / `unplanned_visits`): a visit is planned when a live plan item points at it —
 * a weekly item, its daily copy, an item of my own daily plan. EXISTS counts a visit once however many items (week +
 * day copy, moved / carried-forward work) link it.
 */
export const visitPlannedSql = (visit: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`EXISTS (SELECT 1 FROM plan_items vpi WHERE vpi.visit_id = ${visit}.id AND vpi.deleted_at IS NULL)`;
