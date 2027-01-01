import { applyFlagChange } from '../common/flag-set.js';
import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, startOfDayIn, todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service.js';
import {
  AttendanceCorrectionCreate,
  type AttendanceCorrectionRow,
  CorrectionCancelRequest,
  CorrectionDecisionRequest,
  CorrectionListQuery,
} from '../contracts/attendance.js';
import { FilesService } from '../files/files.service.js';
import type { AttendanceCorrection } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, type Visible, visibleAs } from '../rbac/scope.service.js';
import { SyncHandlerRegistry } from '../sync/sync-handlers.js';
import { conflictWith, reject } from '../sync/sync-outcome.js';
import { AttendanceContext } from './attendance-context.js';

type Labels = Record<string, string>;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
type In<T extends z.ZodType> = z.output<T>;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const stale = (current: number) =>
  new AppError('CONFLICT', 'The correction was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
const notFound = () => new AppError('NOT_FOUND', 'Correction not found');
type Actor = { tenantId: string; userId: string };

/**
 * Attendance corrections (PHASE9_CONTRACT §3.4): requested online (web / phone) or offline (sync entity
 * `attendance_correction`), routed by the approval engine (core entity `attendance_correction`, seed rule one level
 * up); without a rule a holder of att.correction.approve in scope decides. Approval rewrites the day, logs
 * CORRECTION_APPLIED, recomputes the status and flags CORRECTED.
 */
@Injectable()
export class AttendanceCorrectionsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly ctx: AttendanceContext,
    private readonly approvals: ApprovalsService,
    private readonly scope: ScopeService,
    private readonly registry: SyncHandlerRegistry,
    @Optional() private readonly files?: FilesService,
  ) {}

  onModuleInit(): void {
    this.approvals.registerCore('attendance_correction', {
      decided: (tx, req, outcome, actor, comment) =>
        this.engineDecided(tx, req.tenantId, req.recordId, outcome, actor, comment),
    });
    this.registry.register('attendance_correction', {
      get: async (tx, id) => {
        const r = await tx.attendanceCorrection.findUnique({ where: { id } });
        return r ? { ...(await this.views(tx, [r]))[0]!, deletedAt: null } : null;
      },
      apply: async (tx, c) => {
        const actor = { tenantId: c.actor.tenantId, userId: c.actor.userId };
        try {
          if (c.op.op === 'CREATE') {
            const p = AttendanceCorrectionCreate.safeParse({ ...obj(c.op.payload), id: c.op.entityId });
            if (!p.success) {
              const i = p.error.issues[0];
              throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
            }
            if (await tx.attendanceCorrection.findUnique({ where: { id: c.op.entityId } }))
              throw reject('DUPLICATE', 'Record already exists');
            return { ...(await this.createIn(tx, actor, p.data, c.now)), deletedAt: null };
          }
          if (c.op.op === 'ACTION' && c.op.action === 'cancel') {
            const row = await tx.attendanceCorrection.findUnique({ where: { id: c.op.entityId } });
            if (!row) throw reject('NOT_FOUND', 'Record not found');
            if (row.userId !== actor.userId) throw reject('SCOPE_VIOLATION', 'Record is outside your scope');
            if (c.op.baseVersion !== row.version) throw conflictWith(row.version, (await this.views(tx, [row]))[0]);
            return { ...(await this.cancelIn(tx, actor, row, null)), deletedAt: null };
          }
          throw reject('FORBIDDEN', `${c.op.op} is not supported for attendance corrections`);
        } catch (e) {
          if (e instanceof AppError && e.code !== 'INTERNAL_ERROR') {
            const d = e.details;
            throw reject(e.code, e.message, Array.isArray(d) ? { issues: d as Record<string, unknown>[] } : obj(d));
          }
          throw e;
        }
      },
    });
  }

  // ───────────────────────────── create ─────────────────────────────

  async create(auth: AuthContext, input: In<typeof AttendanceCorrectionCreate> & { userId?: string }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (input.id && (await tx.attendanceCorrection.findUnique({ where: { id: input.id } })))
        throw new AppError('CONFLICT', 'This correction already exists', { reason: 'DUPLICATE' });
      const subject = input.userId && input.userId !== auth.userId ? input.userId : undefined;
      // on behalf (review UI H5): the person must be in my att.correction.approve scope
      if (subject && !(await this.scope.isVisible(tx, this.scope.visible(auth, PERM.attCorrectionApprove), subject)))
        throw new AppError('NOT_FOUND', 'Employee not found');
      try {
        return await this.createIn(tx, auth, input, new Date(), subject);
      } catch (e) {
        if (isUniqueViolation(e))
          throw new AppError('CONFLICT', 'A correction for this day is already waiting', {
            reason: 'CORRECTION_PENDING',
          });
        throw e;
      }
    });
  }

  /**
   * A day the catch-up closed late (§2.6, B3e): the person could not correct it while it had no row, so the window counts
   * from the day the row was written.
   */
  private async caughtUpSince(tx: Tx, userId: string, date: IsoDay, oldest: IsoDay, tz: string): Promise<boolean> {
    const [e] = await tx.$queryRaw<{ at: Date }[]>`
      SELECT at FROM attendance_events
       WHERE user_id = ${userId}::uuid AND date = ${date}::date AND kind = 'DAY_CLOSED' AND data ->> 'catchUp' = 'true'
       ORDER BY at DESC LIMIT 1`;
    return !!e && todayIn(tz, e.at) >= oldest;
  }

  async createIn(
    tx: Tx,
    actor: Actor,
    input: In<typeof AttendanceCorrectionCreate>,
    now: Date,
    onBehalfOf?: string,
  ): Promise<AttendanceCorrectionRow> {
    // the person whose attendance is corrected (the actor, or the employee a manager files for)
    const subjectId = onBehalfOf ?? actor.userId;
    const tz = await this.ctx.tz(tx, actor.tenantId);
    const policy = await this.ctx.policyOf(tx, actor.tenantId, subjectId);
    const today = todayIn(tz, now);
    if (input.date > today) throw invalid('This day has not come yet', [{ path: 'date', code: 'FUTURE_DAY' }]);
    const oldest = addDays(today, -policy.correctionWindowDays);
    if (input.date < oldest && !(await this.caughtUpSince(tx, subjectId, input.date, oldest, tz)))
      throw invalid('This day is too old to correct', [
        { path: 'date', code: 'OUTSIDE_WINDOW', params: { days: policy.correctionWindowDays } },
      ]);
    const reason = await tx.$queryRaw<{ metadata: unknown }[]>`
      SELECT v.metadata FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.key = 'attendance_correction_reason' AND l.deleted_at IS NULL AND v.deleted_at IS NULL AND v.active
         AND v.code = ${input.reasonCode}`;
    if (!reason.length)
      throw invalid('Unknown reason', [
        { path: 'reasonCode', code: 'UNKNOWN_VALUE', params: { value: input.reasonCode } },
      ]);
    if (obj(reason[0]!.metadata).remarkRequired === true && !input.remark?.trim())
      throw invalid('Add a remark for this reason', [{ path: 'remark', code: 'REMARK_REQUIRED' }]);
    const masters = await this.ctx.masters(tx);
    const inAt = input.requestedCheckInAt ? new Date(input.requestedCheckInAt) : null;
    const outAt = input.requestedCheckOutAt ? new Date(input.requestedCheckOutAt) : null;
    const need = (cond: boolean, path: string) => {
      if (!cond) throw invalid('Missing value', [{ path, code: 'REQUIRED' }]);
    };
    if (input.kind === 'MISSED_CHECK_IN') need(!!inAt, 'requestedCheckInAt');
    if (input.kind === 'MISSED_CHECK_OUT') need(!!outAt, 'requestedCheckOutAt');
    if (input.kind === 'WRONG_TIME') need(!!inAt || !!outAt, 'requestedCheckInAt');
    if (input.kind === 'WORK_TYPE') need(!!input.workTypeCode, 'workTypeCode');
    if (input.workTypeCode && !masters.workTypes.has(input.workTypeCode))
      throw invalid('Unknown work type', [{ path: 'workTypeCode', code: 'UNKNOWN_VALUE' }]);
    const lo = startOfDayIn(input.date, tz).getTime();
    const hi = startOfDayIn(addDays(input.date, 2), tz).getTime();
    for (const [t, path] of [
      [inAt, 'requestedCheckInAt'],
      [outAt, 'requestedCheckOutAt'],
    ] as const)
      if (t && (t.getTime() < lo || t.getTime() >= hi || t > now))
        throw invalid('The time is outside this day', [{ path, code: 'OUTSIDE_DAY' }]);
    const day = await tx.attendanceDay.findFirst({
      where: { userId: subjectId, date: dayToDate(input.date), deletedAt: null },
    });
    const effIn = inAt ?? day?.checkInAt ?? null;
    if (outAt && effIn && outAt <= effIn)
      throw invalid('Check-out must be after check-in', [{ path: 'requestedCheckOutAt', code: 'BEFORE_CHECK_IN' }]);
    const pending = await tx.attendanceCorrection.findFirst({
      where: { userId: subjectId, date: dayToDate(input.date), status: 'PENDING' },
      select: { id: true },
    });
    if (pending)
      throw new AppError('CONFLICT', 'A correction for this day is already waiting', {
        reason: 'CORRECTION_PENDING',
        correctionId: pending.id,
      });
    const id = input.id ?? randomUUID();
    const evidence = input.evidenceFileIds ?? [];
    if (evidence.length) {
      if (!this.files) throw invalid('Files are not available', [{ path: 'evidenceFileIds', code: 'NOT_ALLOWED' }]);
      await this.files.reference(tx, actor.tenantId, actor.userId, evidence, 'CORRECTION_EVIDENCE', {
        type: 'attendance_correction',
        id,
      });
    }
    let row = await tx.attendanceCorrection.create({
      data: {
        id,
        tenantId: actor.tenantId,
        userId: subjectId,
        date: dayToDate(input.date),
        dayId: day?.id ?? null,
        kind: input.kind,
        requestedCheckInAt: inAt,
        requestedCheckOutAt: outAt,
        requestedWorkTypeCode: input.workTypeCode ?? null,
        original: {
          checkInAt: iso(day?.checkInAt),
          checkOutAt: iso(day?.checkOutAt),
          workTypeCode: day?.workTypeCode ?? null,
          statusCode: day?.statusCode ?? null,
        },
        reasonCode: input.reasonCode,
        remark: input.remark ?? null,
        evidenceFileIds: evidence,
        status: 'PENDING',
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      },
    });
    const wf = await loadPublishedWorkflow(tx, 'attendance_correction');
    const me = await tx.user.findUnique({ where: { id: subjectId }, select: { name: true, reportsToUserId: true } });
    const req = await this.approvals.requestCore(tx, {
      auth: actor,
      entityKey: 'attendance_correction',
      record: {
        id,
        version: 0,
        // plain title: the date comes from `facts.date` (rendered in the organization's format)
        title: me?.name ?? '',
        stateKey: 'PENDING',
        data: {
          userId: subjectId,
          userName: me?.name ?? null,
          ...(onBehalfOf ? { requestedBy: actor.userId } : {}),
          date: input.date,
          periodStart: input.date,
          periodEnd: input.date,
          kind: input.kind,
          reasonCode: input.reasonCode,
          requestedCheckInAt: iso(inAt),
          requestedCheckOutAt: iso(outAt),
          workTypeCode: input.workTypeCode ?? null,
          requested: { checkInAt: iso(inAt), checkOutAt: iso(outAt), workTypeCode: input.workTypeCode ?? null },
          original: row.original,
          remark: input.remark ?? null,
        },
        ownerUserId: subjectId,
        nodeId: null,
        entityVersion: 0,
      },
      workflowKey: 'attendance_correction',
      workflowVersion: wf?.version ?? 1,
      transition: { from: 'PENDING', to: 'APPROVED', action: 'request', labels: {} },
      comment: input.remark ?? null,
    });
    if (req) row = await tx.attendanceCorrection.update({ where: { id }, data: { approvalRequestId: req.requestId } });
    else if (me?.reportsToUserId)
      // no rule routes it: the manager hears about it (the engine notifies its approvers itself)
      await this.outbox.enqueue(tx, {
        tenantId: actor.tenantId,
        aggregateType: 'attendance_correction',
        aggregateId: id,
        eventType: 'notification.requested',
        payload: {
          templateKey: 'attendance.correction_requested',
          recipients: [me.reportsToUserId],
          data: { userId: subjectId, date: input.date },
          link: { route: 'attendance', params: { id } },
        },
      });
    await this.audit.record(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'attendance.correction_requested',
      entity: 'attendance_correction',
      entityId: id,
      after: {
        date: input.date,
        kind: input.kind,
        reasonCode: input.reasonCode,
        approvalRequestId: row.approvalRequestId,
      },
      ...(onBehalfOf ? { metadata: { onBehalfOf } } : {}),
    });
    return (await this.views(tx, [row]))[0]!;
  }

  // ───────────────────────────── decide / cancel ─────────────────────────────

  async decide(auth: AuthContext, id: string, input: In<typeof CorrectionDecisionRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.attCorrectionApprove);
      const row = await this.visibleRow(tx, v, id);
      if (row.status !== 'PENDING')
        throw new AppError('CONFLICT', 'This correction was already decided', {
          reason: 'ALREADY_DECIDED',
          status: row.status,
        });
      if (row.version !== input.version) throw stale(row.version);
      if (row.approvalRequestId)
        throw new AppError('CONFLICT', 'This correction waits in the approvals inbox', {
          reason: 'APPROVAL_PENDING',
          approvalRequestId: row.approvalRequestId,
        });
      if (row.userId === auth.userId || row.createdBy === auth.userId)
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
      await this.notifyDecided(tx, out);
      return (await this.views(tx, [out]))[0]!;
    });
  }

  async cancel(auth: AuthContext, id: string, input: In<typeof CorrectionCancelRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const row = await tx.attendanceCorrection.findUnique({ where: { id } });
      if (!row || row.userId !== auth.userId) throw notFound();
      if (row.version !== input.version) throw stale(row.version);
      return this.cancelIn(tx, auth, row, input.comment ?? null);
    });
  }

  private async cancelIn(tx: Tx, actor: Actor, row: AttendanceCorrection, comment: string | null) {
    if (row.status !== 'PENDING')
      throw new AppError('CONFLICT', 'This correction was already decided', {
        reason: 'ALREADY_DECIDED',
        status: row.status,
      });
    if (row.approvalRequestId) await this.approvals.cancelCore(tx, row.approvalRequestId, actor.userId, comment);
    const fresh = await tx.attendanceCorrection.findUniqueOrThrow({ where: { id: row.id } });
    const out = fresh.status === 'PENDING' ? await this.finish(tx, fresh, 'CANCELLED', actor.userId, comment) : fresh;
    return (await this.views(tx, [out]))[0]!;
  }

  private async engineDecided(
    tx: Tx,
    tenantId: string,
    id: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const row = await tx.attendanceCorrection.findUnique({ where: { id } });
    if (!row || row.status !== 'PENDING') return;
    // RETURNED: a correction has nothing to edit — it ends like a rejection (the employee raises a new one)
    await this.finish(
      tx,
      row,
      outcome === 'APPROVED' ? 'APPROVED' : outcome === 'CANCELLED' ? 'CANCELLED' : 'REJECTED',
      actor,
      comment,
    );
    void tenantId;
  }

  /** Final state; APPROVED applies the correction to the day (one transaction). */
  private async finish(
    tx: Tx,
    row: AttendanceCorrection,
    status: 'APPROVED' | 'REJECTED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<AttendanceCorrection> {
    const n = await tx.attendanceCorrection.updateMany({
      where: { id: row.id, version: row.version, status: 'PENDING' },
      data: {
        status,
        decidedBy: actor,
        decidedAt: new Date(),
        decisionComment: comment,
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    if (n.count !== 1) throw stale(row.version);
    let dayId = row.dayId;
    if (status === 'APPROVED') dayId = await this.apply(tx, row, actor);
    const out = await tx.attendanceCorrection.update({ where: { id: row.id }, data: { dayId } });
    await this.audit.record(tx, {
      tenantId: row.tenantId,
      actorUserId: actor,
      action: `attendance.correction_${status.toLowerCase()}`,
      entity: 'attendance_correction',
      entityId: row.id,
      before: { status: row.status },
      after: { status, comment, dayId },
    });
    return out;
  }

  private async apply(tx: Tx, c: AttendanceCorrection, actor: string | null): Promise<string> {
    const day = dateToDay(c.date);
    // review re-check S3: the day lock first — a check-in replacing a placeholder or a leave decision of the same day
    // has committed (or waits), so the row read below is the live one and stays it
    await this.ctx.lockDay(tx, c.userId, day);
    const tz = await this.ctx.tz(tx, c.tenantId);
    const policy = await this.ctx.policyOf(tx, c.tenantId, c.userId);
    const masters = await this.ctx.masters(tx);
    const cls = (await this.ctx.classify(tx, day, [c.userId])).get(c.userId);
    const now = new Date();
    let row = await this.ctx.liveDay(tx, c.userId, day);
    const patch: Prisma.AttendanceDayUpdateInput = {};
    if (c.requestedCheckInAt) patch.checkInAt = c.requestedCheckInAt;
    if (c.requestedCheckOutAt) patch.checkOutAt = c.requestedCheckOutAt;
    if (c.requestedWorkTypeCode) patch.workTypeCode = c.requestedWorkTypeCode;
    const presentCode = masters.codeOfKind.get('PRESENT') ?? 'PRESENT';
    if (!row) {
      row = await tx.attendanceDay.create({
        data: {
          id: randomUUID(),
          tenantId: c.tenantId,
          userId: c.userId,
          date: c.date,
          checkInAt: c.requestedCheckInAt,
          checkOutAt: c.requestedCheckOutAt,
          workTypeCode: c.requestedWorkTypeCode,
          source: 'CORRECTION',
          flags: ['CORRECTED'],
          ...(c.kind === 'MARK_PRESENT' && !c.requestedCheckInAt
            ? { statusCode: presentCode, statusCodes: [presentCode] }
            : {}),
          createdBy: actor,
          updatedBy: actor,
          createdAt: now,
          updatedAt: now,
        },
      });
    } else {
      if (c.kind === 'MARK_PRESENT' && !row.checkInAt && !c.requestedCheckInAt)
        Object.assign(patch, { source: 'CORRECTION', statusCode: presentCode, statusCodes: [presentCode] });
      row = await tx.attendanceDay.update({
        where: { id: row.id },
        data: { ...patch, version: { increment: 1 }, updatedBy: actor, updatedAt: now },
      });
      // P10-BF65: CORRECTED added to the current list (never the whole list written back)
      const flags = await applyFlagChange(tx, 'attendance_days', row.id, { add: ['CORRECTED'], remove: [] });
      if (flags) row = { ...row, flags };
    }
    const closed = row.checkOutAt !== null || day < todayIn(tz);
    const done = await this.ctx.recompute(tx, row, { tz, policy, masters, cls, closed, now });
    await this.ctx.event(tx, {
      tenantId: c.tenantId,
      day: done,
      kind: 'CORRECTION_APPLIED',
      at: now,
      source: 'CORRECTION',
      actorUserId: actor,
      data: {
        correctionId: c.id,
        kind: c.kind,
        checkInAt: iso(done.checkInAt),
        checkOutAt: iso(done.checkOutAt),
        statusCode: done.statusCode,
      },
    });
    await this.audit.record(tx, {
      tenantId: c.tenantId,
      actorUserId: actor,
      action: 'attendance.corrected',
      entity: 'attendance',
      entityId: done.id,
      before: c.original,
      after: { checkInAt: iso(done.checkInAt), checkOutAt: iso(done.checkOutAt), statusCode: done.statusCode },
      metadata: { correctionId: c.id },
    });
    return done.id;
  }

  private async notifyDecided(tx: Tx, c: AttendanceCorrection) {
    await this.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'attendance_correction',
      aggregateId: c.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: 'attendance.correction_decided',
        recipients: [c.userId],
        data: { date: dateToDay(c.date), status: c.status, workflowKey: 'attendance_correction' },
        // simulator round 3: the link opens the corrected day (the correction's id stays as a param)
        link: { route: 'attendance', params: { date: dateToDay(c.date), id: c.id } },
      },
    });
  }

  // ───────────────────────────── reads ─────────────────────────────

  private async visibleRow(tx: Tx, v: Visible, id: string) {
    const row = await tx.attendanceCorrection.findUnique({ where: { id } });
    if (!row || !(await this.scope.isVisible(tx, v, row.userId))) throw notFound();
    return row;
  }

  /** `ownOnly`: the caller holds no team permission, so only the person's own requests whatever the scope says. */
  async list(auth: AuthContext, q: In<typeof CorrectionListQuery>, ownOnly: boolean) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = ownOnly
        ? visibleAs('OWN', auth.userId)
        : this.scope.visible(auth, [PERM.attCorrectionApprove, PERM.attendanceView], 'any');
      const where = Prisma.sql`WHERE ${this.scope.sql(v, Prisma.sql`c.user_id`)}
        ${q.status ? Prisma.sql`AND c.status = ${q.status}` : Prisma.empty}
        ${q.userId ? Prisma.sql`AND c.user_id = ${q.userId}::uuid` : Prisma.empty}
        ${q.from ? Prisma.sql`AND c.date >= ${q.from}::date` : Prisma.empty}
        ${q.to ? Prisma.sql`AND c.date <= ${q.to}::date` : Prisma.empty}`;
      const [{ n }] = (await tx.$queryRaw<
        { n: bigint }[]
      >`SELECT count(*) AS n FROM attendance_corrections c ${where}`) as [{ n: bigint }];
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id::text FROM attendance_corrections c ${where}
         ORDER BY c.created_at DESC, c.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const rows = await tx.attendanceCorrection.findMany({
        where: { id: { in: ids.map((i) => i.id) } },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      });
      return paged(await this.views(tx, rows), q.page, q.pageSize, Number(n));
    });
  }

  async mine(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.attendanceCorrection.findMany({
        where: { userId: auth.userId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return this.views(tx, rows);
    });
  }

  async ofDay(tx: Tx, userId: string, day: IsoDay) {
    const rows = await tx.attendanceCorrection.findMany({
      where: { userId, date: dayToDate(day) },
      orderBy: { createdAt: 'desc' },
    });
    return this.views(tx, rows);
  }

  async views(tx: Tx, rows: AttendanceCorrection[]): Promise<AttendanceCorrectionRow[]> {
    if (!rows.length) return [];
    const users = await tx.user.findMany({
      where: {
        id: {
          in: [...new Set(rows.flatMap((r) => [r.userId, r.decidedBy, r.createdBy].filter((x): x is string => !!x)))],
        },
      },
      select: { id: true, name: true },
    });
    const name = new Map(users.map((u) => [u.id, u.name]));
    const wf = await loadPublishedWorkflow(tx, 'attendance_correction');
    const st = new Map((wf?.definition.states ?? []).map((s) => [s.code, s.labels as Labels]));
    const reasons = await tx.$queryRaw<{ code: string; labels: unknown }[]>`
      SELECT v.code, v.labels FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.key = 'attendance_correction_reason' AND l.deleted_at IS NULL AND v.deleted_at IS NULL`;
    const rl = new Map(reasons.map((r) => [r.code, obj(r.labels) as Labels]));
    return rows.map((r) => {
      const o = obj(r.original);
      return {
        id: r.id,
        userId: r.userId,
        userName: name.get(r.userId) ?? null,
        date: dateToDay(r.date),
        dayId: r.dayId,
        kind: r.kind as AttendanceCorrectionRow['kind'],
        requested: {
          checkInAt: iso(r.requestedCheckInAt),
          checkOutAt: iso(r.requestedCheckOutAt),
          workTypeCode: r.requestedWorkTypeCode,
        },
        original: {
          checkInAt: (o.checkInAt as string | null) ?? null,
          checkOutAt: (o.checkOutAt as string | null) ?? null,
          workTypeCode: (o.workTypeCode as string | null) ?? null,
          statusCode: (o.statusCode as string | null) ?? null,
        },
        reasonCode: r.reasonCode,
        reasonLabels: rl.get(r.reasonCode) ?? {},
        remark: r.remark,
        evidenceFileIds: r.evidenceFileIds,
        status: r.status,
        statusLabels: st.get(r.status) ?? {},
        approvalRequestId: r.approvalRequestId,
        requestedBy: r.createdBy ?? r.userId,
        requestedByName: name.get(r.createdBy ?? r.userId) ?? null,
        decidedBy: r.decidedBy,
        decidedByName: r.decidedBy ? (name.get(r.decidedBy) ?? null) : null,
        decidedAt: iso(r.decidedAt),
        decisionComment: r.decisionComment,
        version: r.version,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }
}
