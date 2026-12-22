import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AttendanceContext } from '../attendance/attendance-context.js';
import { AttendanceService } from '../attendance/attendance.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import {
  LeaveBalanceAdjustRequest,
  type LeaveBalanceRow,
  LeaveBalancesQuery,
  LeaveCalendarQuery,
  LeaveLedgerQuery,
  LeavePreviewQuery,
  LeaveRequestsQuery,
} from '../contracts/leave.js';
import type { LeaveBalance } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { FieldMaintenanceJob, LeaveAccrualJob } from '../jobs/field-jobs.js';
import { ReplanningService } from '../planning/replanning.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { PullProviders } from '../sync/visit-events.js';
import { availableOfRow, figures, LeaveLedger } from './leave-ledger.js';
import { accrualFor, leaveYearOf, r2, yearEnd } from './leave-rules.js';
import { LEAVE_MODULE, LeaveService } from './leave.service.js';

type In<T extends z.ZodType> = z.output<T>;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Leave reads and balances (PHASE9_CONTRACT §4): request lists, leave calendar, phone summary, preview, balances +
 * manual adjustments + ledger; jobs: monthly accrual / year-end carry-forward and lapse (`leave.accrual`) and the
 * no-check-in-by-cut-off absence trigger (`field.maintenance` step `noCheckIn`); the `leave` pull dataset.
 */
@Injectable()
export class LeaveAdminService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly leave: LeaveService,
    private readonly ledger: LeaveLedger,
    private readonly att: AttendanceContext,
    private readonly attendance: AttendanceService,
    private readonly scope: ScopeService,
    private readonly replanning: ReplanningService,
    private readonly accrualJob: LeaveAccrualJob,
    private readonly field: FieldMaintenanceJob,
    private readonly pull: PullProviders,
  ) {}

  onModuleInit(): void {
    this.accrualJob.addStep({
      key: 'accrual',
      order: 10,
      modules: [LEAVE_MODULE],
      run: async (tx, tenantId, day) => this.accrue(tx, tenantId, day),
    });
    this.field.addStep({
      key: 'noCheckIn',
      order: 30,
      modules: [LEAVE_MODULE, 'beat_planning'],
      everyMinutes: 15,
      run: async (tx, tenantId, day, hhmm) => ({ noCheckIn: await this.noCheckIn(tx, tenantId, day, hhmm) }),
    });
    // a late check-in cancels today's NO_CHECK_IN replanning (its open exceptions close CHECKED_IN_LATE)
    this.attendance.onCheckIn(async (tx, e) => {
      await this.replanning.systemCancel(
        tx,
        e.tenantId,
        { userId: e.userId, date: e.date, trigger: 'NO_CHECK_IN' },
        'CHECKED_IN_LATE',
        e.actorId,
      );
    });
    // pull dataset `leave`: my requests of the last 12 months + every pending one (commit-ordered by sync_xid)
    this.pull.provide('leave', async (tx, auth, pos, take) => {
      const tz = await this.att.tz(tx, auth.tenantId);
      const since = addDays(todayIn(tz), -366);
      const after = pos
        ? Prisma.sql`AND (r.sync_xid > ${pos.x}::bigint OR (r.sync_xid = ${pos.x}::bigint AND r.id > ${pos.id}::uuid))`
        : Prisma.empty;
      const rows = await tx.$queryRaw<{ id: string; x: string }[]>`
        SELECT r.id::text, r.sync_xid::text AS x FROM leave_requests r
         WHERE r.user_id = ${auth.userId}::uuid AND (r.to_date >= ${since}::date OR r.status = 'PENDING')
           AND r.sync_xid < pg_snapshot_xmin(pg_current_snapshot())::text::bigint ${after}
         ORDER BY r.sync_xid, r.id LIMIT ${take}`;
      const list = rows.length ? await tx.leaveRequest.findMany({ where: { id: { in: rows.map((r) => r.id) } } }) : [];
      const views = new Map((await this.leave.views(tx, list)).map((v) => [v.id, v]));
      const ver = new Map(list.map((l) => [l.id, l.version]));
      return rows.map((r) => ({
        entity: 'leave_request',
        id: r.id,
        version: ver.get(r.id) ?? 1,
        deleted: false,
        x: r.x,
        record: views.get(r.id) as unknown as Record<string, unknown>,
      }));
    });
  }

  // ───────────────────────────── requests ─────────────────────────────

  async list(auth: AuthContext, q: In<typeof LeaveRequestsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(
        auth,
        [PERM.leaveRequestApprove, PERM.attendanceView, PERM.leaveBalanceManage],
        'any',
      );
      const where = Prisma.sql`WHERE ${q.mine ? Prisma.sql`r.user_id = ${auth.userId}::uuid` : Prisma.sql`(r.user_id = ${auth.userId}::uuid OR ${this.scope.sql(v, Prisma.sql`r.user_id`)})`}
        ${q.status ? Prisma.sql`AND r.status = ${q.status}` : Prisma.empty}
        ${q.userId ? Prisma.sql`AND r.user_id = ${q.userId}::uuid` : Prisma.empty}
        ${q.typeCode ? Prisma.sql`AND r.type_code = ${q.typeCode}` : Prisma.empty}
        ${q.from ? Prisma.sql`AND r.to_date >= ${q.from}::date` : Prisma.empty}
        ${q.to ? Prisma.sql`AND r.from_date <= ${q.to}::date` : Prisma.empty}`;
      const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM leave_requests r ${where}`) as [
        { n: bigint },
      ];
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id::text FROM leave_requests r ${where}
         ORDER BY r.created_at DESC, r.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const rows = await tx.leaveRequest.findMany({
        where: { id: { in: ids.map((i) => i.id) } },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
      return paged(await this.leave.views(tx, rows, auth), q.page, q.pageSize, Number(n));
    });
  }

  async calendar(auth: AuthContext, q: In<typeof LeaveCalendarQuery>) {
    if (q.to < q.from || addDays(q.from, 61) < q.to)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: 62 } }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(
        auth,
        [PERM.leaveRequestApprove, PERM.attendanceView, PERM.leaveBalanceManage],
        'any',
      );
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id::text FROM leave_requests r JOIN users u ON u.id = r.user_id
         WHERE ${this.scope.sql(v, Prisma.sql`r.user_id`)}
           AND r.status IN ('APPROVED' ${q.includePending ? Prisma.sql`, 'PENDING'` : Prisma.empty})
           AND r.from_date <= ${q.to}::date AND r.to_date >= ${q.from}::date
           ${q.teamId ? Prisma.sql`AND (r.user_id = ${q.teamId}::uuid OR r.user_id IN (${this.scope.subtree(q.teamId)}))` : Prisma.empty}
           ${
             q.nodeId
               ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments a JOIN hierarchy_closure c ON c.descendant_id = a.node_id
                    WHERE a.user_id = r.user_id AND c.ancestor_id = ${q.nodeId}::uuid
                      AND a.effective_from <= ${q.to}::date AND (a.effective_to IS NULL OR a.effective_to >= ${q.from}::date))`
               : Prisma.empty
           }
         ORDER BY u.full_name, r.from_date`;
      const list = rows.length ? await tx.leaveRequest.findMany({ where: { id: { in: rows.map((r) => r.id) } } }) : [];
      const users = await tx.user.findMany({
        where: { id: { in: [...new Set(list.map((l) => l.userId))] } },
        select: { id: true, name: true },
      });
      const by = new Map<string, { userId: string; userName: string; days: unknown[] }>();
      for (const u of users.sort((a, b) => a.name.localeCompare(b.name)))
        by.set(u.id, { userId: u.id, userName: u.name, days: [] });
      for (const r of list)
        for (const d of this.leave.dayList(r.dayList))
          if (d.date >= q.from && d.date <= q.to)
            by.get(r.userId)!.days.push({
              date: d.date,
              typeCode: r.typeCode,
              half:
                d.amount < 1
                  ? d.date === dateToDay(r.fromDate) && r.fromHalf === 'SECOND'
                    ? 'SECOND'
                    : 'FIRST'
                  : null,
              amount: d.amount,
              status: r.status,
              requestId: r.id,
            });
      for (const x of by.values()) (x.days as { date: string }[]).sort((a, b) => a.date.localeCompare(b.date));
      return [...by.values()];
    });
  }

  async mobile(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const pol = await this.leave.policyOf(tx, auth.tenantId, auth.userId);
      const tz = await this.att.tz(tx, auth.tenantId);
      const year = leaveYearOf(todayIn(tz), pol.yearStartMonth);
      const types = await this.leave.types(tx);
      const balances = await tx.leaveBalance.findMany({ where: { userId: auth.userId, year } });
      const since = dayToDate(addDays(todayIn(tz), -366));
      const requests = await tx.leaveRequest.findMany({
        where: { userId: auth.userId, OR: [{ toDate: { gte: since } }, { status: 'PENDING' }] },
        orderBy: { fromDate: 'desc' },
        take: 200,
      });
      const me = await tx.user.findUnique({ where: { id: auth.userId }, select: { name: true } });
      const active = [...types.values()].filter((t) => t.active);
      const rows = active.map((t) =>
        this.balanceRow(
          balances.find((b) => b.typeCode === t.code) ?? null,
          auth.userId,
          me?.name ?? null,
          t.code,
          year,
          t.labels,
        ),
      );
      return {
        year,
        balances: rows,
        requests: await this.leave.views(tx, requests),
        types: active.map((t) => ({
          code: t.code,
          labels: t.labels,
          halfDayAllowed: t.halfDayAllowed,
          documentAfterDays: t.documentAfterDays,
          allowNegative: t.allowNegative ?? pol.allowNegative,
          paid: t.paid,
        })),
        policy: pol,
      };
    });
  }

  async preview(auth: AuthContext, q: In<typeof LeavePreviewQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const ev = await this.leave.evaluate(tx, auth, q, new Date(), false);
      return {
        days: ev.days,
        dayList: ev.dayList,
        available: ev.available,
        afterApproval: ev.afterApproval,
        plannedVisits: ev.plannedVisits,
        documentRequired: ev.documentRequired,
        overlapping: ev.overlapping,
      };
    });
  }

  // ───────────────────────────── balances ─────────────────────────────

  private balanceRow(
    b: LeaveBalance | null,
    userId: string,
    userName: string | null,
    typeCode: string,
    year: number,
    labels: Record<string, string>,
  ): LeaveBalanceRow {
    const f = b ? figures(b) : { opening: 0, accrued: 0, used: 0, pending: 0, adjusted: 0 };
    return {
      userId,
      userName,
      typeCode,
      typeLabels: labels,
      year,
      ...f,
      available: availableOfRow(b),
      version: b?.version ?? 0,
    };
  }

  async balances(auth: AuthContext, q: In<typeof LeaveBalancesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(
        auth,
        [PERM.leaveRequestApprove, PERM.leaveBalanceManage, PERM.attendanceView],
        'any',
      );
      const pol = await this.leave.policyOf(tx, auth.tenantId, null);
      const tz = await this.att.tz(tx, auth.tenantId);
      const year = q.year ?? leaveYearOf(todayIn(tz), pol.yearStartMonth);
      const types = [...(await this.leave.types(tx)).values()].filter(
        (t) => t.active && (!q.typeCode || t.code === q.typeCode),
      );
      const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`u.id`)} AND u.status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                     WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))
        ${q.userId ? Prisma.sql`AND u.id = ${q.userId}::uuid` : Prisma.empty}
        ${
          q.nodeId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments a JOIN hierarchy_closure c ON c.descendant_id = a.node_id
                 WHERE a.user_id = u.id AND c.ancestor_id = ${q.nodeId}::uuid AND a.effective_to IS NULL)`
            : Prisma.empty
        }`;
      const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM users u ${where}`) as [
        { n: bigint },
      ];
      const users = await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT u.id::text, u.full_name AS name FROM users u ${where}
         ORDER BY u.full_name, u.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const bs = users.length
        ? await tx.leaveBalance.findMany({ where: { userId: { in: users.map((u) => u.id) }, year } })
        : [];
      const items: LeaveBalanceRow[] = [];
      for (const u of users)
        for (const t of types)
          items.push(
            this.balanceRow(
              bs.find((b) => b.userId === u.id && b.typeCode === t.code) ?? null,
              u.id,
              u.name,
              t.code,
              year,
              t.labels,
            ),
          );
      // paged by employee (each employee = one row per active leave type)
      return paged(items, q.page, q.pageSize, Number(n));
    });
  }

  async adjust(auth: AuthContext, input: In<typeof LeaveBalanceAdjustRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.leaveBalanceManage);
      if (!(await this.scope.isVisible(tx, v, input.userId))) throw new AppError('NOT_FOUND', 'Employee not found');
      if (input.userId === auth.userId)
        throw new AppError('FORBIDDEN', 'You cannot adjust your own leave balance', {
          reason: 'SELF_APPROVAL_FORBIDDEN',
        });
      const types = await this.leave.types(tx);
      const t = types.get(input.typeCode);
      if (!t) throw invalid('Unknown leave type', [{ path: 'typeCode', code: 'UNKNOWN_VALUE' }]);
      const before = await this.ledger.row(tx, auth.tenantId, input.userId, input.typeCode, input.year);
      if (input.version !== undefined && before.version !== input.version)
        throw new AppError('CONFLICT', 'The balance was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: before.version,
        });
      // review UI M3: an adjustment never leaves a negative balance unless the type / policy allows negative leave
      const result = r2(availableOfRow(before) + input.delta);
      if (input.delta < 0 && result < 0) {
        const pol = await this.leave.policyOf(tx, auth.tenantId, input.userId);
        if (!(t.allowNegative ?? pol.allowNegative))
          throw new AppError('INSUFFICIENT_BALANCE', 'The adjustment would make the balance negative', {
            available: availableOfRow(before),
            delta: input.delta,
            result,
            year: input.year,
            typeCode: input.typeCode,
          });
      }
      const after = await this.ledger.post(tx, {
        tenantId: auth.tenantId,
        userId: input.userId,
        typeCode: input.typeCode,
        year: input.year,
        kind: 'ADJUST',
        amount: input.delta,
        reason: input.reason,
        actorUserId: auth.userId,
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'leave.balance_adjusted',
        entity: 'leave_balance',
        entityId: after.id,
        before: { available: availableOfRow(before) },
        after: { available: availableOfRow(after), delta: input.delta, reason: input.reason },
        metadata: { userId: input.userId, typeCode: input.typeCode, year: input.year },
      });
      const u = await tx.user.findUnique({ where: { id: input.userId }, select: { name: true } });
      return this.balanceRow(after, input.userId, u?.name ?? null, input.typeCode, input.year, t.labels);
    });
  }

  async ledgerOf(auth: AuthContext, q: In<typeof LeaveLedgerQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(
        auth,
        [PERM.leaveRequestApprove, PERM.leaveBalanceManage, PERM.attendanceView],
        'any',
      );
      if (q.userId !== auth.userId && !(await this.scope.isVisible(tx, v, q.userId)))
        throw new AppError('NOT_FOUND', 'Employee not found');
      const rows = await tx.leaveAccrual.findMany({
        where: {
          userId: q.userId,
          ...(q.typeCode ? { typeCode: q.typeCode } : {}),
          ...(q.year ? { year: q.year } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: 1000,
      });
      const actors = await tx.user.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))] } },
        select: { id: true, name: true },
      });
      const an = new Map(actors.map((a) => [a.id, a.name]));
      return rows.map((r) => ({
        id: r.id,
        userId: r.userId,
        typeCode: r.typeCode,
        year: r.year,
        kind: r.kind as 'ACCRUAL',
        amount: Number(r.amount),
        periodKey: r.periodKey,
        reason: r.reason,
        requestId: r.requestId,
        actorUserId: r.actorUserId,
        actorName: r.actorUserId ? (an.get(r.actorUserId) ?? null) : null,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  // ───────────────────────────── jobs ─────────────────────────────

  /**
   * `leave.accrual` (daily, acts on boundaries — idempotent): this month's ACCRUAL for every employee with an attendance
   * role and every accruing type (up to maxPerYear); on the first run of a new leave year the previous year's balance
   * moves forward (CARRY_FORWARD ≤ carryForwardMax) or lapses (LAPSE).
   */
  async accrue(tx: Tx, tenantId: string, day: IsoDay): Promise<Record<string, number>> {
    const pol = await this.leave.policyOf(tx, tenantId, null);
    const year = leaveYearOf(day, pol.yearStartMonth);
    const period = day.slice(0, 7);
    const types = [...(await this.leave.types(tx)).values()].filter((t) => t.active);
    const people = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text FROM users u
       WHERE u.status = 'ACTIVE' AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                     WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))`;
    let accrued = 0;
    let carried = 0;
    let lapsed = 0;
    const done = new Set(
      (
        await tx.leaveAccrual.findMany({
          where: {
            kind: { in: ['ACCRUAL', 'LAPSE', 'CARRY_FORWARD'] },
            periodKey: { in: [period, `YEAR_END:${year - 1}`] },
          },
          select: { userId: true, typeCode: true, kind: true, periodKey: true },
        })
      ).map((r) => `${r.userId}|${r.typeCode}|${r.kind === 'ACCRUAL' ? 'A' : 'Y'}|${r.periodKey}`),
    );
    const key = (u: string, t: string) => `${u}|${t}`;
    const prevB = new Map(
      (await tx.leaveBalance.findMany({ where: { year: year - 1 } })).map((b) => [key(b.userId, b.typeCode), b]),
    );
    const curB = new Map(
      (await tx.leaveBalance.findMany({ where: { year } })).map((b) => [key(b.userId, b.typeCode), b]),
    );
    for (const p of people)
      for (const t of types) {
        // year end of the previous leave year (once)
        const ye = `YEAR_END:${year - 1}`;
        if (!done.has(`${p.id}|${t.code}|Y|${ye}`)) {
          const prev = prevB.get(key(p.id, t.code));
          if (prev) {
            const { carry, lapse } = yearEnd(t, availableOfRow(prev));
            if (lapse > 0) {
              await this.ledger.post(tx, {
                tenantId,
                userId: p.id,
                typeCode: t.code,
                year: year - 1,
                kind: 'LAPSE',
                amount: lapse,
                periodKey: ye,
                reason: 'Year end',
              });
              lapsed++;
            }
            if (carry > 0) {
              await this.ledger.post(tx, {
                tenantId,
                userId: p.id,
                typeCode: t.code,
                year,
                kind: 'CARRY_FORWARD',
                amount: carry,
                periodKey: ye,
                reason: `Carried from ${year - 1}`,
              });
              carried++;
            }
          }
        }
        if (t.accrualPerMonth <= 0 || done.has(`${p.id}|${t.code}|A|${period}`)) continue;
        const b = curB.get(key(p.id, t.code));
        const amount = r2(accrualFor(t, b ? Number(b.accrued) : 0));
        if (amount <= 0) continue;
        await this.ledger.post(tx, {
          tenantId,
          userId: p.id,
          typeCode: t.code,
          year,
          kind: 'ACCRUAL',
          amount,
          periodKey: period,
          reason: `Accrual ${period}`,
        });
        accrued++;
      }
    return { accrued, carried, lapsed };
  }

  /**
   * After the organization's `attendance.noCheckInCutoff`: employees with VISIT items on today's published daily plan,
   * a working day, no leave and no check-in → replanning event NO_CHECK_IN for today (once per employee per day).
   */
  async noCheckIn(tx: Tx, tenantId: string, day: IsoDay, hhmm: string): Promise<number> {
    const org = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    const raw = obj(obj(org.policyDefaults).attendance).noCheckInCutoff;
    const cutoff = raw === undefined ? '11:00' : raw;
    if (typeof cutoff !== 'string' || !/^\d{2}:\d{2}$/.test(cutoff) || hhmm < cutoff) return 0;
    const rows = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT DISTINCT p.owner_user_id::text AS user_id
        FROM plans p
        JOIN planning_periods pp ON pp.id = p.period_id AND pp.start_date = ${day}::date
        JOIN plan_items i ON i.plan_id = p.id AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
       WHERE p.kind = 'DAY' AND p.deleted_at IS NULL AND p.published_at IS NOT NULL AND p.owner_user_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM attendance_days a WHERE a.user_id = p.owner_user_id AND a.date = ${day}::date
                           AND a.deleted_at IS NULL AND (a.check_in_at IS NOT NULL OR a.source = 'LEAVE'))
         AND NOT EXISTS (SELECT 1 FROM replanning_events e WHERE e.user_id = p.owner_user_id AND e.trigger = 'NO_CHECK_IN'
                           AND e.from_date = ${day}::date)
         AND NOT EXISTS (SELECT 1 FROM leave_requests l WHERE l.user_id = p.owner_user_id AND l.status = 'APPROVED'
                           AND l.from_date <= ${day}::date AND l.to_date >= ${day}::date)`;
    if (!rows.length) return 0;
    const cls = await this.att.classify(
      tx,
      day,
      rows.map((r) => r.user_id),
    );
    let n = 0;
    for (const r of rows) {
      if (cls.get(r.user_id)?.nonWorking) continue;
      const evs = await this.replanning.systemRaise(tx, tenantId, {
        userId: r.user_id,
        fromDate: day,
        toDate: day,
        trigger: 'NO_CHECK_IN',
        reason: 'NO_CHECK_IN',
        actorId: null,
      });
      n += evs.length;
    }
    return n;
  }
}
