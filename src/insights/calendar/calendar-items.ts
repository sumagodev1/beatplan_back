import { Injectable } from '@nestjs/common';
import { addDays, dateToDay, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { countedItemSql, livePlanKeys, plannedOnceSql } from '../../planning/kpi-engine.js';
import { masterValues } from '../../planning/planning-masters.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { textIn } from '../kpi/definitions.js';
import type { CalendarLayerKey } from './calendar-layers.js';

export const ITEMS_PER_CELL = 50;
export type CalendarItemView = {
  id: string;
  title: string;
  time: string | null;
  state: string;
  stateLabel?: string;
  link: { kind: 'VISIT' | 'PLAN_ITEM' | 'TASK' | 'LEAVE' | 'ATTENDANCE'; id: string; date: IsoDay };
};
export type Cell = { items: CalendarItemView[]; more: number };
type Clock = { today: IsoDay; timezone: string; language: string };
type Raw = {
  id: string;
  date: IsoDay;
  title: string | null;
  time: Date | null;
  state: string;
  label: unknown;
  n: bigint;
};

/**
 * What stands behind a person's cell (PHASE11_CONTRACT §7.1): at most 50 items per day and layer, then a count. The
 * same rules as the §2.4 measures of the cell (facts-sql.ts, work-sql.ts, AttendanceContext.leaveParts), read from
 * the records, so a cell and its items agree; the count of the cell stays the KPI's.
 */
@Injectable()
export class CalendarItems {
  async of(
    tx: Tx,
    layer: CalendarLayerKey,
    userId: string,
    from: IsoDay,
    to: IsoDay,
    c: Clock,
  ): Promise<Map<IsoDay, Cell>> {
    switch (layer) {
      case 'planned_visits':
      case 'pending_visits':
        return this.planItems(tx, layer, userId, from, to, c);
      case 'completed_visits':
        return this.cells(await this.completed(tx, userId, from, to), c, 'VISIT');
      case 'tasks':
        return this.cells(await this.tasks(tx, userId, from, to, c), c, 'TASK');
      case 'leave':
        return this.leave(tx, userId, from, to, c);
      case 'attendance':
        return this.cells(await this.attendance(tx, userId, from, to), c, 'ATTENDANCE');
    }
  }

  private cells(rows: Raw[], c: Clock, kind: CalendarItemView['link']['kind']): Map<IsoDay, Cell> {
    const out = new Map<IsoDay, Cell>();
    for (const r of rows) {
      const cell = out.get(r.date) ?? { items: [], more: 0 };
      const total = Number(r.n);
      cell.more = Math.max(0, total - ITEMS_PER_CELL);
      const labels = r.label && typeof r.label === 'object' ? (r.label as Record<string, string>) : null;
      cell.items.push({
        id: r.id,
        title: r.title ?? '',
        time: r.time ? r.time.toISOString() : null,
        state: r.state,
        ...(labels ? { stateLabel: textIn(labels, c.language, r.state) } : {}),
        link: { kind, id: r.id, date: r.date },
      });
      out.set(r.date, cell);
    }
    return out;
  }

  /** Items of plans in force, each counted item once; pending also lists the missed ones (`missed` of the cell). */
  private async planItems(
    tx: Tx,
    layer: 'planned_visits' | 'pending_visits',
    userId: string,
    from: IsoDay,
    to: IsoDay,
    c: Clock,
  ): Promise<Map<IsoDay, Cell>> {
    const live = await livePlanKeys(tx);
    const which =
      layer === 'planned_visits'
        ? Prisma.sql`once`
        : Prisma.sql`once AND ((state = 'PENDING' OR (state = 'PLANNED' AND date < ${c.today}::date))
            OR (state NOT IN ('EXECUTED', 'CANCELLED') AND (state = 'MISSED' OR missed_ex)))`;
    const rows = await tx.$queryRaw<Raw[]>`
      WITH ii AS (
        SELECT i.id, i.date, COALESCE(cu.name, i.title) AS title, i.state, i.sequence,
               ${plannedOnceSql(Prisma.sql`i`, Prisma.sql`pl`, live)} AS once,
               EXISTS (SELECT 1 FROM exception_events e
                        WHERE e.plan_item_id IN (i.id, i.source_item_id) AND e.kind = 'MISSED') AS missed_ex
          FROM plan_items i
          JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
               AND (pl.workflow_version || ':' || pl.status) = ANY(${live}::text[])
          LEFT JOIN customers cu ON cu.id = i.customer_id
         WHERE i.user_id = ${userId}::uuid AND i.item_type = 'VISIT' AND i.deleted_at IS NULL
           AND i.date BETWEEN ${from}::date AND ${to}::date),
      x AS (
        SELECT id::text, date::text, title, NULL::timestamptz AS time, state, NULL::jsonb AS label,
               count(*) OVER (PARTITION BY date) AS n,
               row_number() OVER (PARTITION BY date ORDER BY sequence NULLS LAST, title, id) AS k
          FROM ii WHERE ${which})
      SELECT * FROM x WHERE k <= ${ITEMS_PER_CELL} ORDER BY date, k`;
    return this.cells(rows, c, 'PLAN_ITEM');
  }

  /** Visits of the person by planned day, category DONE, never a rejected unplanned visit. */
  private completed(tx: Tx, userId: string, from: IsoDay, to: IsoDay): Promise<Raw[]> {
    return tx.$queryRaw<Raw[]>`
      WITH st AS (
        SELECT wd.version, s ->> 'code' AS code, s -> 'labels' AS labels
          FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
      x AS (
        SELECT v.id::text, v.planned_date::text AS date, cu.name AS title,
               COALESCE(v.completed_at, v.check_out_at) AS time, v.status AS state, st.labels AS label,
               count(*) OVER (PARTITION BY v.planned_date) AS n,
               row_number() OVER (PARTITION BY v.planned_date ORDER BY COALESCE(v.completed_at, v.check_out_at), v.id) AS k
          FROM visits v JOIN st ON st.version = v.workflow_version AND st.code = v.status
          JOIN customers cu ON cu.id = v.customer_id
         WHERE v.user_id = ${userId}::uuid AND v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
           AND v.planned_date BETWEEN ${from}::date AND ${to}::date)
      SELECT * FROM x WHERE k <= ${ITEMS_PER_CELL} ORDER BY date, k`;
  }

  /** Tasks of the assignee by due day (organization time), not cancelled (§7.1: also today and later, all of them). */
  private tasks(tx: Tx, userId: string, from: IsoDay, to: IsoDay, c: Clock): Promise<Raw[]> {
    return tx.$queryRaw<Raw[]>`
      WITH st AS (
        SELECT wd.version, s ->> 'code' AS code, s ->> 'category' AS category, s -> 'labels' AS labels
          FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s WHERE wd.key = 'task'),
      x AS (
        SELECT t.id::text, (t.due_at AT TIME ZONE ${c.timezone})::date::text AS date, t.title, t.due_at AS time,
               t.status AS state, st.labels AS label,
               count(*) OVER (PARTITION BY (t.due_at AT TIME ZONE ${c.timezone})::date) AS n,
               row_number() OVER (PARTITION BY (t.due_at AT TIME ZONE ${c.timezone})::date ORDER BY t.due_at, t.id) AS k
          FROM tasks t JOIN st ON st.version = t.workflow_version AND st.code = t.status
         WHERE t.assignee_user_id = ${userId}::uuid AND t.deleted_at IS NULL AND st.category <> 'CANCELLED'
           AND (t.due_at AT TIME ZONE ${c.timezone})::date BETWEEN ${from}::date AND ${to}::date)
      SELECT * FROM x WHERE k <= ${ITEMS_PER_CELL} ORDER BY date, k`;
  }

  /** Rows of the attendance register. */
  private async attendance(tx: Tx, userId: string, from: IsoDay, to: IsoDay): Promise<Raw[]> {
    const status = await masterValues(tx, 'attendance_status');
    const rows = await tx.$queryRaw<{ id: string; date: IsoDay; time: Date | null; state: string | null }[]>`
      SELECT a.id::text, a.date::text, a.check_in_at AS time, a.status_code AS state
        FROM attendance_days a
       WHERE a.user_id = ${userId}::uuid AND a.deleted_at IS NULL AND a.date BETWEEN ${from}::date AND ${to}::date
       ORDER BY a.date`;
    return rows.map((r) => ({
      id: r.id,
      date: r.date,
      title: null,
      time: r.time,
      state: r.state ?? 'NONE',
      label: r.state ? (status.get(r.state)?.labels ?? null) : null,
      n: 1n,
    }));
  }

  /** Approved leave on the days it charges (AttendanceContext.leaveParts: the day list, else every day of the range). */
  private async leave(tx: Tx, userId: string, from: IsoDay, to: IsoDay, c: Clock): Promise<Map<IsoDay, Cell>> {
    const types = await masterValues(tx, 'leave_type');
    const rows = await tx.$queryRaw<
      { id: string; type_code: string; from_date: Date; to_date: Date; status: string; day_list: unknown }[]
    >`
      SELECT r.id::text, r.type_code, r.from_date, r.to_date, r.status, r.day_list
        FROM leave_requests r
       WHERE r.user_id = ${userId}::uuid AND r.status = 'APPROVED'
         AND r.from_date <= ${to}::date AND r.to_date >= ${from}::date
       ORDER BY r.created_at, r.id`;
    const out = new Map<IsoDay, Cell>();
    for (const r of rows) {
      const first = dateToDay(r.from_date);
      const last = dateToDay(r.to_date);
      const listed = Array.isArray(r.day_list)
        ? (r.day_list as unknown[])
            .map((x) => (x && typeof x === 'object' ? (x as { date?: unknown; amount?: unknown }) : {}))
            .filter((x) => typeof x.date === 'string' && typeof x.amount === 'number' && x.amount > 0)
            .map((x) => x.date as IsoDay)
        : [];
      const charged: IsoDay[] = listed;
      if (!listed.length) for (let d = first; d <= last; d = addDays(d, 1)) charged.push(d);
      const t = types.get(r.type_code);
      for (const day of charged) {
        if (day < from || day > to) continue;
        const cell = out.get(day) ?? { items: [], more: 0 };
        if (cell.items.length < ITEMS_PER_CELL)
          cell.items.push({
            id: r.id,
            title: t ? textIn(t.labels, c.language, r.type_code) : r.type_code,
            time: null,
            state: r.status,
            link: { kind: 'LEAVE', id: r.id, date: day },
          });
        else cell.more++;
        out.set(day, cell);
      }
    }
    return out;
  }
}
