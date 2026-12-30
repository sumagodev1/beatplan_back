import { Injectable } from '@nestjs/common';
import { doneSplit, visitPlannedSql } from '../visits/visit-counts.js';
import type { z } from 'zod';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { todayIn } from '../common/dates.js';
import { attendanceEmployeeSql } from '../attendance/attendance-context.js';
import type {
  BootstrapTeam,
  TeamLiveQuery,
  TeamLiveSummary,
  TeamLiveSummaryQuery,
  TeamLiveTree,
  TeamMemberDay,
  TeamMemberDayQuery,
} from '../contracts/monitoring.js';
import { Prisma } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';

type In<T extends z.ZodType> = z.infer<T>;
type Person = z.infer<typeof TeamLiveTree>['people'][number];
type Flag = Person['flags'][number];

/** Who may open the tree at all (each block also needs its own key + module). */
export const TEAM_LIVE_KEYS = [PERM.gpsLiveView, PERM.attendanceView, PERM.visitView] as const;
/** The key of each block of the summary */
export const TEAM_LIVE_BLOCKS = [...TEAM_LIVE_KEYS, PERM.taskView, PERM.exceptionView] as const;

/**
 * PHASE9_CONTRACT §10.1: the reporting tree below a root (reports-to chain, ≤ 6 levels) with today's live blocks.
 * People outside the caller's scope (any of the three keys) are never listed; each block is shown only when the
 * caller holds its permission and the organization has its module; the tracking block is audited (LIVE_VIEW).
 */
@Injectable()
export class TeamLiveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly entitlements: EntitlementService,
    private readonly tracking: TrackingAdminService,
  ) {}

  async tree(
    auth: AuthContext,
    authz: EffectiveAuthz,
    q: In<typeof TeamLiveQuery>,
  ): Promise<z.infer<typeof TeamLiveTree>> {
    const modules = new Set(await this.entitlements.enabledModules(auth.tenantId));
    const has = (perm: string, mod: string) => authz.permissions.has(perm) && modules.has(mod);
    const show = {
      attendance: has(PERM.attendanceView, 'attendance'),
      tracking: has(PERM.gpsLiveView, 'gps_tracking'),
      visits: has(PERM.visitView, 'visits'),
      tasks: has(PERM.taskView, 'tasks'),
      exceptions: has(PERM.exceptionView, 'beat_planning'),
    };
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, TEAM_LIVE_KEYS, 'any');
      const rootId = q.rootUserId ?? auth.userId;
      const root = await tx.user.findUnique({ where: { id: rootId }, select: { id: true, name: true } });
      if (!root || (rootId !== auth.userId && !(await this.scope.isVisible(tx, v, rootId))))
        throw new AppError('NOT_FOUND', 'Employee not found');
      const now = new Date();
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const today = todayIn(t.timezone, now);
      const tree = Prisma.sql`
        WITH RECURSIVE team AS (
          SELECT u.id, u.reports_to_user_id AS manager, 1 AS depth FROM users u
           WHERE u.reports_to_user_id = ${rootId}::uuid AND u.status = 'ACTIVE' AND u.id <> ${rootId}::uuid
          UNION ALL
          SELECT u.id, u.reports_to_user_id, t.depth + 1 FROM users u JOIN team t ON u.reports_to_user_id = t.id
           WHERE u.status = 'ACTIVE' AND t.depth < ${q.depth} AND u.id <> ${rootId}::uuid
        ), people AS (
          SELECT id, min(depth) AS depth, (array_agg(manager ORDER BY depth))[1] AS manager FROM team GROUP BY id
        ), vis AS MATERIALIZED (
          -- scope applied once (hash semi-join); joining users before it made the planner nest-loop the whole
          -- subtree per person (10 000 × 10 000 in the perf run)
          SELECT p.id, p.depth, p.manager FROM people p WHERE ${this.scope.sql(v, Prisma.sql`p.id`)}
        )`;
      const [count] = await tx.$queryRaw<{ n: number }[]>`${tree} SELECT count(*)::int AS n FROM vis`;
      const rows = await tx.$queryRaw<
        {
          id: string;
          name: string;
          code: string | null;
          level: string | null;
          manager: string | null;
          depth: number;
          reports: number;
        }[]
      >`
        ${tree}
        SELECT p.id::text, u.full_name AS name, u.employee_code AS code, p.manager::text AS manager, p.depth,
               (SELECT count(*)::int FROM users r WHERE r.reports_to_user_id = p.id AND r.status = 'ACTIVE') AS reports,
               (SELECT COALESCE(hl.labels ->> 'en', hl.key) FROM node_user_assignments a
                  JOIN hierarchy_nodes hn ON hn.id = a.node_id JOIN hierarchy_levels hl ON hl.id = hn.level_id
                 WHERE a.user_id = p.id AND a.is_primary AND a.tree_key = 'ORG_REPORTING' AND a.effective_to IS NULL
                 LIMIT 1) AS level
          FROM vis p JOIN users u ON u.id = p.id
         ORDER BY p.depth, u.full_name, p.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const ids = rows.map((r) => r.id);
      // SEC9-H1: the list uses the union scope, but each block only covers the people in the scope of ITS permission
      const within = async (perm: string): Promise<string[]> => {
        if (!ids.length) return [];
        const ok = await tx.$queryRaw<{ id: string }[]>`
          SELECT x.id::text FROM unnest(${ids}::uuid[]) AS x(id)
           WHERE ${this.scope.sql(this.scope.visible(auth, perm), Prisma.sql`x.id`)}`;
        return ok.map((o) => o.id);
      };
      const [idsAtt, idsTrk, idsVis, idsTsk, idsExc] = await Promise.all([
        show.attendance ? within(PERM.attendanceView) : [],
        show.tracking ? within(PERM.gpsLiveView) : [],
        show.visits ? within(PERM.visitView) : [],
        show.tasks ? within(PERM.taskView) : [],
        show.exceptions ? within(PERM.exceptionView) : [],
      ]);
      const inBlock = {
        attendance: new Set(idsAtt),
        tracking: new Set(idsTrk),
        visits: new Set(idsVis),
        tasks: new Set(idsTsk),
        exceptions: new Set(idsExc),
      };
      const [att, trk, vis, tsk, exc] = await Promise.all([
        show.attendance ? this.attendance(tx, idsAtt, today) : null,
        show.tracking ? this.tracking.statusOf(tx, auth.tenantId, idsTrk, now) : null,
        show.visits ? this.visits(tx, idsVis, today) : null,
        show.tasks
          ? this.counts(
              tx,
              Prisma.sql`SELECT assignee_user_id AS uid, count(*)::int AS n FROM tasks
              WHERE assignee_user_id = ANY(${idsTsk}::uuid[]) AND deleted_at IS NULL AND closed_at IS NULL AND due_at < ${now}
              GROUP BY assignee_user_id`,
            )
          : null,
        show.exceptions
          ? this.counts(
              tx,
              Prisma.sql`SELECT user_id AS uid, count(*)::int AS n FROM exception_events
              WHERE user_id = ANY(${idsExc}::uuid[]) AND status = 'OPEN' GROUP BY user_id`,
            )
          : null,
      ]);
      // LIVE_VIEW only for the people whose tracking block was actually returned
      if (trk && idsTrk.length)
        await this.tracking.access(
          tx,
          auth,
          'LIVE_VIEW',
          idsTrk.length === 1 ? idsTrk[0]! : null,
          { from: today, to: today },
          idsTrk.length,
        );
      const people = rows.map((r): Person => {
        const a =
          att && inBlock.attendance.has(r.id)
            ? (att.get(r.id) ?? { state: 'NOT_CHECKED_IN' as const, checkInAt: null, lateMinutes: null })
            : null;
        const g = inBlock.tracking.has(r.id) ? (trk?.get(r.id) ?? null) : null;
        const flags: Flag[] = [];
        if (a?.state === 'NOT_CHECKED_IN') flags.push('NOT_CHECKED_IN');
        if (a?.lateMinutes) flags.push('LATE');
        if (g?.status === 'OFFLINE') flags.push('OFFLINE');
        if (g?.status === 'GPS_OFF') flags.push('GPS_OFF');
        if (g?.isMock) flags.push('MOCK_LOCATION');
        const overdue = tsk && inBlock.tasks.has(r.id) ? (tsk.get(r.id) ?? 0) : null;
        const open = exc && inBlock.exceptions.has(r.id) ? (exc.get(r.id) ?? 0) : null;
        if (overdue) flags.push('TASKS_OVERDUE');
        if (open) flags.push('EXCEPTIONS_OPEN');
        return {
          userId: r.id,
          name: r.name,
          employeeCode: r.code,
          levelName: r.level,
          managerUserId: r.manager,
          depth: r.depth,
          directReports: r.reports,
          attendance: a,
          tracking: g ? { status: g.status, lastSeenAt: g.lastSeenAt, batteryPct: g.batteryPct } : null,
          visits:
            vis && inBlock.visits.has(r.id)
              ? (vis.get(r.id) ?? { planned: 0, done: 0, plannedDone: 0, unplannedDone: 0, missed: 0, inProgress: 0 })
              : null,
          tasks: overdue === null ? null : { overdue },
          exceptions: open === null ? null : { open },
          flags,
        };
      });
      return {
        generatedAt: now.toISOString(),
        root: { id: root.id, name: root.name },
        people,
        total: count?.n ?? 0,
        page: q.page,
        pageSize: q.pageSize,
      };
    });
  }

  /**
   * Phase 10 (PHASE10_CONTRACT §11.9.2): Home card counts over the whole team below me (live-tree people, no paging).
   * Each block follows the live tree's rules (permission + module + that permission's scope). Counts only — no person,
   * no position — so no LIVE_VIEW access row.
   */
  async summary(
    auth: AuthContext,
    authz: EffectiveAuthz,
    q: In<typeof TeamLiveSummaryQuery>,
    /**
     * A card of a dashboard: only people `id` in here, only the blocks of `keys`, and `everybody` in the field instead
     * of the people below me
     */
    card?: { only: (id: Prisma.Sql) => Prisma.Sql; keys: ReadonlySet<string>; everybody: boolean },
  ): Promise<z.infer<typeof TeamLiveSummary>> {
    const modules = new Set(await this.entitlements.enabledModules(auth.tenantId));
    const open = (perm: string) => !card || card.keys.has(perm);
    const has = (perm: string, mod: string) => authz.permissions.has(perm) && modules.has(mod) && open(perm);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, TEAM_LIVE_KEYS.filter(open), 'any');
      const now = new Date();
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const today = todayIn(t.timezone, now);
      const rows = await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE team AS (
          SELECT u.id, 1 AS depth FROM users u
           WHERE u.reports_to_user_id = ${auth.userId}::uuid AND u.status = 'ACTIVE' AND u.id <> ${auth.userId}::uuid
          UNION
          SELECT u.id, t.depth + 1 FROM users u JOIN team t ON u.reports_to_user_id = t.id
           WHERE u.status = 'ACTIVE' AND t.depth < ${q.depth} AND u.id <> ${auth.userId}::uuid
        ), people AS MATERIALIZED (${
          card?.everybody
            ? Prisma.sql`SELECT u.id FROM users u WHERE u.status = 'ACTIVE' AND ${attendanceEmployeeSql(Prisma.sql`u.id`)}`
            : Prisma.sql`SELECT DISTINCT id FROM team`
        })
        SELECT p.id::text FROM people p WHERE ${this.scope.sql(v, Prisma.sql`p.id`)}
           ${card ? Prisma.sql`AND ${card.only(Prisma.sql`p.id`)}` : Prisma.empty}`;
      const ids = rows.map((r) => r.id);
      const within = async (perm: string): Promise<string[]> => {
        if (!ids.length) return [];
        const ok = await tx.$queryRaw<{ id: string }[]>`
          SELECT x.id::text FROM unnest(${ids}::uuid[]) AS x(id)
           WHERE ${this.scope.sql(this.scope.visible(auth, perm), Prisma.sql`x.id`)}`;
        return ok.map((o) => o.id);
      };
      const sum = (m: Map<string, number> | null) => [...(m?.values() ?? [])].reduce((a, n) => a + n, 0);
      let attendance: z.infer<typeof TeamLiveSummary>['attendance'] = null;
      if (has(PERM.attendanceView, 'attendance')) {
        const who = await within(PERM.attendanceView);
        const att = await this.attendance(tx, who, today);
        const st = who.map((id) => att.get(id) ?? { state: 'NOT_CHECKED_IN' as const, lateMinutes: null });
        attendance = {
          checkedIn: st.filter((a) => a.state === 'CHECKED_IN').length,
          onBreak: st.filter((a) => a.state === 'ON_BREAK').length,
          checkedOut: st.filter((a) => a.state === 'CHECKED_OUT').length,
          notCheckedIn: st.filter((a) => a.state === 'NOT_CHECKED_IN').length,
          late: st.filter((a) => !!a.lateMinutes).length,
        };
      }
      let tracking: z.infer<typeof TeamLiveSummary>['tracking'] = null;
      if (has(PERM.gpsLiveView, 'gps_tracking')) {
        const who = await within(PERM.gpsLiveView);
        const trk = await this.tracking.statusOf(tx, auth.tenantId, who, now);
        const of = (s: string) => who.filter((id) => (trk.get(id)?.status ?? 'NOT_TRACKING') === s).length;
        tracking = {
          live: of('LIVE'),
          stale: of('STALE'),
          offline: of('OFFLINE'),
          gpsOff: of('GPS_OFF'),
          notTracking: of('NOT_TRACKING'),
        };
      }
      let visits: z.infer<typeof TeamLiveSummary>['visits'] = null;
      if (has(PERM.visitView, 'visits')) {
        const vis = await this.visits(tx, await within(PERM.visitView), today);
        visits = { planned: 0, done: 0, plannedDone: 0, unplannedDone: 0, missed: 0, inProgress: 0 };
        for (const x of vis.values()) {
          visits.planned += x.planned;
          visits.done += x.done;
          visits.plannedDone += x.plannedDone;
          visits.unplannedDone += x.unplannedDone;
          visits.missed += x.missed;
          visits.inProgress += x.inProgress;
        }
      }
      let tasks: z.infer<typeof TeamLiveSummary>['tasks'] = null;
      if (has(PERM.taskView, 'tasks')) {
        const who = await within(PERM.taskView);
        tasks = {
          overdue: who.length
            ? sum(
                await this.counts(
                  tx,
                  Prisma.sql`SELECT assignee_user_id AS uid, count(*)::int AS n FROM tasks
                    WHERE assignee_user_id = ANY(${who}::uuid[]) AND deleted_at IS NULL AND closed_at IS NULL
                      AND due_at < ${now} GROUP BY assignee_user_id`,
                ),
              )
            : 0,
        };
      }
      let exceptions: z.infer<typeof TeamLiveSummary>['exceptions'] = null;
      if (has(PERM.exceptionView, 'beat_planning')) {
        const who = await within(PERM.exceptionView);
        exceptions = {
          open: who.length
            ? sum(
                await this.counts(
                  tx,
                  Prisma.sql`SELECT user_id AS uid, count(*)::int AS n FROM exception_events
                    WHERE user_id = ANY(${who}::uuid[]) AND status = 'OPEN' GROUP BY user_id`,
                ),
              )
            : 0,
        };
      }
      return { generatedAt: now.toISOString(), total: ids.length, attendance, tracking, visits, tasks, exceptions };
    });
  }

  /** Bootstrap `team` (§10.1): direct reports + everyone below (reports-to chain, active people). */
  async teamOf(tx: Tx, userId: string): Promise<z.infer<typeof BootstrapTeam>> {
    const [r] = await tx.$queryRaw<{ direct: number; subtree: number }[]>`
      WITH RECURSIVE team AS (
        SELECT u.id, 1 AS depth FROM users u WHERE u.reports_to_user_id = ${userId}::uuid AND u.status = 'ACTIVE'
           AND u.id <> ${userId}::uuid
        UNION
        SELECT u.id, t.depth + 1 FROM users u JOIN team t ON u.reports_to_user_id = t.id
         WHERE u.status = 'ACTIVE' AND u.id <> ${userId}::uuid AND t.depth < 15
      )
      SELECT count(DISTINCT id) FILTER (WHERE depth = 1)::int AS direct, count(DISTINCT id)::int AS subtree FROM team`;
    const direct = r?.direct ?? 0;
    const subtree = r?.subtree ?? 0;
    return { hasTeam: subtree > 0, directCount: direct, subtreeCount: subtree };
  }

  /**
   * Phase 10 (PHASE10_CONTRACT §7.2): one member's day for the manager's phone. Every block needs its permission, its
   * module and the member inside THAT permission's scope (the web rules); a member outside all of them → 404.
   */
  async memberDay(
    auth: AuthContext,
    authz: EffectiveAuthz,
    userId: string,
    q: In<typeof TeamMemberDayQuery>,
  ): Promise<z.infer<typeof TeamMemberDay>> {
    const modules = new Set(await this.entitlements.enabledModules(auth.tenantId));
    const has = (perm: string, mod: string) => authz.permissions.has(perm) && modules.has(mod);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const notFound = () => new AppError('NOT_FOUND', 'Employee not found');
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, employeeCode: true },
      });
      if (!user) throw notFound();
      const inScope = async (perm: string) =>
        userId === auth.userId || (await this.scope.isVisible(tx, this.scope.visible(auth, perm), userId));
      const block = async (perm: string, mod: string) => has(perm, mod) && (await inScope(perm));
      const [att, vis, tsk, exc] = [
        await block(PERM.attendanceView, 'attendance'),
        await block(PERM.visitView, 'visits'),
        await block(PERM.taskView, 'tasks'),
        await block(PERM.exceptionView, 'beat_planning'),
      ];
      if (!att && !vis && !tsk && !exc) throw notFound();
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const now = new Date();
      const today = todayIn(t.timezone, now);
      const date = q.date ?? today;
      const day = new Date(`${date}T00:00:00Z`);
      return {
        user: { id: user.id, name: user.name, employeeCode: user.employeeCode },
        date,
        attendance: att ? await this.dayAttendance(tx, userId, day) : null,
        visits: vis ? await this.dayVisits(tx, auth, authz, userId, day, date === today) : null,
        tasks: tsk ? await this.dayTasks(tx, userId, date, t.timezone) : null,
        exceptions: exc ? await this.openExceptions(tx, userId) : null,
      };
    });
  }

  private async dayAttendance(tx: Tx, userId: string, day: Date) {
    const d = await tx.attendanceDay.findFirst({ where: { userId, date: day, deletedAt: null } });
    if (!d)
      return {
        state: 'NOT_CHECKED_IN' as const,
        statusCode: null,
        checkInAt: null,
        checkOutAt: null,
        flags: [],
        selfieFileId: null,
      };
    return {
      state: !d.checkInAt
        ? ('NOT_CHECKED_IN' as const)
        : d.checkOutAt
          ? ('CHECKED_OUT' as const)
          : d.onBreakSince
            ? ('ON_BREAK' as const)
            : ('CHECKED_IN' as const),
      statusCode: d.statusCode,
      checkInAt: d.checkInAt?.toISOString() ?? null,
      checkOutAt: d.checkOutAt?.toISOString() ?? null,
      flags: d.flags,
      selfieFileId: d.selfieFileId,
    };
  }

  private async dayVisits(
    tx: Tx,
    auth: AuthContext,
    authz: EffectiveAuthz,
    userId: string,
    day: Date,
    isToday: boolean,
  ) {
    const rows = await tx.visit.findMany({
      where: { userId, plannedDate: day, deletedAt: null },
      orderBy: [{ sequence: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: 500,
    });
    const [customers, wf, joined] = await Promise.all([
      tx.customer.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.customerId))] } },
        select: { id: true, name: true },
      }),
      loadPublishedWorkflow(tx, 'visit'),
      tx.visitParticipant.findMany({
        where: { visitId: { in: rows.map((r) => r.id) }, userId: auth.userId, leftAt: null },
        select: { visitId: true },
      }),
    ]);
    const name = new Map(customers.map((c) => [c.id, c.name]));
    const cat = new Map((wf?.definition.states ?? []).map((s) => [s.code, s.category]));
    const mine = new Set(joined.map((j) => j.visitId));
    // the join rule of sync visit ACTION join (visit-execution.service): in progress, or open on today's date
    const canJoin = authz.permissions.has(PERM.visitJoint) && userId !== auth.userId;
    return rows.map((v) => {
      const c = cat.get(v.status);
      return {
        visitId: v.id,
        customerId: v.customerId,
        customerName: name.get(v.customerId) ?? null,
        statusCode: v.status,
        plannedSequence: v.sequence,
        checkInAt: v.checkInAt?.toISOString() ?? null,
        checkOutAt: v.checkOutAt?.toISOString() ?? null,
        flags: v.flags,
        joinable: canJoin && !mine.has(v.id) && (c === 'IN_PROGRESS' || (c === 'OPEN' && isToday)),
      };
    });
  }

  private async dayTasks(tx: Tx, userId: string, date: string, tz: string) {
    const rows = await tx.$queryRaw<{ id: string; title: string; status: string; due_at: Date; overdue: boolean }[]>`
      SELECT t.id::text, t.title, t.status, t.due_at, (t.overdue_at IS NOT NULL) AS overdue
        FROM tasks t
       WHERE t.assignee_user_id = ${userId}::uuid AND t.deleted_at IS NULL
         AND ((t.due_at AT TIME ZONE ${tz})::date = ${date}::date
              OR (t.closed_at IS NULL AND (t.due_at AT TIME ZONE ${tz})::date < ${date}::date))
       ORDER BY t.due_at, t.id LIMIT 200`;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      statusCode: r.status,
      dueAt: r.due_at.toISOString(),
      overdue: r.overdue,
    }));
  }

  private async openExceptions(tx: Tx, userId: string) {
    const rows = await tx.$queryRaw<
      { id: string; kind: string; status: string; date: Date; customer_name: string | null }[]
    >`SELECT e.id::text, e.kind, e.status, e.date, c.name AS customer_name
        FROM exception_events e LEFT JOIN customers c ON c.id = e.customer_id
       WHERE e.user_id = ${userId}::uuid AND e.status = 'OPEN'
       ORDER BY e.date DESC, e.id LIMIT 200`;
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      statusCode: r.status,
      date: r.date.toISOString().slice(0, 10),
      customerName: r.customer_name,
    }));
  }

  private async counts(tx: Tx, sql: Prisma.Sql) {
    const rows = await tx.$queryRaw<{ uid: string; n: number }[]>(sql);
    return new Map(rows.map((r) => [String(r.uid), r.n]));
  }

  private async attendance(tx: Tx, ids: string[], today: string) {
    const rows = await tx.attendanceDay.findMany({
      where: { userId: { in: ids }, date: new Date(`${today}T00:00:00Z`), deletedAt: null },
      select: { userId: true, checkInAt: true, checkOutAt: true, onBreakSince: true, lateMinutes: true },
    });
    return new Map(
      rows.map((d) => [
        d.userId,
        {
          state: !d.checkInAt
            ? ('NOT_CHECKED_IN' as const)
            : d.checkOutAt
              ? ('CHECKED_OUT' as const)
              : d.onBreakSince
                ? ('ON_BREAK' as const)
                : ('CHECKED_IN' as const),
          checkInAt: d.checkInAt?.toISOString() ?? null,
          lateMinutes: d.lateMinutes,
        },
      ]),
    );
  }

  private async visits(tx: Tx, ids: string[], today: string) {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    const by = (cat: string) => (wf?.definition.states ?? []).filter((s) => s.category === cat).map((s) => s.code);
    const arr = (a: string[]) => (a.length ? a : ['']);
    // review UI M16: the same definitions as visit monitoring (GET /admin/visits/summary) — counted on the day's VISITS
    // (published plans become visits); plan items were counted twice (week + day plan items of the same visit)
    const rows = await tx.$queryRaw<
      { uid: string; planned: number; done: number; planned_done: number; missed: number; active: number }[]
    >`
      SELECT u.id::text AS uid,
             (SELECT count(*)::int FROM visits vv WHERE vv.user_id = u.id AND vv.deleted_at IS NULL
                AND vv.planned_date = ${today}::date AND vv.source = 'PLANNED') AS planned,
             (SELECT count(*)::int FROM visits vv WHERE vv.user_id = u.id AND vv.deleted_at IS NULL
                AND vv.planned_date = ${today}::date AND vv.status = ANY(${arr(by('CANCELLED'))}::text[])
                AND (vv.missed_reason IS NOT NULL
                     OR EXISTS (SELECT 1 FROM plan_items pi WHERE pi.id = vv.plan_item_id AND pi.state = 'MISSED'))) AS missed,
             (SELECT count(*)::int FROM visits vv WHERE vv.user_id = u.id AND vv.deleted_at IS NULL
                AND vv.planned_date = ${today}::date AND vv.status = ANY(${arr(by('DONE'))}::text[])) AS done,
             (SELECT count(*)::int FROM visits vv WHERE vv.user_id = u.id AND vv.deleted_at IS NULL
                AND vv.planned_date = ${today}::date AND vv.status = ANY(${arr(by('DONE'))}::text[])
                AND ${visitPlannedSql(Prisma.sql`vv`)}) AS planned_done,
             (SELECT count(*)::int FROM visits vv WHERE vv.user_id = u.id AND vv.deleted_at IS NULL
                AND vv.planned_date = ${today}::date AND vv.status = ANY(${arr(by('IN_PROGRESS'))}::text[])) AS active
        FROM users u WHERE u.id = ANY(${ids}::uuid[])`;
    return new Map(
      rows.map((r) => [
        r.uid,
        {
          planned: r.planned,
          done: r.done,
          ...doneSplit(r.done, r.planned_done),
          missed: r.missed,
          inProgress: r.active,
        },
      ]),
    );
  }
}
