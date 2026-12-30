import { Injectable } from '@nestjs/common';
import { addDays, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { weeklyOffOn } from '../../org-setup/org-setup.service.js';
import { textIn } from '../kpi/definitions.js';
import { defaultCalendarSql } from '../../org-setup/default-calendar-sql.js';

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
               ${defaultCalendarSql(Prisma.sql`d::date`)}::text) AS calendar_id,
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
      SELECT d::date::text AS date, ${defaultCalendarSql(Prisma.sql`d::date`)}::text AS calendar_id
        FROM generate_series(${from}::date, ${to}::date, interval '1 day') d`;
    const out = await this.build(tx, from, to, language, (day) => ({
      calendarId: rows.find((x) => x.date === day)?.calendar_id ?? null,
      nodeId: null,
    }));
    // review B9 #2 (P11-C63): a person counts only on the days they stand in the node, by the structure of that day
    const standing = Prisma.sql`SELECT a.user_id, d.day FROM d
          JOIN node_user_assignments a ON a.tree_key = ${node.treeKey} AND a.is_primary
           AND a.effective_from <= d.day AND (a.effective_to IS NULL OR a.effective_to >= d.day)
          JOIN hierarchy_closure_history h ON h.tree_key = ${node.treeKey} AND h.ancestor_id = ${node.id}::uuid
           AND h.descendant_id = a.node_id AND h.valid_from <= d.day AND (h.valid_to IS NULL OR h.valid_to > d.day)`;
    const [m] = await tx.$queryRaw<{ mixed: boolean }[]>`
      WITH d AS (SELECT gs::date AS day FROM generate_series(${from}::date, ${to}::date, interval '1 day') gs),
      -- the default calendar once per day, not again for every person of the day (review of a9228f67)
      dc AS MATERIALIZED (SELECT d.day, ${defaultCalendarSql(Prisma.sql`d.day`)}::text AS id FROM d),
      -- review of the speed (B9 times, a24b0e4d's variant): the days a person stands in the node are built only for
      -- the people whose own calendar differs from the default on some day of the period, and only for the days with a
      -- holiday of an area; never for every person and day of the node (210 000 lookups, 3.6 to 7.6 s when everybody
      -- has an own calendar). Both sets are wider than the answer needs; the checks below decide as before.
      -- IS TRUE keeps each set a hashed subplan (see FigureReader.personWithin).
      diff AS MATERIALIZED (
        SELECT DISTINCT e.user_id FROM dc JOIN employee_calendars e ON e.effective_from <= dc.day
           AND (e.effective_to IS NULL OR e.effective_to >= dc.day)
         WHERE e.calendar_id::text IS DISTINCT FROM dc.id),
      own_days AS MATERIALIZED (
        ${standing}
         WHERE (a.user_id IN (SELECT diff.user_id FROM diff)) IS TRUE),
      holiday_days AS MATERIALIZED (
        ${standing}
         WHERE (d.day IN (SELECT hd.date FROM holidays hd
                           WHERE hd.deleted_at IS NULL AND hd.territory_node_id IS NOT NULL)) IS TRUE)
      SELECT EXISTS (
               SELECT 1 FROM own_days inn
                 JOIN LATERAL (SELECT ec.calendar_id::text AS id FROM employee_calendars ec
                                 JOIN calendars c ON c.id = ec.calendar_id AND c.deleted_at IS NULL
                                WHERE ec.user_id = inn.user_id AND ec.effective_from <= inn.day
                                  AND (ec.effective_to IS NULL OR ec.effective_to >= inn.day)
                                ORDER BY ec.effective_from DESC LIMIT 1) own ON TRUE
                 JOIN dc ON dc.day = inn.day
                WHERE own.id IS DISTINCT FROM dc.id)
          OR EXISTS (
               SELECT 1 FROM holiday_days inn
                 JOIN holidays hd ON hd.deleted_at IS NULL AND hd.territory_node_id IS NOT NULL AND hd.date = inn.day
                 JOIN node_user_assignments t ON t.user_id = inn.user_id AND t.tree_key = ${TERRITORY_TREE} AND t.is_primary
                  AND t.effective_from <= inn.day AND (t.effective_to IS NULL OR t.effective_to >= inn.day)
                 JOIN hierarchy_closure_history th ON th.tree_key = ${TERRITORY_TREE}
                  AND th.ancestor_id = hd.territory_node_id AND th.descendant_id = t.node_id
                  AND th.valid_from <= inn.day AND (th.valid_to IS NULL OR th.valid_to > inn.day)) AS mixed`;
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
    // review B9 #2: a territory holiday by the structure of that day (closure history), not of today
    const under: { a: string; d: string; from: IsoDay; to: IsoDay | null }[] = [];
    if (nodes.length && holNodes.length)
      under.push(
        ...(await tx.$queryRaw<{ a: string; d: string; from: IsoDay; to: IsoDay | null }[]>`
          SELECT ancestor_id::text AS a, descendant_id::text AS d, valid_from::text AS "from", valid_to::text AS "to"
            FROM hierarchy_closure_history
           WHERE tree_key = ${TERRITORY_TREE} AND ancestor_id = ANY(${holNodes}::uuid[])
             AND descendant_id = ANY(${nodes}::uuid[])`),
      );
    const isUnder = (a: string, d: string, day: IsoDay) =>
      under.some((u) => u.a === a && u.d === d && u.from <= day && (u.to === null || u.to > day));
    const out = new Map<IsoDay, DayOff[]>();
    for (const day of list) {
      const { calendarId, nodeId } = of(day);
      const list: DayOff[] = [];
      for (const h of hols) {
        if (h.date !== day || (h.calendar_id && h.calendar_id !== calendarId)) continue;
        if (h.territory_node_id && !(nodeId && isUnder(h.territory_node_id, nodeId, day))) continue;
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
