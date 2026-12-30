import { Prisma } from '../../../generated/prisma/client.js';
import type { ReportRun } from '../report-types.js';

/**
 * Category of a record's state in the workflow version of that record (§4.2a "states by category, never by code"): the
 * definition of `key` and `version`, state `code`. NULL for a code that the version does not know.
 */
export const stateCategory = (key: string, version: Prisma.Sql, code: Prisma.Sql): Prisma.Sql => Prisma.sql`(
  SELECT st ->> 'category' FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') st
   WHERE wd.key = ${key} AND wd.version = ${version} AND st ->> 'code' = ${code} LIMIT 1)`;

/** The organization day of a moment. */
export const dayIn = (tz: string, t: Prisma.Sql): Prisma.Sql => Prisma.sql`(${t} AT TIME ZONE ${tz})::date`;

/**
 * The moment lies on a day of the period in the organization's zone. A range on the moment itself, so that an index on
 * the column is used, widened by some hours because a local midnight can come twice or not at all (a clock put back over
 * midnight); the day condition decides. The rule of `dueWithinSql` of the calendar (B9): one function once both are merged.
 */
export const momentIn = (run: ReportRun, t: Prisma.Sql): Prisma.Sql => {
  const tz = run.c.timezone;
  return Prisma.sql`${t} >= (${run.days.from}::date::timestamp AT TIME ZONE ${tz}) - interval '6 hours'
    AND ${t} < ((${run.days.to}::date + 1)::timestamp AT TIME ZONE ${tz}) + interval '6 hours'
    AND (${t} AT TIME ZONE ${tz})::date BETWEEN ${run.days.from}::date AND ${run.days.to}::date`;
};
