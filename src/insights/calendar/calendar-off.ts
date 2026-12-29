import { Injectable } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { weeklyOffOn } from '../../org-setup/org-setup.service.js';
import { textIn } from '../kpi/definitions.js';

export type DayOff = { kind: 'WEEKLY_OFF' | 'HOLIDAY'; name: string | null; half: boolean; optional: boolean };
type HolidayRow = {
  calendar_id: string | null;
  territory_node_id: string | null;
  date: IsoDay;
  name: string;
  labels: unknown;
  optional: boolean;
};
type OffRow = {
  calendar_id: string;
  weekday: number;
  weeks: number[];
  half_day: boolean;
  effective_from: Date | null;
  effective_to: Date | null;
};

const days = (from: IsoDay, to: IsoDay): IsoDay[] => {
  const out: IsoDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};

/**
 * Holidays and weekly offs of the calendar (PHASE11_CONTRACT §7.1), the rules of AttendanceContext.classify on a range:
 * the calendar of the day (the person's own, else the organization's default in force), its weekly offs (full or half),
 * its holidays and those of the organization, and holidays of a territory where the person is placed below it.
 * Optional holidays are shown as optional; they are no day off of the attendance figures.
 */
@Injectable()
export class CalendarDaysOff {
  /** One person: their own calendar and territory, day by day. */
  async person(tx: Tx, userId: string, from: IsoDay, to: IsoDay, language: string): Promise<Map<IsoDay, DayOff[]>> {
    const rows = await tx.$queryRaw<{ date: IsoDay; calendar_id: string | null; node_id: string | null }[]>`
      SELECT d::date::text AS date,
             COALESCE(
               (SELECT ec.calendar_id::text FROM employee_calendars ec JOIN calendars c ON c.id = ec.calendar_id
                  AND c.deleted_at IS NULL
                 WHERE ec.user_id = ${userId}::uuid AND ec.effective_from <= d::date
                   AND (ec.effective_to IS NULL OR ec.effective_to >= d::date)
                 ORDER BY ec.effective_from DESC LIMIT 1),
               ${defaultCalendarSql(Prisma.sql`d::date`)}) AS calendar_id,
             (SELECT a.node_id::text FROM node_user_assignments a
               WHERE a.user_id = ${userId}::uuid AND a.tree_key = ${TERRITORY_TREE} AND a.is_primary
                 AND a.effective_from <= d::date AND (a.effective_to IS NULL OR a.effective_to >= d::date)
               ORDER BY a.effective_from DESC, a.created_at DESC LIMIT 1) AS node_id
        FROM generate_series(${from}::date, ${to}::date, interval '1 day') d`;
    return this.build(tx, from, to, language, (day) => {
      const r = rows.find((x) => x.date === day);
      return { calendarId: r?.calendar_id ?? null, nodeId: r?.node_id ?? null };
    });
  }

  /**
   * A node: the organization's default calendar and the holidays that apply to everybody (no territory). `mixed`:
   * somebody placed in the node in these days has another calendar, or a holiday of their territory falls in them.
   */
  async node(
    tx: Tx,
    node: { id: string; treeKey: string },
    from: IsoDay,
    to: IsoDay,
    language: string,
  ): Promise<{ days: Map<IsoDay, DayOff[]>; mixed: boolean }> {
    const rows = await tx.$queryRaw<{ date: IsoDay; calendar_id: string | null }[]>`
      SELECT d::date::text AS date, ${defaultCalendarSql(Prisma.sql`d::date`)} AS calendar_id
        FROM generate_series(${from}::date, ${to}::date, interval '1 day') d`;
    const out = await this.build(tx, from, to, language, (day) => ({
      calendarId: rows.find((x) => x.date === day)?.calendar_id ?? null,
      nodeId: null,
    }));
    const people = Prisma.sql`SELECT DISTINCT a.user_id FROM node_user_assignments a
        JOIN hierarchy_closure h ON h.descendant_id = a.node_id AND h.ancestor_id = ${node.id}::uuid
         AND h.tree_key = ${node.treeKey}
       WHERE a.tree_key = ${node.treeKey} AND a.is_primary AND a.effective_from <= ${to}::date
         AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)`;
    const [m] = await tx.$queryRaw<{ mixed: boolean }[]>`
      SELECT EXISTS (
               SELECT 1 FROM employee_calendars ec JOIN calendars c ON c.id = ec.calendar_id AND c.deleted_at IS NULL
                 JOIN generate_series(${from}::date, ${to}::date, interval '1 day') d
                   ON ec.effective_from <= d::date AND (ec.effective_to IS NULL OR ec.effective_to >= d::date)
                WHERE ec.user_id IN (${people})
                  AND ec.calendar_id IS DISTINCT FROM ${defaultCalendarSql(Prisma.sql`d::date`)}::uuid)
          OR EXISTS (
               SELECT 1 FROM holidays hd
                 JOIN hierarchy_closure hc ON hc.ancestor_id = hd.territory_node_id AND hc.tree_key = ${TERRITORY_TREE}
                 JOIN node_user_assignments t ON t.node_id = hc.descendant_id AND t.tree_key = ${TERRITORY_TREE}
                  AND t.is_primary AND t.effective_from <= hd.date AND (t.effective_to IS NULL OR t.effective_to >= hd.date)
                WHERE hd.deleted_at IS NULL AND hd.territory_node_id IS NOT NULL
                  AND hd.date BETWEEN ${from}::date AND ${to}::date AND t.user_id IN (${people})) AS mixed`;
    return { days: out, mixed: !!m?.mixed };
  }

  private async build(
    tx: Tx,
    from: IsoDay,
    to: IsoDay,
    language: string,
    of: (day: IsoDay) => { calendarId: string | null; nodeId: string | null },
  ): Promise<Map<IsoDay, DayOff[]>> {
    const list = days(from, to);
    const calendars = [...new Set(list.map((d) => of(d).calendarId).filter((x): x is string => !!x))];
    const offs = calendars.length
      ? await tx.$queryRaw<OffRow[]>`
          SELECT calendar_id::text, weekday, weeks, half_day, effective_from, effective_to
            FROM weekly_offs WHERE calendar_id = ANY(${calendars}::uuid[])`
      : [];
    const hols = await tx.$queryRaw<HolidayRow[]>`
      SELECT calendar_id::text, territory_node_id::text, date::text, name, labels, optional
        FROM holidays WHERE deleted_at IS NULL AND date BETWEEN ${from}::date AND ${to}::date
       ORDER BY optional, name`;
    const nodes = [...new Set(list.map((d) => of(d).nodeId).filter((x): x is string => !!x))];
    const holNodes = [...new Set(hols.flatMap((h) => (h.territory_node_id ? [h.territory_node_id] : [])))];
    const under = new Set<string>();
    if (nodes.length && holNodes.length) {
      const rows = await tx.$queryRaw<{ a: string; d: string }[]>`
        SELECT ancestor_id::text AS a, descendant_id::text AS d FROM hierarchy_closure
         WHERE ancestor_id = ANY(${holNodes}::uuid[]) AND descendant_id = ANY(${nodes}::uuid[])`;
      for (const r of rows) under.add(`${r.a}|${r.d}`);
    }
    const out = new Map<IsoDay, DayOff[]>();
    for (const day of list) {
      const { calendarId, nodeId } = of(day);
      const list: DayOff[] = [];
      for (const h of hols) {
        if (h.date !== day || (h.calendar_id && h.calendar_id !== calendarId)) continue;
        if (h.territory_node_id && !(nodeId && under.has(`${h.territory_node_id}|${nodeId}`))) continue;
        const labels = (h.labels && typeof h.labels === 'object' ? h.labels : {}) as Record<string, string>;
        list.push({ kind: 'HOLIDAY', name: textIn(labels, language, h.name), half: false, optional: h.optional });
      }
      const off = calendarId
        ? weeklyOffOn(
            offs
              .filter((o) => o.calendar_id === calendarId)
              .map((o) => ({
                weekday: o.weekday,
                weeks: o.weeks,
                halfDay: o.half_day,
                effectiveFrom: o.effective_from,
                effectiveTo: o.effective_to,
              })),
            day,
          )
        : null;
      if (off) list.push({ kind: 'WEEKLY_OFF', name: null, half: off === 'HALF', optional: false });
      out.set(day, list);
    }
    return out;
  }
}

/** The organization's default calendar on a day: the period in force, else the calendar marked default. */
function defaultCalendarSql(day: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`COALESCE(
    (SELECT p.calendar_id::text FROM default_calendar_periods p JOIN calendars c ON c.id = p.calendar_id
      WHERE p.effective_from <= ${day} AND c.deleted_at IS NULL ORDER BY p.effective_from DESC LIMIT 1),
    (SELECT c.id::text FROM calendars c WHERE c.is_default AND c.deleted_at IS NULL LIMIT 1))`;
}

