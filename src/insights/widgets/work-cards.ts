import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { attendanceEmployeeSql, AttendanceContext } from '../../attendance/attendance-context.js';
import { BeatsService } from '../../beats/beats.service.js';
import { addDays, dayToDate, startOfDayIn } from '../../common/dates.js';
import type {
  WidgetAlerts,
  WidgetApprovals,
  WidgetAttendance,
  WidgetExceptions,
  WidgetIssues,
  WidgetLiveMap,
  WidgetMissed,
  WidgetMyAttendance,
  WidgetMyBeat,
  WidgetMyPending,
  WidgetOrgCounts,
  WidgetReplanning,
  WidgetTasks,
  WidgetVisits,
} from '../../contracts/dashboards.js';
import { Prisma } from '../../generated/prisma/client.js';
import { TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import { loadPublishedWorkflow } from '../../mobile/workflow.js';
import { masterValues } from '../../planning/planning-masters.js';
import { seesAll } from '../../rbac/scope.service.js';
import { permissionOff, TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { doneSplit, visitPlannedSql } from '../../visits/visit-counts.js';
import { textIn } from '../kpi/definitions.js';
import { FigureAccess } from '../kpi/figure-access.js';
import type { Card } from './card.js';
import {
  ALERT_ACCESS,
  type AlertKey,
  type ConfigOf,
  COUNT_ACCESS,
  EXCEPTION_LABELS,
  type OrgCountKey,
} from './catalogue.js';

type Out<T extends z.ZodType> = z.output<T>;
type State = Out<typeof WidgetAttendance>['list'][number]['state'];
type Category = 'OPEN' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED';
/** Opens the card for the key of one of its lines; null = the scope of that key does not hold the filters. */
type Open = (requires: string) => Promise<Card | null>;

const n = (sql: Prisma.Sql) => Prisma.sql`count(*) FILTER (WHERE ${sql})::int`;
/** A card is small: more points say nothing on it. */
export const MAP_POINTS = 200;
/** Order of the people in the attendance card: who is missing comes first. */
const FIRST: Record<State, number> = { NOT_CHECKED_IN: 0, ABSENT: 1, ON_LEAVE: 2, ATTENDED: 3, DAY_OFF: 4 };
const MISSING: readonly State[] = ['NOT_CHECKED_IN', 'ABSENT', 'ON_LEAVE'];

/** The cards that are no KPI (PHASE11_CONTRACT §3.3). Whom they count is decided by the `Card` they get. */
@Injectable()
export class WorkCards {
  constructor(
    private readonly att: AttendanceContext,
    private readonly tracking: TrackingAdminService,
    private readonly beats: BeatsService,
    private readonly access: FigureAccess,
  ) {}

  // ───────────────────────────── attendance ─────────────────────────────

  /** Active people who mark attendance; `missing` = the list names only those who are not here. */
  async attendance(c: Card, length: number, page: number, missing: boolean): Promise<Out<typeof WidgetAttendance>> {
    const people = await c.tx.$queryRaw<{ id: string; name: string; code: string | null }[]>`
      SELECT u.id::text, u.full_name AS name, u.employee_code AS code FROM users u
       WHERE u.status = 'ACTIVE' AND ${attendanceEmployeeSql(Prisma.sql`u.id`)} AND ${c.people(Prisma.sql`u.id`)}
       ORDER BY u.full_name, u.id`;
    const ids = people.map((p) => p.id);
    const states = await this.states(c, ids);
    const all = people.map((p) => ({ userId: p.id, name: p.name, employeeCode: p.code, ...states.get(p.id)! }));
    const of = (s: State) => all.filter((p) => p.state === s).length;
    const list = all
      .filter((p) => !missing || MISSING.includes(p.state))
      .sort((a, b) => FIRST[a.state] - FIRST[b.state]);
    return {
      date: c.today,
      people: all.length,
      expected: of('ATTENDED') + of('NOT_CHECKED_IN') + of('ABSENT'),
      attended: of('ATTENDED'),
      late: all.filter((p) => p.state === 'ATTENDED' && (p.lateMinutes ?? 0) > 0).length,
      notCheckedIn: of('NOT_CHECKED_IN'),
      onLeave: of('ON_LEAVE'),
      absent: of('ABSENT'),
      dayOff: of('DAY_OFF'),
      list: list.slice((page - 1) * length, page * length),
      page,
      pageSize: length,
      total: list.length,
    };
  }

  /** The state of today, by the rules of the attendance screen (`AttendanceAdminService.teamToday`). */
  private async states(c: Card, ids: string[]) {
    const out = new Map<string, { state: State; checkInAt: string | null; lateMinutes: number | null }>();
    if (!ids.length) return out;
    const rows = await c.tx.attendanceDay.findMany({
      where: { userId: { in: ids }, date: dayToDate(c.today), deletedAt: null },
      select: { userId: true, checkInAt: true, source: true, statusCode: true, lateMinutes: true },
    });
    const by = new Map(rows.map((r) => [r.userId, r]));
    const cls = await this.att.classify(c.tx, c.today, ids);
    const masters = await this.att.masters(c.tx);
    for (const id of ids) {
      const d = by.get(id);
      const day = cls.get(id);
      const kind = d?.statusCode ? masters.kindOfCode.get(d.statusCode) : undefined;
      let state: State = 'NOT_CHECKED_IN';
      if (d?.checkInAt) state = 'ATTENDED';
      else if (d?.source === 'LEAVE' || day?.leave?.part === 'FULL') state = 'ON_LEAVE';
      else if (kind === 'ABSENT') state = 'ABSENT';
      else if (day?.nonWorking) state = 'DAY_OFF';
      out.set(id, { state, checkInAt: d?.checkInAt?.toISOString() ?? null, lateMinutes: d?.lateMinutes ?? null });
    }
    return out;
  }

  async myAttendance(c: Card): Promise<Out<typeof WidgetMyAttendance>> {
    const me = c.auth.userId;
    const d = await c.tx.attendanceDay.findFirst({ where: { userId: me, date: dayToDate(c.today), deletedAt: null } });
    const day = (await this.att.classify(c.tx, c.today, [me])).get(me);
    const leave = d?.source === 'LEAVE' || day?.leave?.part === 'FULL';
    let state: Out<typeof WidgetMyAttendance>['state'] = 'NOT_CHECKED_IN';
    if (d?.checkInAt) state = d.checkOutAt ? 'CHECKED_OUT' : d.onBreakSince ? 'ON_BREAK' : 'CHECKED_IN';
    return {
      date: c.today,
      state,
      dayOff: leave ? 'LEAVE' : (day?.nonWorking?.kind ?? null),
      checkInAt: d?.checkInAt?.toISOString() ?? null,
      checkOutAt: d?.checkOutAt?.toISOString() ?? null,
      lateMinutes: d?.lateMinutes ?? null,
    };
  }

  // ───────────────────────────── visits ─────────────────────────────

  /** `alias.status` is a state of this category in the published workflow. */
  private async category(c: Card, workflow: string) {
    const states = (await loadPublishedWorkflow(c.tx, workflow))?.definition.states ?? [];
    return (cat: Category, status: Prisma.Sql) =>
      Prisma.sql`${status} = ANY(${states.filter((s) => s.category === cat).map((s) => s.code)}::text[])`;
  }

  /** Today's visits by the definitions of the visit monitoring and of the KPIs (`visitPlannedSql`). */
  async visits(c: Card): Promise<Out<typeof WidgetVisits>> {
    const is = await this.category(c, 'visit');
    const s = Prisma.sql`v.status`;
    const [r] = await c.tx.$queryRaw<
      { planned: number; done: number; planned_done: number; in_progress: number; missed: number }[]
    >`
      SELECT ${n(Prisma.sql`v.source = 'PLANNED'`)} AS planned, ${n(is('DONE', s))} AS done,
             ${n(Prisma.sql`${is('DONE', s)} AND ${visitPlannedSql(Prisma.sql`v`)}`)} AS planned_done,
             ${n(is('IN_PROGRESS', s))} AS in_progress,
             ${n(Prisma.sql`${is('CANCELLED', s)} AND (v.missed_reason IS NOT NULL
                  OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.id = v.plan_item_id AND pi.state = 'MISSED'))`)} AS missed
        FROM visits v
       WHERE v.deleted_at IS NULL AND v.planned_date = ${c.today}::date
         AND ${c.people(Prisma.sql`v.user_id`)} AND ${c.customer(Prisma.sql`v.customer_id`)}`;
    return {
      date: c.today,
      planned: r!.planned,
      done: r!.done,
      ...doneSplit(r!.done, r!.planned_done),
      inProgress: r!.in_progress,
      missed: r!.missed,
    };
  }

  async myBeat(c: Card): Promise<Out<typeof WidgetMyBeat>> {
    const me = c.auth.userId;
    const beats = await c.tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT DISTINCT b.id::text, b.name FROM visits v
        JOIN plan_items i ON i.id = v.plan_item_id AND i.deleted_at IS NULL
        JOIN beats b ON b.id = i.beat_id
       WHERE v.user_id = ${me}::uuid AND v.planned_date = ${c.today}::date AND v.deleted_at IS NULL ORDER BY b.name, 1`;
    const is = await this.category(c, 'visit');
    const [next] = await c.tx.$queryRaw<{ id: string; customer: string; name: string }[]>`
      SELECT v.id::text, v.customer_id::text AS customer, cu.name FROM visits v JOIN customers cu ON cu.id = v.customer_id
       WHERE v.user_id = ${me}::uuid AND v.planned_date = ${c.today}::date AND v.deleted_at IS NULL
         AND ${is('OPEN', Prisma.sql`v.status`)}
       ORDER BY v.sequence NULLS LAST, v.created_at, v.id LIMIT 1`;
    return {
      date: c.today,
      beats,
      visits: await this.visits(c),
      next: next ? { visitId: next.id, customerId: next.customer, customerName: next.name } : null,
    };
  }

  /** Open work of the person that is due by today, and what was missed and is not decided yet. */
  async myPending(c: Card): Promise<Out<typeof WidgetMyPending>> {
    const me = c.auth.userId;
    const is = await this.category(c, 'visit');
    const count = async (module: string, sql: Prisma.Sql) => (c.viewer.modules.has(module) ? this.count(c, sql) : 0);
    const visits = await count(
      'visits',
      Prisma.sql`visits v WHERE v.user_id = ${me}::uuid AND v.deleted_at IS NULL AND v.planned_date <= ${c.today}::date
         AND ${is('OPEN', Prisma.sql`v.status`)}`,
    );
    const missed = await count(
      'beat_planning',
      Prisma.sql`exception_events e WHERE e.user_id = ${me}::uuid AND e.kind = 'MISSED' AND e.status = 'OPEN'`,
    );
    const tasks = await count(
      'tasks',
      Prisma.sql`tasks t WHERE t.assignee_user_id = ${me}::uuid AND t.deleted_at IS NULL AND t.closed_at IS NULL
         AND t.due_at < ${c.now}`,
    );
    return { visitsPending: visits, visitsMissed: missed, tasksOverdue: tasks, total: visits + missed + tasks };
  }

  private async count(c: Card, from: Prisma.Sql): Promise<number> {
    const [r] = await c.tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ${from}`;
    return r!.n;
  }

  // ───────────────────────────── exceptions, replanning, issues, tasks ─────────────────────────────

  /** Mine to decide, or of a person in scope: what the list behind the card shows (`ExceptionsService.exSql`). */
  private mineOr(c: Card, owner: Prisma.Sql, person: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`((${owner} = ${c.auth.userId}::uuid OR ${c.inScope(person)}) AND ${c.chosen(person)})`;
  }

  async missed(c: Card, q: ConfigOf<'missed_today'>, page: number): Promise<Out<typeof WidgetMissed>> {
    const from = addDays(c.today, 1 - q.windowDays);
    const where = this.missedSql(c, q.windowDays);
    const rows = await c.tx.$queryRaw<
      {
        id: string;
        date: string;
        user_id: string;
        user_name: string;
        customer_id: string | null;
        customer_name: string | null;
        reason_code: string | null;
      }[]
    >`
      SELECT e.id::text, e.date::text, e.user_id::text, u.full_name AS user_name, e.customer_id::text,
             cu.name AS customer_name, e.reason_code
        FROM exception_events e JOIN users u ON u.id = e.user_id LEFT JOIN customers cu ON cu.id = e.customer_id
       WHERE ${where}
       ORDER BY e.date DESC, u.full_name, e.id LIMIT ${q.length} OFFSET ${(page - 1) * q.length}`;
    const reasons = await masterValues(c.tx, 'missed_reason');
    return {
      from,
      to: c.today,
      items: rows.map((r) => ({
        exceptionId: r.id,
        date: r.date,
        userId: r.user_id,
        userName: r.user_name,
        customerId: r.customer_id,
        customerName: r.customer_name,
        reason: r.reason_code ? textIn(reasons.get(r.reason_code)?.labels ?? {}, c.language, r.reason_code) : null,
      })),
      page,
      pageSize: q.length,
      total: await this.count(c, Prisma.sql`exception_events e WHERE ${where}`),
    };
  }

  /** Missed visits of the last `days` days, today included. */
  private missedSql(c: Card, days: number): Prisma.Sql {
    return Prisma.sql`e.kind = 'MISSED' AND e.date BETWEEN ${addDays(c.today, 1 - days)}::date AND ${c.today}::date
      AND ${this.mineOr(c, Prisma.sql`e.owner_user_id`, Prisma.sql`e.user_id`)}
      AND ${c.customer(Prisma.sql`e.customer_id`)}`;
  }

  async exceptions(c: Card, q: ConfigOf<'exceptions_open'>): Promise<Out<typeof WidgetExceptions>> {
    const rows = await c.tx.$queryRaw<{ kind: string; n: number; esc: number }[]>`
      SELECT e.kind, count(*)::int AS n, ${n(Prisma.sql`e.escalation_level > 0`)} AS esc FROM exception_events e
       WHERE e.status = 'OPEN' AND e.kind = ANY(${q.kinds}::text[])
         AND ${this.mineOr(c, Prisma.sql`e.owner_user_id`, Prisma.sql`e.user_id`)}
         AND ${c.customer(Prisma.sql`e.customer_id`)}
       GROUP BY e.kind`;
    const by = new Map(rows.map((r) => [r.kind, r.n]));
    return {
      total: rows.reduce((a, r) => a + r.n, 0),
      escalated: rows.reduce((a, r) => a + r.esc, 0),
      byKind: q.kinds.map((code) => ({
        code,
        label: textIn(EXCEPTION_LABELS[code], c.language, code),
        count: by.get(code) ?? 0,
      })),
    };
  }

  async replanning(c: Card, q: ConfigOf<'replanning_actions'>, page: number): Promise<Out<typeof WidgetReplanning>> {
    const customer = c.filters.customerId;
    const where = Prisma.sql`r.status = 'OPEN' AND r.trigger = ANY(${q.kinds}::text[])
      AND ${this.mineOr(c, Prisma.sql`r.owner_user_id`, Prisma.sql`r.user_id`)}
      ${
        customer
          ? Prisma.sql`AND EXISTS (SELECT 1 FROM exception_events e
              WHERE e.replanning_event_id = r.id AND e.customer_id = ${customer}::uuid)`
          : Prisma.empty
      }`;
    const rows = await c.tx.$queryRaw<
      { id: string; user_id: string; name: string; from: string; to: string; trigger: string; open: number }[]
    >`
      SELECT r.id::text, r.user_id::text, u.full_name AS name, r.from_date::text AS "from", r.to_date::text AS "to",
             r.trigger, (SELECT count(*)::int FROM exception_events e
                          WHERE e.replanning_event_id = r.id AND e.status = 'OPEN') AS open
        FROM replanning_events r JOIN users u ON u.id = r.user_id WHERE ${where}
       ORDER BY r.from_date, u.full_name, r.id LIMIT ${q.length} OFFSET ${(page - 1) * q.length}`;
    return {
      items: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        userName: r.name,
        from: r.from,
        to: r.to,
        trigger: r.trigger,
        openVisits: r.open,
      })),
      page,
      pageSize: q.length,
      total: await this.count(c, Prisma.sql`replanning_events r WHERE ${where}`),
    };
  }

  /** Issues that are not finished, by state: raised or owned by me or by a person in scope, as the list of issues. */
  async issues(c: Card): Promise<Out<typeof WidgetIssues>> {
    const me = Prisma.sql`${c.auth.userId}::uuid`;
    const by = (id: Prisma.Sql) => Prisma.sql`((${id} = ${me} OR ${c.inScope(id)}) AND ${c.chosen(id)})`;
    const rows = await c.tx.$queryRaw<{ status: string; n: number; late: number }[]>`
      SELECT i.status, count(*)::int AS n, ${n(Prisma.sql`i.sla_due_at < ${c.now}`)} AS late FROM issues i
       WHERE i.resolved_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                          WHERE wd.key = 'issue' AND wd.version = i.workflow_version
                            AND s ->> 'code' = i.status AND s ->> 'category' IN ('DONE', 'CANCELLED'))
         AND (${by(Prisma.sql`i.raised_by_user_id`)} OR ${by(Prisma.sql`i.owner_user_id`)})
         AND ${c.customer(Prisma.sql`i.customer_id`)}
       GROUP BY i.status`;
    const states = (await loadPublishedWorkflow(c.tx, 'issue'))?.definition.states ?? [];
    const at = (code: string) => {
      const i = states.findIndex((s) => s.code === code);
      return i < 0 ? states.length : i;
    };
    return {
      open: rows.reduce((a, r) => a + r.n, 0),
      overdue: rows.reduce((a, r) => a + r.late, 0),
      byState: rows
        .sort((a, b) => at(a.status) - at(b.status) || a.status.localeCompare(b.status))
        .map((r) => ({
          code: r.status,
          label: textIn(states[at(r.status)]?.labels ?? {}, c.language, r.status),
          count: r.n,
        })),
    };
  }

  /** Open tasks of the people in scope; with `given` also those I gave to others, as the list of tasks. */
  async tasks(c: Card, given: boolean): Promise<Out<typeof WidgetTasks>> {
    const giver = given ? Prisma.sql`t.assigned_by_user_id` : Prisma.sql`NULL::uuid`;
    const from = startOfDayIn(c.today, c.timezone);
    const to = startOfDayIn(addDays(c.today, 1), c.timezone);
    const [r] = await c.tx.$queryRaw<{ open: number; today: number; late: number }[]>`
      SELECT count(*)::int AS open, ${n(Prisma.sql`t.due_at >= ${from} AND t.due_at < ${to}`)} AS today,
             ${n(Prisma.sql`t.due_at < ${c.now}`)} AS late
        FROM tasks t
       WHERE t.deleted_at IS NULL AND t.closed_at IS NULL AND ${this.mineOr(c, giver, Prisma.sql`t.assignee_user_id`)}
         AND ${c.customer(Prisma.sql`t.customer_id`)}`;
    return { open: r!.open, dueToday: r!.today, overdue: r!.late };
  }

  /** My inbox, as `ApprovalsService.inboxCount`, with the oldest request. */
  async approvals(c: Pick<Card, 'tx' | 'auth' | 'now'>): Promise<Out<typeof WidgetApprovals>> {
    const [r] = await c.tx.$queryRaw<{ n: number; delegated: number; late: number; oldest: Date | null }[]>`
      SELECT count(*)::int AS n, ${n(Prisma.sql`x.delegated`)} AS delegated, ${n(Prisma.sql`x.late`)} AS late,
             min(x.created_at) AS oldest
        FROM (SELECT r.created_at, bool_or(a.delegated_from_user_id IS NOT NULL) AS delegated,
                     bool_or(s.due_at IS NOT NULL AND s.due_at < ${c.now}) AS late
                FROM approval_requests r
                JOIN approval_steps s ON s.request_id = r.id AND s.step_index = r.current_step AND s.status = 'PENDING'
                JOIN approval_step_approvers a ON a.step_id = s.id AND a.request_id = r.id
               WHERE r.status = 'PENDING' AND a.user_id = ${c.auth.userId}::uuid AND a.status = 'PENDING'
               GROUP BY r.id) x`;
    return { waiting: r!.n, delegated: r!.delegated, overdue: r!.late, oldestAt: r!.oldest?.toISOString() ?? null };
  }

  // ───────────────────────────── alerts, organization, map ─────────────────────────────

  /**
   * Each alert is counted in the scope of its own key; one whose scope does not hold the filters is left out, and so is
   * my inbox when there is a filter, because it cannot follow it. Null = nothing of the card is open.
   */
  async alerts(
    list: ConfigOf<'alerts'>['alerts'],
    filtered: boolean,
    open: Open,
  ): Promise<Out<typeof WidgetAlerts> | null> {
    const items: Out<typeof WidgetAlerts>['items'] = [];
    for (const { alert, windowDays } of list) {
      if (alert === 'APPROVALS_LATE' && filtered) continue;
      const c = await open(ALERT_ACCESS[alert].requires);
      if (c)
        items.push({
          alert,
          count: await this.alert(c, alert, windowDays),
          windowDays: ALERT_ACCESS[alert].days ? windowDays : null,
        });
    }
    return items.length ? { items } : null;
  }

  private async alert(c: Card, alert: AlertKey, days: number): Promise<number> {
    const from = addDays(c.today, 1 - days);
    switch (alert) {
      case 'TASKS_OVERDUE':
        return (await this.tasks(c, true)).overdue;
      case 'APPROVALS_LATE':
        return (await this.approvals(c)).overdue;
      case 'GPS_SILENT': {
        const [r] = await c.tx.$queryRaw<{ n: number }[]>`
          SELECT count(DISTINCT a.user_id)::int AS n FROM tracking_alerts a
           WHERE a.ended_at IS NULL AND ${c.people(Prisma.sql`a.user_id`)}`;
        return r!.n;
      }
      case 'DEVICES_TO_CHECK': {
        // the phone that an active field employee used last does not let the app read its position
        const rows = await c.tx.$queryRaw<{ permission: string | null }[]>`
          SELECT DISTINCT ON (d.user_id) d.location_permission AS permission FROM devices d JOIN users u ON u.id = d.user_id
           WHERE d.revoked_at IS NULL AND u.status = 'ACTIVE' AND ${attendanceEmployeeSql(Prisma.sql`u.id`)}
             AND ${c.people(Prisma.sql`u.id`)}
           ORDER BY d.user_id, d.last_seen_at DESC NULLS LAST`;
        return rows.filter((r) => permissionOff(r.permission)).length;
      }
      case 'VISITS_MISSED':
        return this.count(c, Prisma.sql`exception_events e WHERE ${this.missedSql(c, days)}`);
      case 'VISITS_FLAGGED':
        return this.count(
          c,
          Prisma.sql`visits v WHERE v.deleted_at IS NULL AND v.planned_date BETWEEN ${from}::date AND ${c.today}::date
             AND cardinality(v.flags) > 0 AND ${c.people(Prisma.sql`v.user_id`)}`,
        );
    }
  }

  /** Numbers of the organization today, each in the scope of its own key; null = none of them holds the filters. */
  async orgCounts(counts: readonly OrgCountKey[], open: Open): Promise<Out<typeof WidgetOrgCounts> | null> {
    const items: Out<typeof WidgetOrgCounts>['items'] = [];
    for (const key of counts) {
      const c = await open(COUNT_ACCESS[key].requires);
      if (c) items.push({ key, value: await this.count(c, this.counted(c, key)) });
    }
    return items.length ? { items } : null;
  }

  private counted(c: Card, key: OrgCountKey): Prisma.Sql {
    const { nodeId, territoryNodeId } = c.filters;
    const u = Prisma.sql`u.id`;
    /** `node` lies in the chosen territory, and with a unit it is one where a person of the unit works */
    const place = (node: Prisma.Sql) => {
      const parts = [Prisma.sql`TRUE`];
      if (territoryNodeId)
        parts.push(Prisma.sql`${node} IN (SELECT h.descendant_id FROM hierarchy_closure h
          WHERE h.ancestor_id = ${territoryNodeId}::uuid)`);
      if (nodeId)
        parts.push(Prisma.sql`${node} IN (SELECT a.node_id FROM node_user_assignments a
          WHERE a.tree_key = ${TERRITORY_TREE} AND a.is_primary AND ${validOn('a', c.today)}
            AND ${c.chosen(Prisma.sql`a.user_id`)})`);
      return Prisma.join(parts, ' AND ');
    };
    switch (key) {
      case 'EMPLOYEES_ACTIVE':
        return Prisma.sql`users u WHERE u.status = 'ACTIVE' AND ${c.people(u)}`;
      case 'EMPLOYEES_INACTIVE':
        return Prisma.sql`users u WHERE u.status <> 'ACTIVE' AND ${c.people(u)}`;
      case 'TEAMS': {
        const whole = seesAll(c.visible) && !nodeId && !territoryNodeId;
        return Prisma.sql`teams t WHERE t.deleted_at IS NULL AND t.active AND ${
          whole
            ? Prisma.sql`TRUE`
            : Prisma.sql`EXISTS (SELECT 1 FROM team_memberships tm WHERE tm.team_id = t.id
                AND ${validOn('tm', c.today)} AND ${c.people(Prisma.sql`tm.user_id`)})`
        }`;
      }
      case 'TERRITORIES':
        return Prisma.sql`hierarchy_nodes n WHERE ${this.access.nodeSql(c.visible, TERRITORY_TREE, c.today)}
          AND ${place(Prisma.sql`n.id`)}`;
      case 'CUSTOMERS':
        return Prisma.sql`customers c WHERE ${this.access.customerSql(c.visible)} ${
          territoryNodeId
            ? Prisma.sql`AND c.territory_node_id IN (SELECT h.descendant_id FROM hierarchy_closure h
                WHERE h.ancestor_id = ${territoryNodeId}::uuid)`
            : Prisma.empty
        } ${
          nodeId
            ? Prisma.sql`AND c.assigned_user_id IN (SELECT a.user_id FROM node_user_assignments a
                JOIN hierarchy_closure h ON h.descendant_id = a.node_id
                WHERE h.ancestor_id = ${nodeId}::uuid AND a.is_primary AND ${validOn('a', c.today)})`
            : Prisma.empty
        }`;
      case 'BEATS':
        return Prisma.sql`beats b WHERE b.deleted_at IS NULL AND b.active
          AND ${this.beats.visibleSql(c.visible, c.today)} AND ${place(Prisma.sql`b.territory_node_id`)}`;
    }
  }

  /** People who are tracked now, with their last position. The look is written to the location audit (§2.8b). */
  async liveMap(c: Card): Promise<Out<typeof WidgetLiveMap>> {
    const customer = c.filters.customerId;
    const rows = await c.tx.$queryRaw<
      { id: string; name: string; code: string | null; lat: number; lng: number; at: Date }[]
    >`
      SELECT u.id::text, u.full_name AS name, u.employee_code AS code, l.lat, l.lng, l.recorded_at AS at
        FROM location_latest l JOIN users u ON u.id = l.user_id
       WHERE u.status = 'ACTIVE' AND ${c.people(Prisma.sql`u.id`)} ${
         customer
           ? Prisma.sql`AND EXISTS (SELECT 1 FROM visits v WHERE v.user_id = u.id AND v.deleted_at IS NULL
               AND v.planned_date = ${c.today}::date AND v.customer_id = ${customer}::uuid)`
           : Prisma.empty
       }
       ORDER BY u.full_name, u.id`;
    const { tenantId } = c.auth;
    const ids = rows.map((r) => r.id);
    const status = await this.tracking.statusOf(c.tx, tenantId, ids, c.now);
    const live = rows.filter((r) => (status.get(r.id)?.status ?? 'NOT_TRACKING') !== 'NOT_TRACKING');
    const points = live.slice(0, MAP_POINTS);
    const others = points.map((r) => r.id).filter((id) => id !== c.auth.userId);
    if (others.length) {
      const day = { from: c.today, to: c.today };
      const [one] = others;
      if (others.length === 1) await this.tracking.access(c.tx, c.auth, 'LIVE_VIEW', one!, day);
      else await this.tracking.access(c.tx, c.auth, 'LIVE_VIEW', null, day, others.length, others);
    }
    return {
      points: points.map((r) => ({
        userId: r.id,
        name: r.name,
        employeeCode: r.code,
        lat: r.lat,
        lng: r.lng,
        status: status.get(r.id)!.status,
        lastSeenAt: r.at.toISOString(),
      })),
      total: live.length,
    };
  }
}
