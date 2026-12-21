import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, daysBetween, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import type { z } from 'zod';
import {
  AttendanceExportRequest,
  AttendanceRegisterQuery,
  AttendanceTeamTodayQuery,
  TEAM_DAY_STATES,
} from '../contracts/attendance.js';
import { fileMeta, FilesService } from '../files/files.service.js';
import { Prisma, type AttendanceDay } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { AttendanceContext, type AttMasters } from './attendance-context.js';
import { AttendanceCorrectionsService } from './attendance-corrections.service.js';

type In<T extends z.ZodType> = z.output<T>;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
type TeamState = (typeof TEAM_DAY_STATES)[number];

/** Web reads of attendance (PHASE9_CONTRACT §3.5): register, team today, day detail, export. Scope = the employee. */
@Injectable()
export class AttendanceAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly ctx: AttendanceContext,
    private readonly scope: ScopeService,
    private readonly corrections: AttendanceCorrectionsService,
    @Optional() private readonly files?: FilesService,
  ) {}

  /** Visible people (scope of att.record.view) filtered by node / team / user / text, paged by name. */
  private async people(
    tx: Tx,
    v: Visible,
    q: { userId?: string; nodeId?: string; teamId?: string; q?: string },
    day: IsoDay,
    page: number,
    pageSize: number,
  ) {
    const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`u.id`)} AND u.status = 'ACTIVE'
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                   WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))
      ${q.userId ? Prisma.sql`AND u.id = ${q.userId}::uuid` : Prisma.empty}
      ${q.q ? Prisma.sql`AND (u.full_name ILIKE ${`%${q.q}%`} OR u.employee_code ILIKE ${`%${q.q}%`})` : Prisma.empty}
      ${
        q.nodeId
          ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments a JOIN hierarchy_closure c ON c.descendant_id = a.node_id
                 WHERE a.user_id = u.id AND c.ancestor_id = ${q.nodeId}::uuid
                   AND a.effective_from <= ${day}::date AND (a.effective_to IS NULL OR a.effective_to >= ${day}::date))`
          : Prisma.empty
      }
      ${
        q.teamId
          ? Prisma.sql`AND (u.id = ${q.teamId}::uuid OR u.id IN (${this.scope.subtree(q.teamId)}))`
          : Prisma.empty
      }`;
    const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM users u ${where}`) as [
      { n: bigint },
    ];
    const rows = await tx.$queryRaw<{ id: string; name: string; code: string | null; node: string | null }[]>`
      SELECT u.id::text, u.full_name AS name, u.employee_code AS code,
             (SELECT hn.name FROM node_user_assignments a JOIN hierarchy_nodes hn ON hn.id = a.node_id
               WHERE a.user_id = u.id AND a.is_primary AND a.tree_key = 'TERRITORY'
                 AND a.effective_from <= ${day}::date AND (a.effective_to IS NULL OR a.effective_to >= ${day}::date)
               LIMIT 1) AS node
        FROM users u ${where}
       ORDER BY u.full_name, u.id LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
    return { total: Number(n), rows };
  }

  async register(auth: AuthContext, q: In<typeof AttendanceRegisterQuery>) {
    if (q.to < q.from || daysBetween(q.from, q.to) > 30)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 31 } }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.attendanceView);
      const { total, rows } = await this.people(tx, v, q, q.to, q.page, q.pageSize);
      const ids = rows.map((r) => r.id);
      const days = ids.length
        ? await tx.attendanceDay.findMany({
            where: { userId: { in: ids }, deletedAt: null, date: { gte: dayToDate(q.from), lte: dayToDate(q.to) } },
          })
        : [];
      const pend = ids.length
        ? await tx.attendanceCorrection.findMany({
            where: { userId: { in: ids }, status: 'PENDING', date: { gte: dayToDate(q.from), lte: dayToDate(q.to) } },
            select: { userId: true, date: true },
          })
        : [];
      const pending = new Set(pend.map((p) => `${p.userId}|${dateToDay(p.date)}`));
      const masters = await this.ctx.masters(tx);
      const byUser = new Map<string, AttendanceDay[]>();
      for (const d of days) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);
      const out = [];
      for (const r of rows) {
        let list = (byUser.get(r.id) ?? []).sort((a, b) => a.date.getTime() - b.date.getTime());
        if (q.statusCode)
          list = list.filter((d) => d.statusCodes.includes(q.statusCode!) || d.statusCode === q.statusCode);
        if (q.flag) list = list.filter((d) => d.flags.includes(q.flag!));
        const totals = this.totals(byUser.get(r.id) ?? [], masters);
        out.push({
          userId: r.id,
          userName: r.name,
          employeeCode: r.code,
          nodeName: r.node,
          days: list.map((d) => ({
            date: dateToDay(d.date),
            dayId: d.id,
            statusCode: d.statusCode,
            statusCodes: d.statusCodes,
            checkInAt: iso(d.checkInAt),
            checkOutAt: iso(d.checkOutAt),
            workedMinutes: d.workedMinutes,
            lateMinutes: d.lateMinutes,
            flags: d.flags,
            correctionPending: pending.has(`${r.id}|${dateToDay(d.date)}`),
            leaveTypeCode: d.leaveTypeCode,
          })),
          totals,
        });
      }
      return paged(out, q.page, q.pageSize, total);
    });
  }

  private totals(days: AttendanceDay[], m: AttMasters) {
    const t = {
      present: 0,
      absent: 0,
      late: 0,
      earlyExit: 0,
      halfDay: 0,
      leave: 0,
      weeklyOff: 0,
      holiday: 0,
      onDuty: 0,
      workedMinutes: 0,
    };
    const key = {
      PRESENT: 'present',
      ABSENT: 'absent',
      LATE: 'late',
      EARLY_EXIT: 'earlyExit',
      HALF_DAY: 'halfDay',
      LEAVE: 'leave',
      WEEKLY_OFF: 'weeklyOff',
      HOLIDAY: 'holiday',
      ON_DUTY: 'onDuty',
    } as const;
    for (const d of days) {
      for (const c of new Set([...(d.statusCode ? [d.statusCode] : []), ...d.statusCodes])) {
        const k = m.kindOfCode.get(c);
        if (k) t[key[k]]++;
      }
      t.workedMinutes += d.workedMinutes ?? 0;
    }
    return t;
  }

  async teamToday(auth: AuthContext, q: In<typeof AttendanceTeamTodayQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const tz = await this.ctx.tz(tx, auth.tenantId);
      const date = todayIn(tz);
      const v = this.scope.visible(auth, PERM.attendanceView);
      const all = await this.people(tx, v, q, date, 1, 100_000);
      const ids = all.rows.map((r) => r.id);
      const rows = ids.length
        ? await tx.attendanceDay.findMany({ where: { userId: { in: ids }, date: dayToDate(date), deletedAt: null } })
        : [];
      const by = new Map(rows.map((r) => [r.userId, r]));
      const cls = await this.ctx.classify(tx, date, ids);
      const masters = await this.ctx.masters(tx);
      const state = (uid: string): TeamState => {
        const d = by.get(uid);
        if (d?.source === 'LEAVE') return 'ON_LEAVE';
        if (d?.checkInAt && !d.checkOutAt) return d.onBreakSince ? 'ON_BREAK' : 'CHECKED_IN';
        if (d?.checkOutAt) return 'CHECKED_OUT';
        if (d && d.statusCode && masters.kindOfCode.get(d.statusCode) === 'ABSENT') return 'ABSENT';
        if (cls.get(uid)?.nonWorking) return 'OFF_DAY';
        return 'NOT_STARTED';
      };
      const people = all.rows.map((r) => {
        const d = by.get(r.id);
        return {
          userId: r.id,
          userName: r.name,
          state: state(r.id),
          checkInAt: iso(d?.checkInAt),
          lateMinutes: d?.lateMinutes ?? null,
          flags: d?.flags ?? [],
          workTypeCode: d?.workTypeCode ?? null,
        };
      });
      const c = (s: TeamState) => people.filter((p) => p.state === s).length;
      const counts = {
        checkedIn: c('CHECKED_IN') + c('ON_BREAK') + c('CHECKED_OUT'),
        notCheckedIn: c('NOT_STARTED'),
        onBreak: c('ON_BREAK'),
        checkedOut: c('CHECKED_OUT'),
        onLeave: c('ON_LEAVE'),
        offDay: c('OFF_DAY'),
        late: people.filter((p) => (p.lateMinutes ?? 0) > 0).length,
        absent: c('ABSENT'),
      };
      const filtered = q.state ? people.filter((p) => p.state === q.state) : people;
      return {
        date,
        counts,
        people: filtered.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
        total: filtered.length,
        page: q.page,
        pageSize: q.pageSize,
      };
    });
  }

  async dayDetail(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.attendanceView);
      const d = await tx.attendanceDay.findUnique({ where: { id } });
      if (!d || d.deletedAt || !(await this.scope.isVisible(tx, v, d.userId)))
        throw new AppError('NOT_FOUND', 'Attendance day not found');
      const masters = await this.ctx.masters(tx);
      const day = dateToDay(d.date);
      const [events, corrections, user, visits] = await Promise.all([
        tx.attendanceEvent.findMany({
          where: { userId: d.userId, date: d.date },
          orderBy: [{ at: 'asc' }, { serverAt: 'asc' }],
        }),
        this.corrections.ofDay(tx, d.userId, day),
        tx.user.findUniqueOrThrow({ where: { id: d.userId }, select: { name: true } }),
        tx.visit.findMany({
          where: { userId: d.userId, plannedDate: d.date, deletedAt: null },
          select: { status: true },
        }),
      ]);
      const wf = await loadPublishedWorkflow(tx, 'visit');
      const done = new Set(wf?.definition.states.filter((s) => s.category === 'DONE').map((s) => s.code) ?? []);
      const selfie = d.selfieFileId && this.files ? await this.selfie(tx, d.selfieFileId) : null;
      // location of the day is personal data: every read is logged (C.2 #41)
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'attendance.day_viewed',
        entity: 'attendance',
        entityId: d.id,
        metadata: { userId: d.userId, date: day },
      });
      const { userId: _u, deletedAt: _x, ...rec } = this.ctx.view(d, masters);
      return {
        day: rec,
        userId: d.userId,
        userName: user.name,
        events: events.map((e) => ({
          id: e.id,
          kind: e.kind,
          at: e.at.toISOString(),
          serverAt: e.serverAt.toISOString(),
          clientAt: iso(e.clientAt),
          lat: e.lat,
          lng: e.lng,
          accuracyM: e.accuracyM,
          geofence: (e.geofence as Record<string, unknown> | null) ?? null,
          source: e.source,
          actorUserId: e.actorUserId,
          data: (e.data as Record<string, unknown>) ?? {},
        })),
        corrections,
        selfie,
        visits: { planned: visits.length, completed: visits.filter((x) => done.has(x.status)).length },
      };
    });
  }

  private async selfie(tx: Tx, id: string) {
    const row = await tx.fileMetadata.findUnique({ where: { id } });
    return row && !row.deletedAt ? fileMeta(row) : null;
  }

  /** Payroll / attendance export (CSV, stored as a file of purpose EXPORT; download through the files API). */
  async exportCsv(auth: AuthContext, input: In<typeof AttendanceExportRequest>) {
    if (input.to < input.from || daysBetween(input.from, input.to) > 61)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 62 } }]);
    if (!this.files) throw new AppError('INTERNAL_ERROR', 'Files are not available');
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const v = this.scope.visible(auth, PERM.attendanceView);
        const { rows } = await this.people(tx, v, { nodeId: input.nodeId }, input.to, 1, 100_000);
        const ids = rows.map((r) => r.id);
        const days = ids.length
          ? await tx.attendanceDay.findMany({
              where: {
                userId: { in: ids },
                deletedAt: null,
                date: { gte: dayToDate(input.from), lte: dayToDate(input.to) },
              },
              orderBy: [{ date: 'asc' }],
            })
          : [];
        const by = new Map<string, AttendanceDay[]>();
        for (const d of days) by.set(d.userId, [...(by.get(d.userId) ?? []), d]);
        const esc = (s: string | number | null) => {
          const t = s == null ? '' : String(s);
          return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
        };
        const lines = [
          [
            'employee_code',
            'name',
            'territory',
            'date',
            'status',
            'statuses',
            'check_in',
            'check_out',
            'worked_minutes',
            'late_minutes',
            'flags',
          ].join(','),
        ];
        for (const r of rows)
          for (const d of by.get(r.id) ?? [])
            lines.push(
              [
                r.code,
                r.name,
                r.node,
                dateToDay(d.date),
                d.statusCode,
                d.statusCodes.join('|'),
                iso(d.checkInAt),
                iso(d.checkOutAt),
                d.workedMinutes,
                d.lateMinutes,
                d.flags.join('|'),
              ]
                .map(esc)
                .join(','),
            );
        const id = randomUUID();
        const fileName = `attendance_${input.from}_${input.to}.csv`;
        const job = await tx.exportJob.create({
          data: {
            id,
            tenantId: auth.tenantId,
            kind: 'attendance',
            filters: { from: input.from, to: input.to, nodeId: input.nodeId ?? null, profile: input.profile ?? null },
            status: 'DONE',
            rowCount: lines.length - 1,
            fileName,
            createdBy: auth.userId,
            finishedAt: new Date(),
          },
        });
        const f = await this.files!.storeSystemFile(tx, auth.tenantId, auth.userId, {
          purpose: 'EXPORT',
          parent: { type: 'export_job', id },
          fileName,
          mime: 'text/csv',
          body: Buffer.from(lines.join('\n'), 'utf8'),
        });
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'attendance.exported',
          entity: 'export_job',
          entityId: id,
          after: { from: input.from, to: input.to, rows: job.rowCount, scope: v.scope },
        });
        return {
          id,
          kind: job.kind,
          status: job.status,
          rowCount: job.rowCount,
          fileId: f.id,
          fileName,
          createdAt: job.createdAt.toISOString(),
          finishedAt: iso(job.finishedAt),
        };
      },
      { timeoutMs: 120_000 },
    );
  }

  /** Days of [from, to] as a list (helper for tests / exports). */
  static range(from: IsoDay, to: IsoDay): IsoDay[] {
    const out: IsoDay[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
  }
}
