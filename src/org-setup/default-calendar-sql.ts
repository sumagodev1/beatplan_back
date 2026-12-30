import { Prisma } from '../generated/prisma/client.js';

/**
 * The organization's default calendar on a day (uuid, or NULL): the default-calendar period in force on `day`, else
 * the calendar marked default. One definition for attendance, plan generation, the organization set-up and the
 * calendar of Insights (review of B9 speed, point 6).
 */
export function defaultCalendarSql(day: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`COALESCE(
    (SELECT p.calendar_id FROM default_calendar_periods p JOIN calendars c ON c.id = p.calendar_id
      WHERE p.effective_from <= ${day} AND c.deleted_at IS NULL ORDER BY p.effective_from DESC LIMIT 1),
    (SELECT c.id FROM calendars c WHERE c.is_default AND c.deleted_at IS NULL LIMIT 1))`;
}
