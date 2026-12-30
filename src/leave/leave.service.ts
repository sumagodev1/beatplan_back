import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AttendanceContext } from '../attendance/attendance-context.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import {
  LeaveCancelRequest,
  LeaveDecisionRequest,
  LeaveRequestCreate,
  type LeaveRequestRow,
} from '../contracts/leave.js';
import { FilesService } from '../files/files.service.js';
import type { AttendanceDay, LeaveRequest } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PolicyService } from '../policy/policy.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { SyncHandlerRegistry } from '../sync/sync-handlers.js';
import { conflictWith, reject } from '../sync/sync-outcome.js';
import { PlanGenerationService } from '../planning/plan-generation.service.js';
import { ReplanningService } from '../planning/replanning.service.js';
import { type ExpectedAsk, expectedAnswer, expectedBalances } from './leave-expected.js';
import { LeaveLedger } from './leave-ledger.js';
import {
  half,
  invalidHalves,
  leaveDays,
  leaveHalves,
  leaveTypeRule,
  leaveYearOf,
  r2,
  type LeaveTypeRule,
} from './leave-rules.js';

type In<T extends z.ZodType> = z.output<T>;
type Labels = Record<string, string>;
type Actor = { tenantId: string; userId: string };
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const stale = (current: number) =>
  new AppError('CONFLICT', 'The leave request was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
const notFound = () => new AppError('NOT_FOUND', 'Leave request not found');
const decided = (status: string) =>
  new AppError('CONFLICT', 'This leave request was already decided', { reason: 'ALREADY_DECIDED', status });
/** Longest leave in one request (a longer absence is two requests). */
const MAX_RANGE_DAYS = 92;
export const LEAVE_MODULE = 'attendance';

export type LeavePolicy = { allowNegative: boolean; backdateDays: number; yearStartMonth: number };
type DayAmount = { date: IsoDay; amount: number };

/**
 * Leave requests (PHASE9_CONTRACT §4): online (web / phone) or offline (sync entity `leave_request`), working days from
 * the employee's calendar, balance held while pending (PENDING_HOLD), routed by the approval engine (core entity
 * `leave_request`, seed rule `leave_manager`) or decided manually without a rule. Approval (one transaction): ledger USE,
 * attendance rows LEAVE, the absence trigger for planned work (replanning event LEAVE). Cancelling approved leave
 * restores the balance, removes the leave rows and cancels the replanning.
 */
@Injectable()
export class LeaveService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly att: AttendanceContext,
    private readonly policy: PolicyService,
    private readonly approvals: ApprovalsService,
    private readonly scope: ScopeService,
    private readonly registry: SyncHandlerRegistry,
    private readonly ledger: LeaveLedger,
    private readonly replanning: ReplanningService,
    private readonly generation: PlanGenerationService,
    @Optional() private readonly files?: FilesService,
  ) {}

  onModuleInit(): void {
    this.ledger.setRules(async (tx, code) => (await this.types(tx)).get(code) ?? null);
    this.approvals.registerCore('leave_request', {
      decided: (tx, req, outcome, actor, comment) => this.engineDecided(tx, req.recordId, outcome, actor, comment),
    });
    this.registry.register('leave_request', {
      get: async (tx, id) => {
        const r = await tx.leaveRequest.findUnique({ where: { id } });
        return r ? { ...(await this.views(tx, [r]))[0]!, deletedAt: null } : null;
      },
      apply: async (tx, c) => {
        const actor = { tenantId: c.actor.tenantId, userId: c.actor.userId };
        try {
          if (c.op.op === 'CREATE') {
            const p = LeaveRequestCreate.safeParse({ ...obj(c.op.payload), id: c.op.entityId });
            if (!p.success) {
              const i = p.error.issues[0];
              throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
            }
            if (await tx.leaveRequest.findUnique({ where: { id: c.op.entityId } }))
              throw reject('DUPLICATE', 'Record already exists');
            return { ...(await this.createIn(tx, actor, p.data, c.now)), deletedAt: null };
          }
          if (c.op.op === 'ACTION' && c.op.action === 'cancel') {
            const row = await tx.leaveRequest.findUnique({ where: { id: c.op.entityId } });
            if (!row) throw reject('NOT_FOUND', 'Record not found');
            if (row.userId !== actor.userId) throw reject('SCOPE_VIOLATION', 'Record is outside your scope');
            if (c.op.baseVersion !== row.version) throw conflictWith(row.version, (await this.views(tx, [row]))[0]);
            return { ...(await this.cancelIn(tx, actor, row, null, false)), deletedAt: null };
          }
          throw reject('FORBIDDEN', `${c.op.op} is not supported for leave requests`);
        } catch (e) {
          if (e instanceof AppError && e.code !== 'INTERNAL_ERROR') {
            const d = e.details;
            throw reject(e.code, e.message, Array.isArray(d) ? { issues: d as Record<string, unknown>[] } : obj(d));
          }
          throw e;
        }
      },
    });
    // Weekly generation / impact: approved leave days are not working days (reason LEAVE); pending leave warns.
    this.generation.registerUnavailable(
      async (tx, userId, from, to) => (await this.approvedDays(tx, [userId], from, to)).get(userId) ?? new Set(),
      (tx, userIds, from, to) => this.approvedDays(tx, userIds, from, to),
      'LEAVE',
    );
    this.generation.registerPendingLeave(async (tx, userId, from, to) =>
      (
        await tx.leaveRequest.findMany({
          where: { userId, status: 'PENDING', fromDate: { lte: dayToDate(to) }, toDate: { gte: dayToDate(from) } },
          orderBy: { fromDate: 'asc' },
        })
      ).map((r) => ({
        requestId: r.id,
        fromDate: dateToDay(r.fromDate),
        toDate: dateToDay(r.toDate),
        typeCode: r.typeCode,
        days: Number(r.days),
      })),
    );
    // Files: a leave document follows its request (owner, or leave approvers / attendance viewers in scope).
    this.files?.parents.register({
      type: 'leave_request',
      module: LEAVE_MODULE,
      visible: async (tx, auth, list) =>
        new Set(
          (
            await tx.$queryRaw<{ id: string }[]>`
              SELECT r.id::text FROM leave_requests r WHERE r.id = ANY(${list}::uuid[])
                 AND (r.user_id = ${auth.userId}::uuid
                   OR ${this.scope.sql(
                     this.scope.visible(auth, [PERM.leaveRequestApprove, PERM.attendanceView], 'any'),
                     Prisma.sql`r.user_id`,
                   )})`
          ).map((r) => r.id),
        ),
      canAttach: async (tx, auth, id) =>
        !!(await tx.leaveRequest.findFirst({ where: { id, userId: auth.userId }, select: { id: true } })),
    });
  }

  /** Approved leave days per employee in [from, to] (dayList of APPROVED requests). */
  async approvedDays(tx: Tx, userIds: string[], from: IsoDay, to: IsoDay): Promise<Map<string, Set<IsoDay>>> {
    const out = new Map<string, Set<IsoDay>>();
    if (!userIds.length) return out;
    const rows = await tx.leaveRequest.findMany({
      where: {
        userId: { in: userIds },
        status: 'APPROVED',
        fromDate: { lte: dayToDate(to) },
        toDate: { gte: dayToDate(from) },
      },
      select: { userId: true, dayList: true },
    });
    for (const r of rows)
      for (const d of this.dayList(r.dayList))
        if (d.date >= from && d.date <= to) out.set(r.userId, (out.get(r.userId) ?? new Set()).add(d.date));
    return out;
  }

  // ───────────────────────────── shared reads ─────────────────────────────

  async policyOf(tx: Tx, tenantId: string, userId: string | null): Promise<LeavePolicy> {
    const effective = userId
      ? (await this.policy.effectiveFor(tx, tenantId, userId)).effective
      : obj(
          (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } }))
            .policyDefaults,
        );
    return this.leavePart(effective);
  }

  /** The same for many people at once. */
  async policiesOf(tx: Tx, tenantId: string, userIds: readonly string[]): Promise<Map<string, LeavePolicy>> {
    const all = await this.policy.effectiveForMany(tx, tenantId, userIds);
    return new Map([...all].map(([id, p]) => [id, this.leavePart(p.effective)]));
  }

  private leavePart(effective: object): LeavePolicy {
    const l = (effective as Record<string, Record<string, unknown>>).leave ?? {};
    const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    return {
      allowNegative: l.allowNegative === true,
      backdateDays: n(l.backdateDays, 7),
      yearStartMonth: Math.min(12, Math.max(1, n(l.yearStartMonth, 1))),
    };
  }

  /** Active leave types (master `leave_type`) with their rules and labels. */
  async types(tx: Tx): Promise<Map<string, LeaveTypeRule & { labels: Labels; active: boolean }>> {
    const rows = await tx.$queryRaw<{ code: string; labels: unknown; metadata: unknown; active: boolean }[]>`
      SELECT v.code, v.labels, v.metadata, v.active FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.key = 'leave_type' AND l.deleted_at IS NULL AND v.deleted_at IS NULL ORDER BY v.sort_order, v.code`;
    return new Map(
      rows.map((r) => [
        r.code,
        { ...leaveTypeRule(r.code, obj(r.metadata)), labels: obj(r.labels) as Labels, active: r.active },
      ]),
    );
  }

  /** Working days of an employee between two dates (employee calendar, weekly off, holidays). */
  async workingDays(
    tx: Tx,
    userId: string,
    from: IsoDay,
    to: IsoDay,
    fromHalf?: 'FIRST' | 'SECOND' | null,
    toHalf?: 'FIRST' | 'SECOND' | null,
  ): Promise<DayAmount[]> {
    const off = new Set<IsoDay>();
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const c = (await this.att.classify(tx, d, [userId])).get(userId);
      if (c?.nonWorking) off.add(d);
    }
    return leaveDays(from, to, (d) => !off.has(d), fromHalf, toHalf);
  }

  dayList(v: unknown): DayAmount[] {
    return Array.isArray(v)
      ? v
          .map((x) => obj(x))
          .filter((x) => typeof x.date === 'string' && typeof x.amount === 'number')
          .map((x) => ({ date: x.date as IsoDay, amount: x.amount as number }))
      : [];
  }

  /** Amount of the days per leave year. */
  private byYear(days: DayAmount[], startMonth: number): Map<number, number> {
    const m = new Map<number, number>();
    for (const d of days) {
      const y = leaveYearOf(d.date, startMonth);
      m.set(y, half((m.get(y) ?? 0) + d.amount));
    }
    return m;
  }

  /** What a request asks of each leave year it has working days in, the first year first. */
  private asksOf(days: DayAmount[], of: { userId: string; typeCode: string }, startMonth: number): ExpectedAsk[] {
    return [...this.byYear(days, startMonth)].map(([year, requested]) => ({
      ...of,
      year,
      requested,
      firstDay: days.find((d) => leaveYearOf(d.date, startMonth) === year)!.date,
    }));
  }

  /** Planned visits (live weekly items) of the employee in the range, from today. */
  private async plannedVisits(tx: Tx, userId: string, from: IsoDay, to: IsoDay, today: IsoDay): Promise<number> {
    const start = from < today ? today : from;
    if (to < start) return 0;
    const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.kind = 'WEEK' AND p.deleted_at IS NULL
       WHERE i.user_id = ${userId}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT' AND i.state = 'PLANNED'
         AND i.date BETWEEN ${start}::date AND ${to}::date`) as [{ n: bigint }];
    return Number(n);
  }

  // ───────────────────────────── validation (create + preview) ─────────────────────────────

  async evaluate(
    tx: Tx,
    actor: Actor,
    input: Pick<In<typeof LeaveRequestCreate>, 'typeCode' | 'fromDate' | 'toDate' | 'fromHalf' | 'toHalf'> & {
      documentFileId?: string | null;
    },
    now: Date,
    strict: boolean,
  ) {
    const tz = await this.att.tz(tx, actor.tenantId);
    const today = todayIn(tz, now);
    const pol = await this.policyOf(tx, actor.tenantId, actor.userId);
    const types = await this.types(tx);
    const type = types.get(input.typeCode);
    if (!type || !type.active)
      throw invalid('Unknown leave type', [
        { path: 'typeCode', code: 'UNKNOWN_VALUE', params: { value: input.typeCode } },
      ]);
    if (input.toDate < input.fromDate)
      throw invalid('The leave ends before it starts', [{ path: 'toDate', code: 'BEFORE_START' }]);
    if (addDays(input.fromDate, MAX_RANGE_DAYS - 1) < input.toDate)
      throw invalid(`At most ${MAX_RANGE_DAYS} days in one request`, [
        { path: 'toDate', code: 'OUT_OF_RANGE', params: { max: MAX_RANGE_DAYS } },
      ]);
    if (input.fromDate < addDays(today, -pol.backdateDays))
      throw invalid('This date is too far in the past', [
        { path: 'fromDate', code: 'OUTSIDE_WINDOW', params: { backdateDays: pol.backdateDays } },
      ]);
    if (invalidHalves(input.fromDate, input.toDate, input.fromHalf, input.toHalf))
      throw invalid('A one-day leave cannot start in the afternoon and end in the morning', [
        { path: 'toHalf', code: 'INVALID_HALVES' },
      ]);
    const isHalf = input.fromHalf === 'SECOND' || input.toHalf === 'FIRST';
    if (isHalf && !type.halfDayAllowed)
      throw invalid('Half days are not allowed for this leave type', [
        { path: input.fromHalf === 'SECOND' ? 'fromHalf' : 'toHalf', code: 'HALF_DAY_NOT_ALLOWED' },
      ]);
    const dayList = await this.workingDays(
      tx,
      actor.userId,
      input.fromDate,
      input.toDate,
      input.fromHalf,
      input.toHalf,
    );
    const days = half(dayList.reduce((a, d) => a + d.amount, 0));
    if (!days) throw invalid('No working day in this range', [{ path: 'fromDate', code: 'NO_WORKING_DAYS' }]);
    const documentRequired = type.documentAfterDays !== null && days > type.documentAfterDays;
    if (strict && documentRequired && !input.documentFileId)
      throw invalid('Attach a document for this leave', [
        { path: 'documentFileId', code: 'DOCUMENT_REQUIRED', params: { afterDays: type.documentAfterDays } },
      ]);
    // Phase 11 review of B0 (#3): a day may hold a morning and an afternoon half of two requests, never the same half
    // twice (rows saved before stay as they are); every pending / approved request of the range is checked
    const overlaps = await tx.leaveRequest.findMany({
      where: {
        userId: actor.userId,
        status: { in: ['PENDING', 'APPROVED'] },
        fromDate: { lte: dayToDate(input.toDate) },
        toDate: { gte: dayToDate(input.fromDate) },
      },
      select: { id: true, dayList: true, fromDate: true, toDate: true, fromHalf: true, toHalf: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const mine = new Map(
      dayList.map((d) => [
        d.date,
        leaveHalves(d.date, input.fromDate, input.toDate, input.fromHalf, input.toHalf, d.amount),
      ]),
    );
    let clash: { id: string; date: IsoDay; part: 'FULL' | 'MORNING' | 'AFTERNOON' } | null = null;
    for (const o of overlaps) {
      const first = dateToDay(o.fromDate);
      const last = dateToDay(o.toDate);
      for (const x of this.dayList(o.dayList)) {
        const m = mine.get(x.date);
        if (!m || x.amount <= 0) continue;
        const theirs = leaveHalves(x.date, first, last, o.fromHalf, o.toHalf, x.amount);
        const morning = m.morning && theirs.morning;
        const afternoon = m.afternoon && theirs.afternoon;
        if (morning || afternoon) {
          clash = { id: o.id, date: x.date, part: morning && afternoon ? 'FULL' : morning ? 'MORNING' : 'AFTERNOON' };
          break;
        }
      }
      if (clash) break;
    }
    const overlapping = clash?.id ?? null;
    if (strict && clash)
      throw new AppError(
        'CONFLICT',
        clash.part === 'FULL'
          ? 'You already have leave on these days'
          : `You already have leave for the ${clash.part === 'MORNING' ? 'morning' : 'afternoon'} of ${clash.date}`,
        { reason: 'OVERLAPPING_LEAVE', requestId: clash.id, date: clash.date, part: clash.part },
      );
    const years = this.byYear(dayList, pol.yearStartMonth);
    let available = 0;
    let afterApproval = 0;
    const allowNegative = type.allowNegative ?? pol.allowNegative;
    const asks = this.asksOf(dayList, { userId: actor.userId, typeCode: input.typeCode }, pol.yearStartMonth);
    const balances = await expectedBalances(tx, asks, types, pol.yearStartMonth, today);
    for (const b of balances) {
      available = r2(available + b.available);
      afterApproval = r2(afterApproval + b.available - b.requested);
      if (strict && !allowNegative && b.available < b.requested)
        throw new AppError('INSUFFICIENT_BALANCE', 'Not enough leave balance', {
          available: b.available,
          requested: b.requested,
          year: b.year,
          yearStartMonth: pol.yearStartMonth,
          typeCode: input.typeCode,
          ...expectedAnswer(balances),
          // nothing is posted for that year by itself: an administrator adds the days
          ...(b.notOpened ? { reason: 'YEAR_NOT_OPENED' } : {}),
        });
    }
    const plannedVisits = await this.plannedVisits(tx, actor.userId, input.fromDate, input.toDate, today);
    return {
      dayList,
      days,
      years,
      available,
      afterApproval,
      expected: expectedAnswer(balances),
      plannedVisits,
      documentRequired,
      overlapping,
      pol,
      today,
    };
  }

  // ───────────────────────────── create ─────────────────────────────

  async create(auth: AuthContext, input: In<typeof LeaveRequestCreate>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (input.id && (await tx.leaveRequest.findUnique({ where: { id: input.id } })))
        throw new AppError('CONFLICT', 'This leave request already exists', { reason: 'DUPLICATE' });
      return this.createIn(tx, auth, input, new Date());
    });
  }

  async createIn(tx: Tx, actor: Actor, input: In<typeof LeaveRequestCreate>, now: Date): Promise<LeaveRequestRow> {
    // one employee's requests are checked one at a time (overlap + balance)
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`leave:${actor.userId}`}, 0))`;
    const ev = await this.evaluate(tx, actor, input, now, true);
    const id = input.id ?? randomUUID();
    if (input.documentFileId) {
      if (!this.files) throw invalid('Files are not available', [{ path: 'documentFileId', code: 'NOT_ALLOWED' }]);
      await this.files.reference(tx, actor.tenantId, actor.userId, [input.documentFileId], 'LEAVE_DOCUMENT', {
        type: 'leave_request',
        id,
      });
    }
    let row = await tx.leaveRequest.create({
      data: {
        id,
        tenantId: actor.tenantId,
        userId: actor.userId,
        typeCode: input.typeCode,
        fromDate: dayToDate(input.fromDate),
        toDate: dayToDate(input.toDate),
        fromHalf: input.fromHalf ?? null,
        toHalf: input.toHalf ?? null,
        days: ev.days,
        dayList: ev.dayList,
        status: 'PENDING',
        reason: input.reason,
        documentFileId: input.documentFileId ?? null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      },
    });
    for (const [year, amount] of ev.years)
      await this.ledger.post(tx, {
        tenantId: actor.tenantId,
        userId: actor.userId,
        typeCode: input.typeCode,
        year,
        kind: 'PENDING_HOLD',
        amount,
        requestId: id,
        actorUserId: actor.userId,
        reason: 'Leave requested',
      });
    const wf = await loadPublishedWorkflow(tx, 'leave_request');
    const me = await tx.user.findUnique({ where: { id: actor.userId }, select: { name: true, reportsToUserId: true } });
    const req = await this.approvals.requestCore(tx, {
      auth: actor,
      entityKey: 'leave_request',
      record: {
        id,
        version: 0,
        // plain title (no codes / ISO dates): clients render the type and dates from `facts` (mobile ask 2026-12-22)
        title: me?.name ?? '',
        stateKey: 'PENDING',
        data: {
          userId: actor.userId,
          userName: me?.name ?? null,
          typeCode: input.typeCode,
          fromDate: input.fromDate,
          toDate: input.toDate,
          periodStart: input.fromDate,
          periodEnd: input.toDate,
          days: ev.days,
          amount: ev.days,
          reason: input.reason,
          plannedVisits: ev.plannedVisits,
          balanceAfter: ev.afterApproval,
          balanceAvailable: ev.available,
          // P11-L1: days that are not posted yet are in the two figures above
          balanceExpected: ev.expected.expected ?? false,
          ...(ev.expected.parts ? { balanceParts: ev.expected.parts } : {}),
          yearStartMonth: ev.pol.yearStartMonth,
        },
        ownerUserId: actor.userId,
        nodeId: null,
        entityVersion: 0,
      },
      workflowKey: 'leave_request',
      workflowVersion: wf?.version ?? 1,
      transition: { from: 'PENDING', to: 'APPROVED', action: 'request', labels: {} },
      comment: input.reason,
    });
    if (req) row = await tx.leaveRequest.update({ where: { id }, data: { approvalRequestId: req.requestId } });
    else if (me?.reportsToUserId)
      await this.notify(tx, row, 'leave.requested', [me.reportsToUserId], { userName: me.name ?? '' });
    await this.audit.record(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'leave.requested',
      entity: 'leave_request',
      entityId: id,
      after: {
        typeCode: input.typeCode,
        fromDate: input.fromDate,
        toDate: input.toDate,
        days: ev.days,
        approvalRequestId: row.approvalRequestId,
      },
    });
    return (await this.views(tx, [row]))[0]!;
  }

  // ───────────────────────────── decide / cancel ─────────────────────────────

  async decide(auth: AuthContext, id: string, input: In<typeof LeaveDecisionRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const v = this.scope.visible(auth, PERM.leaveRequestApprove);
        const row = await tx.leaveRequest.findUnique({ where: { id } });
        if (!row || !(await this.scope.isVisible(tx, v, row.userId))) throw notFound();
        if (row.status !== 'PENDING') throw decided(row.status);
        if (row.version !== input.version) throw stale(row.version);
        if (row.approvalRequestId)
          throw new AppError('CONFLICT', 'This leave request waits in the approvals inbox', {
            reason: 'APPROVAL_PENDING',
            approvalRequestId: row.approvalRequestId,
          });
        if (row.userId === auth.userId)
          throw new AppError('FORBIDDEN', 'You cannot decide your own request', { reason: 'SELF_APPROVAL_FORBIDDEN' });
        if (input.decision === 'REJECT' && !input.comment?.trim())
          throw invalid('Add a reason', [{ path: 'comment', code: 'REQUIRED' }]);
        const out = await this.finish(
          tx,
          row,
          input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
          auth.userId,
          input.comment ?? null,
        );
        return (await this.views(tx, [out]))[0]!;
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * Withdraw a pending request (owner), or cancel approved leave: the owner before it starts; once it started only a
   * holder of leave.request.approve in scope (`asApprover`).
   */
  async cancel(auth: AuthContext, id: string, input: In<typeof LeaveCancelRequest>, asApprover = false) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const row = await tx.leaveRequest.findUnique({ where: { id } });
        if (!row) throw notFound();
        const own = row.userId === auth.userId;
        if (!own) {
          const v = this.scope.visible(auth, PERM.leaveRequestApprove);
          if (!asApprover || !(await this.scope.isVisible(tx, v, row.userId))) throw notFound();
        }
        if (row.version !== input.version) throw stale(row.version);
        return this.cancelIn(tx, auth, row, input.comment ?? null, !own || asApprover);
      },
      { timeoutMs: 60_000 },
    );
  }

  private async cancelIn(tx: Tx, actor: Actor, row: LeaveRequest, comment: string | null, approver: boolean) {
    if (row.status === 'PENDING') {
      if (row.userId !== actor.userId) throw decided(row.status);
      if (row.approvalRequestId) await this.approvals.cancelCore(tx, row.approvalRequestId, actor.userId, comment);
      const fresh = await tx.leaveRequest.findUniqueOrThrow({ where: { id: row.id } });
      const out = fresh.status === 'PENDING' ? await this.finish(tx, fresh, 'CANCELLED', actor.userId, comment) : fresh;
      return (await this.views(tx, [out]))[0]!;
    }
    if (row.status !== 'APPROVED') throw decided(row.status);
    const tz = await this.att.tz(tx, row.tenantId);
    const started = dateToDay(row.fromDate) <= todayIn(tz);
    if (started && !approver)
      throw new AppError('FORBIDDEN', 'This leave has started; ask your manager to cancel it', {
        reason: 'LEAVE_STARTED',
      });
    const out = await this.finish(tx, row, 'CANCELLED', actor.userId, comment);
    return (await this.views(tx, [out]))[0]!;
  }

  private async engineDecided(
    tx: Tx,
    id: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<{ notice: string | null } | void> {
    const row = await tx.leaveRequest.findUnique({ where: { id } });
    if (!row || row.status !== 'PENDING') return;
    // RETURNED: nothing to edit on a leave request — it ends like a rejection (the employee applies again)
    const status = outcome === 'APPROVED' ? 'APPROVED' : outcome === 'CANCELLED' ? 'CANCELLED' : 'REJECTED';
    await this.finish(tx, row, status, actor, comment);
    // simulator round 3: leave.decided is the requester's one decision notice (approval.decided stays silent)
    return { notice: this.decidedNotice(row, status, actor) ? 'leave.decided' : null };
  }

  /** Does deciding a PENDING request send the requester leave.decided? (not when they cancel it themselves) */
  private decidedNotice(row: LeaveRequest, status: 'APPROVED' | 'REJECTED' | 'CANCELLED', actor: string | null) {
    return row.status === 'PENDING' && (status !== 'CANCELLED' || actor !== row.userId);
  }

  /** Final state + its effects (balance, attendance rows, replanning, notifications, audit) in one transaction. */
  private async finish(
    tx: Tx,
    row: LeaveRequest,
    status: 'APPROVED' | 'REJECTED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<LeaveRequest> {
    const n = await tx.leaveRequest.updateMany({
      where: { id: row.id, version: row.version, status: row.status },
      data: {
        status,
        ...(row.status === 'PENDING' ? { decidedBy: actor, decidedAt: new Date(), decisionComment: comment } : {}),
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    if (n.count !== 1) throw stale(row.version);
    const pol = await this.policyOf(tx, row.tenantId, row.userId);
    const years = this.byYear(this.dayList(row.dayList), pol.yearStartMonth);
    const post = async (kind: 'PENDING_RELEASE' | 'USE' | 'RESTORE', reason: string) => {
      for (const [year, amount] of years)
        await this.ledger.post(tx, {
          tenantId: row.tenantId,
          userId: row.userId,
          typeCode: row.typeCode,
          year,
          kind,
          amount,
          requestId: row.id,
          actorUserId: actor,
          reason,
        });
    };
    const me = await tx.user.findUnique({ where: { id: row.userId }, select: { name: true, reportsToUserId: true } });
    if (row.status === 'PENDING') {
      await post('PENDING_RELEASE', `Leave ${status.toLowerCase()}`);
      if (status === 'APPROVED') {
        await post('USE', 'Leave approved');
        await this.markDays(tx, row, actor);
        await this.replanning.systemRaise(tx, row.tenantId, {
          userId: row.userId,
          fromDate: dateToDay(row.fromDate),
          toDate: dateToDay(row.toDate),
          trigger: 'LEAVE',
          reason: 'LEAVE',
          leaveRequestId: row.id,
          actorId: actor,
        });
      }
      if (this.decidedNotice(row, status, actor))
        // simulator round 3: the decider's reason with the decision
        await this.notify(tx, row, 'leave.decided', [row.userId], { status, comment: comment ?? '' });
    } else {
      // approved → cancelled
      await post('RESTORE', 'Approved leave cancelled');
      await this.unmarkDays(tx, row, actor);
      await this.replanning.systemCancel(
        tx,
        row.tenantId,
        { leaveRequestId: row.id, trigger: 'LEAVE' },
        'ABSENCE_CANCELLED',
        actor,
      );
      const to = [row.userId, me?.reportsToUserId].filter((x): x is string => !!x && x !== actor);
      if (to.length) await this.notify(tx, row, 'leave.cancelled', to, { userName: me?.name ?? '' });
    }
    await this.audit.record(tx, {
      tenantId: row.tenantId,
      actorUserId: actor,
      action: `leave.${status === 'CANCELLED' && row.status === 'APPROVED' ? 'approved_cancelled' : status.toLowerCase()}`,
      entity: 'leave_request',
      entityId: row.id,
      before: { status: row.status },
      after: { status, comment },
    });
    return tx.leaveRequest.findUniqueOrThrow({ where: { id: row.id } });
  }

  /**
   * Attendance of the leave days after an approval: a day without a check-in gets a LEAVE row (source LEAVE; a
   * placeholder of the day close is replaced); a day already worked keeps its record and is recomputed with the
   * leave (review H1 #3: status, late / early, leaveTypeCode — the same as when the leave came first), audited, version
   * bumped so the phone pulls it. A day marked by a correction without times keeps its status.
   */
  private async markDays(tx: Tx, row: LeaveRequest, actor: string | null) {
    const tz = await this.att.tz(tx, row.tenantId);
    const policy = await this.att.policyOf(tx, row.tenantId, row.userId);
    const masters = await this.att.masters(tx);
    const leaveCode = masters.codeOfKind.get('LEAVE') ?? 'LEAVE';
    const now = new Date();
    for (const d of this.dayList(row.dayList)) {
      // review H1 #4: serialized with a check-in of the same day; the reads below see its committed row
      await this.att.lockDay(tx, row.userId, d.date);
      const existing = await this.att.liveDay(tx, row.userId, d.date);
      if (existing?.checkInAt) {
        await this.recomputeWorked(tx, row, existing, d.date, actor, now, 'LEAVE_APPLIED');
        continue;
      }
      if (existing?.source === 'CORRECTION') continue;
      if (existing) await this.guardedRemove(tx, existing, actor, now);
      // the leave of the day as it stands (P10-BF90: every approved request; type = the earliest request's) — the same
      // type and part the check-in and the cancel of one of two halves (S6) use
      const cls = (await this.att.classify(tx, d.date, [row.userId])).get(row.userId);
      const day = await tx.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: row.tenantId,
          userId: row.userId,
          date: dayToDate(d.date),
          source: 'LEAVE',
          leaveTypeCode: cls?.leave?.typeCode ?? row.typeCode,
          statusCode: leaveCode,
          statusCodes: [leaveCode],
          note: (cls?.leave ? cls.leave.part !== 'FULL' : d.amount < 1) ? 'HALF_DAY' : null,
          createdBy: actor,
          updatedBy: actor,
          createdAt: now,
          updatedAt: now,
        },
      });
      const done = await this.att.recompute(tx, day, { tz, policy, masters, cls, closed: false, now });
      await this.att.event(tx, {
        tenantId: row.tenantId,
        day: done,
        kind: 'LEAVE_APPLIED',
        at: now,
        source: 'LEAVE',
        actorUserId: actor,
        data: { leaveRequestId: row.id, typeCode: row.typeCode, amount: d.amount },
      });
    }
  }

  /**
   * After an approved leave is cancelled: its LEAVE rows without a check-in are removed (tombstone for the phone; the
   * day close fills a past day again), worked days are recomputed without it (review H1 #3).
   */
  private async unmarkDays(tx: Tx, row: LeaveRequest, actor: string | null) {
    const now = new Date();
    for (const d of this.dayList(row.dayList)) {
      await this.att.lockDay(tx, row.userId, d.date);
      const day = await this.att.liveDay(tx, row.userId, d.date);
      if (!day) continue;
      if (day.checkInAt) {
        await this.recomputeWorked(tx, row, day, d.date, actor, now, 'LEAVE_REMOVED');
        continue;
      }
      if (day.source !== 'LEAVE') continue;
      // another approved request still covers the day (two halves): its LEAVE row stays, with the remaining leave's type
      // and part (review re-check S6), version raised so the phone pulls it
      const still = (await this.att.leaveParts(tx, [row.userId], d.date, d.date)).get(`${row.userId}|${d.date}`);
      if (still) {
        await this.keepRemaining(tx, row, day, d.date, still, actor, now);
        continue;
      }
      await this.att.event(tx, {
        tenantId: row.tenantId,
        day,
        kind: 'LEAVE_REMOVED',
        at: now,
        source: 'LEAVE',
        actorUserId: actor,
        data: { leaveRequestId: row.id },
      });
      await this.guardedRemove(tx, day, actor, now);
    }
  }

  /** Soft delete of a row without a check-in, only as it was read (review H1 #4; under the day lock it always is). */
  private async guardedRemove(tx: Tx, day: AttendanceDay, actor: string | null, now: Date) {
    const n = await tx.attendanceDay.updateMany({
      where: { id: day.id, version: day.version, checkInAt: null, deletedAt: null },
      data: { deletedAt: now, version: { increment: 1 }, updatedAt: now, updatedBy: actor },
    });
    if (n.count !== 1) throw stale(day.version);
  }

  /** A LEAVE row (no check-in) still covered by another approved request after this one was cancelled. */
  private async keepRemaining(
    tx: Tx,
    row: LeaveRequest,
    day: AttendanceDay,
    date: IsoDay,
    still: { part: 'FULL' | 'MORNING' | 'AFTERNOON'; typeCode: string },
    actor: string | null,
    now: Date,
  ) {
    const note = still.part === 'FULL' ? null : 'HALF_DAY';
    if (day.leaveTypeCode === still.typeCode && day.note === note) return;
    const n = await tx.attendanceDay.updateMany({
      where: { id: day.id, version: day.version, checkInAt: null, deletedAt: null },
      data: { leaveTypeCode: still.typeCode, note, version: { increment: 1 }, updatedAt: now, updatedBy: actor },
    });
    if (n.count !== 1) throw stale(day.version);
    const fresh = await tx.attendanceDay.findUniqueOrThrow({ where: { id: day.id } });
    const tz = await this.att.tz(tx, row.tenantId);
    const policy = await this.att.policyOf(tx, row.tenantId, row.userId);
    const masters = await this.att.masters(tx);
    const cls = (await this.att.classify(tx, date, [row.userId])).get(row.userId);
    const done = await this.att.recompute(tx, fresh, { tz, policy, masters, cls, closed: false, now });
    await this.att.event(tx, {
      tenantId: row.tenantId,
      day: done,
      kind: 'LEAVE_REMOVED',
      at: now,
      source: 'LEAVE',
      actorUserId: actor,
      data: { leaveRequestId: row.id, remainingTypeCode: still.typeCode, remainingPart: still.part },
    });
  }

  /** A worked day of a leave decided now: status with the leave as it stands, leaveTypeCode, event, audit, version. */
  private async recomputeWorked(
    tx: Tx,
    row: LeaveRequest,
    day: AttendanceDay,
    date: IsoDay,
    actor: string | null,
    now: Date,
    kind: 'LEAVE_APPLIED' | 'LEAVE_REMOVED',
  ) {
    const tz = await this.att.tz(tx, row.tenantId);
    const policy = await this.att.policyOf(tx, row.tenantId, row.userId);
    const masters = await this.att.masters(tx);
    const cls = (await this.att.classify(tx, date, [row.userId])).get(row.userId);
    const leaveTypeCode = cls?.leave?.typeCode ?? null;
    const n = await tx.attendanceDay.updateMany({
      where: { id: day.id, version: day.version, deletedAt: null },
      // review re-check S1: no updatedBy — the server's bookkeeping must not turn the employee's own offline check-out,
      // break or field work with the older base version into a conflict (ownStaleBaseOk); the actor is in event + audit
      data: { leaveTypeCode, version: { increment: 1 }, updatedAt: now },
    });
    if (n.count !== 1) throw stale(day.version);
    const fresh = await tx.attendanceDay.findUniqueOrThrow({ where: { id: day.id } });
    const closed = fresh.checkOutAt !== null || date < todayIn(tz, now);
    const done = await this.att.recompute(tx, fresh, { tz, policy, masters, cls, closed, now });
    await this.att.event(tx, {
      tenantId: row.tenantId,
      day: done,
      kind,
      at: now,
      source: 'LEAVE',
      actorUserId: actor,
      data: { leaveRequestId: row.id, typeCode: row.typeCode, worked: true },
    });
    await this.audit.record(tx, {
      tenantId: row.tenantId,
      actorUserId: actor,
      action: 'attendance.leave_recomputed',
      entity: 'attendance',
      entityId: day.id,
      before: {
        statusCode: day.statusCode,
        statusCodes: day.statusCodes,
        lateMinutes: day.lateMinutes,
        earlyExitMinutes: day.earlyExitMinutes,
        leaveTypeCode: day.leaveTypeCode,
      },
      after: {
        statusCode: done.statusCode,
        statusCodes: done.statusCodes,
        lateMinutes: done.lateMinutes,
        earlyExitMinutes: done.earlyExitMinutes,
        leaveTypeCode: done.leaveTypeCode,
        leaveRequestId: row.id,
      },
    });
  }

  private async notify(
    tx: Tx,
    row: LeaveRequest,
    templateKey: string,
    recipients: string[],
    extra: Record<string, unknown>,
  ) {
    if (!recipients.length) return;
    await this.outbox.enqueue(tx, {
      tenantId: row.tenantId,
      aggregateType: 'leave_request',
      aggregateId: row.id,
      eventType: 'notification.requested',
      payload: {
        templateKey,
        recipients: [...new Set(recipients)],
        // simulator re-test: the leave type's label (master leave_type) + status words of workflow leave_request
        data: {
          from: dateToDay(row.fromDate),
          to: dateToDay(row.toDate),
          days: Number(row.days),
          leaveType: { master: 'leave_type', code: row.typeCode },
          period: { from: dateToDay(row.fromDate), to: dateToDay(row.toDate) },
          workflowKey: 'leave_request',
          ...extra,
        },
        link: { route: 'leave', params: { id: row.id } },
      },
    });
  }

  // ───────────────────────────── views ─────────────────────────────

  /**
   * Request rows (review M17: balances and planned-visit counts in bulk). `caller` (web lists): the decisions the
   * caller can make (review UI M15); null = no actions (phone / sync records).
   */
  async views(tx: Tx, rows: LeaveRequest[], caller: AuthContext | null = null): Promise<LeaveRequestRow[]> {
    if (!rows.length) return [];
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(rows.flatMap((r) => [r.userId, r.decidedBy].filter((x): x is string => !!x)))] } },
      select: { id: true, name: true },
    });
    const name = new Map(users.map((u) => [u.id, u.name]));
    const wf = await loadPublishedWorkflow(tx, 'leave_request');
    const st = new Map((wf?.definition.states ?? []).map((s) => [s.code, s.labels as Labels]));
    const types = await this.types(tx);
    const tenantId = rows[0]!.tenantId;
    const startMonth = (await this.policyOf(tx, tenantId, null)).yearStartMonth;
    const evs = await tx.replanningEvent.findMany({
      where: { leaveRequestId: { in: rows.map((r) => r.id) } },
      select: { id: true, leaveRequestId: true, affectedCount: true },
      orderBy: { createdAt: 'asc' },
    });
    const tz = await this.att.tz(tx, tenantId);
    const today = todayIn(tz);
    // the leave years of each request, with what is not posted yet: the approver sees no minus that is none (P11-L1)
    const asked = rows.map((r) => {
      const days = this.dayList(r.dayList);
      const { userId, typeCode } = r;
      const years = this.asksOf(days, { userId, typeCode }, startMonth);
      const firstDay = dateToDay(r.fromDate);
      return years.length
        ? years
        : [{ userId, typeCode, year: leaveYearOf(firstDay, startMonth), firstDay, requested: 0 }];
    });
    const all = await expectedBalances(tx, asked.flat(), types, startMonth, today);
    let at = 0;
    const balances = asked.map((a) => all.slice(at, (at += a.length)));
    const pendingNoEvent = rows.filter((r) => r.status === 'PENDING' && !evs.some((e) => e.leaveRequestId === r.id));
    const planned = new Map<string, number>();
    if (pendingNoEvent.length) {
      const counts = await tx.$queryRaw<{ id: string; n: bigint }[]>`
        SELECT r.id::text, count(i.id) AS n
          FROM unnest(${pendingNoEvent.map((r) => r.id)}::uuid[], ${pendingNoEvent.map((r) => r.userId)}::uuid[],
                      ${pendingNoEvent.map((r) => (dateToDay(r.fromDate) < today ? today : dateToDay(r.fromDate)))}::date[],
                      ${pendingNoEvent.map((r) => dateToDay(r.toDate))}::date[]) AS r(id, user_id, f, t)
          LEFT JOIN plan_items i ON i.user_id = r.user_id AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
                                AND i.state = 'PLANNED' AND i.date BETWEEN r.f AND r.t
                                AND EXISTS (SELECT 1 FROM plans p WHERE p.id = i.plan_id AND p.kind = 'WEEK' AND p.deleted_at IS NULL)
         GROUP BY r.id`;
      for (const c of counts) planned.set(c.id, Number(c.n));
    }
    // decisions of the caller (review UI M15)
    const direct = new Set<string>();
    const inbox = new Set<string>();
    if (caller) {
      const pend = rows.filter((r) => r.status === 'PENDING' && r.userId !== caller.userId);
      const noReq = pend.filter((r) => !r.approvalRequestId);
      if (noReq.length) {
        const v = this.scope.visible(caller, PERM.leaveRequestApprove);
        const ok = await tx.$queryRaw<{ id: string }[]>`
          SELECT u.id::text FROM users u WHERE u.id = ANY(${[...new Set(noReq.map((r) => r.userId))]}::uuid[])
             AND ${this.scope.sql(v, Prisma.sql`u.id`)}`;
        const okIds = new Set(ok.map((o) => o.id));
        for (const r of noReq) if (okIds.has(r.userId)) direct.add(r.id);
      }
      const withReq = pend.filter((r) => r.approvalRequestId).map((r) => r.approvalRequestId!);
      if (withReq.length) {
        const mine = await tx.$queryRaw<{ id: string }[]>`
          SELECT DISTINCT a.request_id::text AS id FROM approval_step_approvers a
            JOIN approval_steps s ON s.id = a.step_id AND s.status = 'PENDING'
            JOIN approval_requests q ON q.id = a.request_id AND q.status = 'PENDING'
           WHERE a.request_id = ANY(${withReq}::uuid[]) AND a.user_id = ${caller.userId}::uuid AND a.status = 'PENDING'`;
        for (const m of mine) inbox.add(m.id);
      }
    }
    const out: LeaveRequestRow[] = [];
    for (const [i, r] of rows.entries()) {
      // `available` is the one of the first leave year
      const first = balances[i]![0]!;
      const { available } = first;
      const mine = evs.filter((e) => e.leaveRequestId === r.id);
      const via = direct.has(r.id) ? 'DIRECT' : r.approvalRequestId && inbox.has(r.approvalRequestId) ? 'INBOX' : null;
      out.push({
        id: r.id,
        userId: r.userId,
        userName: name.get(r.userId) ?? null,
        typeCode: r.typeCode,
        typeLabels: types.get(r.typeCode)?.labels ?? {},
        fromDate: dateToDay(r.fromDate),
        toDate: dateToDay(r.toDate),
        fromHalf: r.fromHalf as LeaveRequestRow['fromHalf'],
        toHalf: r.toHalf as LeaveRequestRow['toHalf'],
        days: Number(r.days),
        status: r.status,
        statusLabels: st.get(r.status) ?? {},
        reason: r.reason,
        documentFileId: r.documentFileId,
        approvalRequestId: r.approvalRequestId,
        decidedBy: r.decidedBy,
        decidedByName: r.decidedBy ? (name.get(r.decidedBy) ?? null) : null,
        decidedAt: iso(r.decidedAt),
        decisionComment: r.decisionComment,
        // pending days are already held: approving does not lower `available` again
        balance: { available, afterApproval: available, ...expectedAnswer(balances[i]!, [first]) },
        impact: {
          plannedVisits: mine.length
            ? mine.reduce((a, e) => a + e.affectedCount, 0)
            : r.status === 'PENDING'
              ? (planned.get(r.id) ?? 0)
              : 0,
          replanningEventId: mine[0]?.id ?? null,
        },
        actions: via
          ? [
              { action: 'APPROVE' as const, via, reasonRequired: false },
              { action: 'REJECT' as const, via, reasonRequired: true },
            ]
          : [],
        version: r.version,
        createdAt: r.createdAt.toISOString(),
      });
    }
    return out;
  }
}
