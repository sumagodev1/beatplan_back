import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, startOfDayIn, todayIn, type IsoDay } from '../common/dates.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { AttendanceActionPayload, AttendanceCreatePayload, AttendanceUpdatePayload } from '../contracts/records.js';
import { FilesService } from '../files/files.service.js';
import type { AttendanceDay } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { FieldMaintenanceJob } from '../jobs/field-jobs.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { SyncHandlerRegistry } from '../sync/sync-handlers.js';
import { blocked, conflictWith, reject } from '../sync/sync-outcome.js';
import type { SyncHandlerContext } from '../sync/sync.types.js';
import { AppError } from '../common/errors/app-error.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import type { AreaGeometry } from '../geo/geo.js';
import {
  AttendanceContext,
  ATTENDANCE_MODULE,
  type AttMasters,
  type AttPolicy,
  type DayClass,
} from './attendance-context.js';
import {
  geofenceCheck,
  localInstant,
  recordedTime,
  type GeofenceAnchor,
  type GeofenceResult,
} from './attendance-rules.js';

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Attendance (PHASE9_CONTRACT §3): the sync handler of entity `attendance` (check-in / out / breaks with geofence,
 * selfie, mock, accuracy, skew rules; status computed by the server), the auto check-out and day-close job steps, and
 * the phone's online reads (today, day summary, history).
 */
/** In-transaction listener of a check-in (leave module: a late check-in cancels the NO_CHECK_IN replanning). */
export type CheckInListener = (
  tx: Tx,
  e: { tenantId: string; userId: string; date: IsoDay; actorId: string },
) => Promise<void>;

@Injectable()
export class AttendanceService implements OnModuleInit {
  private readonly checkInListeners: CheckInListener[] = [];
  onCheckIn(l: CheckInListener): void {
    this.checkInListeners.push(l);
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly ctx: AttendanceContext,
    private readonly registry: SyncHandlerRegistry,
    private readonly field: FieldMaintenanceJob,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'SYNC_OFFLINE_THRESHOLD_SECONDS'>,
    private readonly scope: ScopeService,
    @Optional() private readonly files?: FilesService,
  ) {}

  onModuleInit(): void {
    // Files (§1): a selfie follows its attendance day; correction evidence follows the correction.
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    this.files?.parents.register({
      type: 'attendance_day',
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT a.id::text FROM attendance_days a WHERE a.id = ANY(${list}::uuid[])
               AND (a.user_id = ${auth.userId}::uuid
                 OR ${this.scope.sql(this.scope.visible(auth, PERM.attendanceView), Prisma.sql`a.user_id`)})`,
        ),
      canAttach: async (tx, auth, id) =>
        !!(await tx.attendanceDay.findFirst({ where: { id, userId: auth.userId }, select: { id: true } })),
      onReady: async (tx, id) => {
        const d = await tx.attendanceDay.findUnique({ where: { id } });
        if (
          d?.flags.includes('EVIDENCE_PENDING_UPLOAD') &&
          !(await this.files!.parentPending(tx, 'attendance_day', id))
        )
          await tx.attendanceDay.update({
            where: { id },
            data: {
              flags: d.flags.filter((f) => f !== 'EVIDENCE_PENDING_UPLOAD'),
              version: { increment: 1 },
              updatedAt: new Date(),
            },
          });
      },
      onMissing: async (tx, id) => {
        const d = await tx.attendanceDay.findUnique({ where: { id } });
        if (d && !d.flags.includes('EVIDENCE_MISSING'))
          await tx.attendanceDay.update({
            where: { id },
            data: {
              flags: [...d.flags.filter((f) => f !== 'EVIDENCE_PENDING_UPLOAD'), 'EVIDENCE_MISSING'],
              version: { increment: 1 },
              updatedAt: new Date(),
            },
          });
      },
    });
    this.files?.parents.register({
      type: 'attendance_correction',
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT c.id::text FROM attendance_corrections c WHERE c.id = ANY(${list}::uuid[])
               AND (c.user_id = ${auth.userId}::uuid
                 OR ${this.scope.sql(
                   this.scope.visible(auth, [PERM.attCorrectionApprove, PERM.attendanceView], 'any'),
                   Prisma.sql`c.user_id`,
                 )})`,
        ),
      canAttach: async (tx, auth, id) =>
        !!(await tx.attendanceCorrection.findFirst({ where: { id, userId: auth.userId }, select: { id: true } })),
    });
    this.registry.register('attendance', {
      get: async (tx, id) => {
        const a = await tx.attendanceDay.findUnique({ where: { id } });
        return a ? this.ctx.view(a, await this.ctx.masters(tx)) : null;
      },
      apply: (tx, c) => this.applySync(tx, c),
    });
    this.field.addStep({
      key: 'autoCheckout',
      order: 10,
      modules: [ATTENDANCE_MODULE],
      everyMinutes: 15,
      run: async (tx, tenantId, _day, _hhmm, now) => ({ autoCheckedOut: await this.autoCheckout(tx, tenantId, now) }),
    });
    this.field.addStep({
      key: 'dayClose',
      order: 20,
      modules: [ATTENDANCE_MODULE],
      everyMinutes: 60,
      run: async (tx, tenantId, day, hhmm, now) => ({ daysClosed: await this.dayClose(tx, tenantId, day, hhmm, now) }),
    });
  }

  // ───────────────────────────── sync handler ─────────────────────────────

  private payload<S extends z.ZodType>(schema: S, payload: unknown): z.output<S> {
    const r = schema.safeParse(payload);
    if (!r.success) {
      const i = r.error.issues[0];
      throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
    }
    return r.data;
  }

  private async applySync(tx: Tx, c: SyncHandlerContext) {
    const { op, now, actor } = c;
    const tz = await this.ctx.tz(tx, actor.tenantId);
    const policy = await this.ctx.policyOf(tx, actor.tenantId, actor.userId);
    const masters = await this.ctx.masters(tx);
    const clientTime = new Date(op.clientTime);
    const offlineMs = now.getTime() - clientTime.getTime();
    const threshold = this.config.SYNC_OFFLINE_THRESHOLD_SECONDS * 1000;
    if (!policy.offlineAllowed && offlineMs > threshold)
      throw blocked('Offline attendance is not allowed by your organization policy', { reason: 'OFFLINE_NOT_ALLOWED' });
    const base = { tz, policy, masters, threshold };
    if (op.op === 'CREATE') return this.checkIn(tx, c, base);
    const row = await tx.attendanceDay.findUnique({ where: { id: op.entityId } });
    if (!row || row.deletedAt) throw reject('NOT_FOUND', 'Record not found');
    if (row.userId !== actor.userId) throw reject('SCOPE_VIOLATION', 'Record is outside your scope');
    if (op.baseVersion !== row.version) throw conflictWith(row.version, this.client(row, masters));
    if (op.op === 'UPDATE') return this.checkOut(tx, c, row, base);
    if (op.op === 'ACTION') return this.breakAction(tx, c, row, base);
    throw reject('FORBIDDEN', `${op.op} is not supported for attendance`);
  }

  private client(a: AttendanceDay, m: AttMasters) {
    const { userId: _u, deletedAt: _d, ...rest } = this.ctx.view(a, m);
    return rest;
  }

  private evidenceFlags(p: { isMock?: boolean | null; accuracyM?: number | null }, policy: AttPolicy): string[] {
    const flags: string[] = [];
    if (p.isMock) {
      if (policy.mockLocationAction === 'BLOCK')
        throw blocked('Mock locations are not allowed', { reason: 'MOCK_LOCATION' });
      flags.push('MOCK_LOCATION');
    }
    if (p.accuracyM != null && p.accuracyM > policy.accuracyThresholdM) flags.push('LOW_ACCURACY');
    return flags;
  }

  private async checkIn(
    tx: Tx,
    c: SyncHandlerContext,
    b: { tz: string; policy: AttPolicy; masters: AttMasters; threshold: number },
  ) {
    const { op, now, actor } = c;
    const p = this.payload(AttendanceCreatePayload, op.payload);
    if (p.date > todayIn(b.tz, now)) throw reject('VALIDATION_FAILED', 'payload.date: cannot be in the future');
    if (await tx.attendanceDay.findUnique({ where: { id: op.entityId } }))
      throw reject('DUPLICATE', 'Record already exists');
    const open = await tx.attendanceDay.findFirst({
      where: {
        userId: actor.userId,
        checkInAt: { not: null },
        checkOutAt: null,
        deletedAt: null,
        date: { lt: dayToDate(p.date) },
      },
      orderBy: { date: 'desc' },
    });
    if (open)
      throw reject('CONFLICT', 'Check out of your earlier day first', {
        reason: 'OPEN_DAY_EXISTS',
        dayId: open.id,
        date: dateToDay(open.date),
      });
    const existing = await tx.attendanceDay.findFirst({
      where: { userId: actor.userId, date: dayToDate(p.date), deletedAt: null },
    });
    const removedPunch =
      !existing &&
      (await tx.attendanceDay.findFirst({
        where: { userId: actor.userId, date: dayToDate(p.date), deletedAt: { not: null }, checkInAt: { not: null } },
        select: { id: true },
      }));
    if (removedPunch || (existing && (existing.checkInAt || existing.source === 'CORRECTION')))
      throw reject('DUPLICATE', 'Attendance already marked for this date');
    if (p.workTypeCode && !b.masters.workTypes.has(p.workTypeCode))
      throw reject('VALIDATION_FAILED', `payload.workTypeCode: unknown value "${p.workTypeCode}"`);
    const flags = this.evidenceFlags(p, b.policy);
    const prev = await tx.attendanceDay.findFirst({
      where: { userId: actor.userId, checkOutAt: { not: null }, deletedAt: null, date: { lt: dayToDate(p.date) } },
      orderBy: { checkOutAt: 'desc' },
      select: { checkOutAt: true },
    });
    const t = recordedTime({
      clientTime: new Date(op.clientTime),
      now,
      skewMs: c.skewMs,
      toleranceMin: b.policy.clockSkewToleranceMin,
      offlineThresholdMs: b.threshold,
      previous: prev?.checkOutAt ?? null,
    });
    flags.push(...t.flags);
    const cls = (await this.ctx.classify(tx, p.date, [actor.userId])).get(actor.userId);
    const lat = p.checkInLat ?? null;
    const lng = p.checkInLng ?? null;
    let geo: GeofenceResult = {
      result: 'SKIPPED',
      anchor: null,
      geofenceId: null,
      customerId: null,
      distanceM: null,
      radiusM: null,
    };
    if (b.policy.geofenceRequired) {
      const wt = p.workTypeCode ? b.masters.workTypes.get(p.workTypeCode) : undefined;
      const kind = wt?.geofenceAnchor ?? b.policy.geofenceAnchor;
      const anchors = await this.anchors(tx, actor.userId, p.date, kind, b.policy.geofenceRadiusM, cls);
      geo = geofenceCheck(lat != null && lng != null ? { lat, lng } : null, anchors, kind);
      if (geo.result === 'OUTSIDE') {
        if (b.policy.outsideGeofenceAction === 'BLOCK')
          throw blocked('You are outside the check-in area', {
            reason: 'OUTSIDE_GEOFENCE',
            distanceM: geo.distanceM ?? undefined,
            radiusM: geo.radiusM ?? undefined,
          });
        flags.push('OUTSIDE_GEOFENCE');
      }
    }
    let selfiePending = false;
    if (p.selfieFileId) {
      if (!this.files) throw reject('VALIDATION_FAILED', 'payload.selfieFileId: files are not available');
      try {
        const r = await this.files.reference(tx, actor.tenantId, actor.userId, [p.selfieFileId], 'ATTENDANCE_SELFIE', {
          type: 'attendance_day',
          id: op.entityId,
        });
        selfiePending = r.pending;
      } catch (e) {
        if (e instanceof AppError) throw reject(e.code, e.message, obj(e.details));
        throw e;
      }
      if (selfiePending) flags.push('EVIDENCE_PENDING_UPLOAD');
    } else if (b.policy.selfieRequired) {
      if (b.policy.selfieMissingAction === 'BLOCK')
        throw reject('EVIDENCE_REQUIRED', 'Take a selfie to check in', { missing: ['selfie'] });
      flags.push('SELFIE_MISSING');
    }
    // A placeholder of the day close (ABSENT / WEEKLY_OFF / HOLIDAY without a check-in) or approved leave is replaced
    // by the phone's record (its id is the phone's entity id); its events stay in the log (user + date).
    // soft delete: the phone's attendance pull gets a tombstone for the placeholder (one live row per user + date)
    if (existing)
      await tx.attendanceDay.update({
        where: { id: existing.id },
        data: { deletedAt: now, version: { increment: 1 }, updatedAt: now, updatedBy: actor.userId },
      });
    const row = await tx.attendanceDay.create({
      data: {
        id: op.entityId,
        tenantId: actor.tenantId,
        userId: actor.userId,
        date: dayToDate(p.date),
        checkInAt: t.at,
        checkInLat: lat,
        checkInLng: lng,
        checkInAccuracyM: p.accuracyM ?? null,
        checkInGeofence: geo,
        workTypeCode: p.workTypeCode ?? null,
        selfieFileId: p.selfieFileId ?? null,
        clientCheckInAt: new Date(op.clientTime),
        note: p.note ?? null,
        source: 'SYNC',
        leaveTypeCode: existing?.leaveTypeCode ?? null,
        flags: [...new Set(flags)],
        version: 1,
        createdBy: actor.userId,
        updatedBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      },
    });
    const done = await this.ctx.recompute(tx, row, {
      tz: b.tz,
      policy: b.policy,
      masters: b.masters,
      cls,
      closed: false,
      now,
    });
    await this.ctx.event(tx, {
      tenantId: actor.tenantId,
      day: done,
      kind: 'CHECK_IN',
      at: t.at,
      clientAt: new Date(op.clientTime),
      lat,
      lng,
      accuracyM: p.accuracyM ?? null,
      geofence: geo,
      source: 'SYNC',
      actorUserId: actor.userId,
      operationId: op.operationId,
      data: { flags: done.flags, ...(existing ? { replaced: existing.id } : {}) },
    });
    await this.written(tx, actor, op, 'attendance.check_in', null, done, b.masters);
    if (done.lateMinutes && done.lateMinutes > 0) await this.notifyLate(tx, actor.tenantId, done);
    for (const l of this.checkInListeners)
      await l(tx, { tenantId: actor.tenantId, userId: actor.userId, date: p.date, actorId: actor.userId });
    return this.ctx.view(done, b.masters, cls?.shift?.code ?? null);
  }

  private async checkOut(
    tx: Tx,
    c: SyncHandlerContext,
    row: AttendanceDay,
    b: { tz: string; policy: AttPolicy; masters: AttMasters; threshold: number },
  ) {
    const { op, now, actor } = c;
    const p = this.payload(AttendanceUpdatePayload, op.payload);
    if (!p.checkOut) throw reject('VALIDATION_FAILED', 'payload.checkOut: must be true');
    if (!row.checkInAt) throw reject('INVALID_TRANSITION', 'Not checked in');
    if (row.checkOutAt) throw reject('INVALID_TRANSITION', 'Already checked out');
    const flags = this.evidenceFlags(p, b.policy);
    const t = recordedTime({
      clientTime: new Date(op.clientTime),
      now,
      skewMs: c.skewMs,
      toleranceMin: b.policy.clockSkewToleranceMin,
      offlineThresholdMs: b.threshold,
      previous: row.onBreakSince ?? row.checkInAt,
    });
    flags.push(...t.flags);
    const day = dateToDay(row.date);
    const cls = (await this.ctx.classify(tx, day, [actor.userId])).get(actor.userId);
    const lat = p.checkOutLat ?? null;
    const lng = p.checkOutLng ?? null;
    let geo: GeofenceResult | null = null;
    if (b.policy.geofenceRequired) {
      const kind =
        (row.workTypeCode ? b.masters.workTypes.get(row.workTypeCode)?.geofenceAnchor : null) ??
        b.policy.geofenceAnchor;
      const anchors = await this.anchors(tx, actor.userId, day, kind, b.policy.geofenceRadiusM, cls);
      geo = geofenceCheck(lat != null && lng != null ? { lat, lng } : null, anchors, kind);
    }
    const breakAdd = row.onBreakSince
      ? Math.max(0, Math.floor((t.at.getTime() - row.onBreakSince.getTime()) / 60_000))
      : 0;
    const n = await tx.attendanceDay.updateMany({
      where: { id: row.id, version: row.version },
      data: {
        checkOutAt: t.at,
        checkOutLat: lat,
        checkOutLng: lng,
        checkOutAccuracyM: p.accuracyM ?? null,
        checkOutGeofence: (geo ?? Prisma.DbNull) as Prisma.InputJsonValue,
        clientCheckOutAt: new Date(op.clientTime),
        breakMinutes: row.breakMinutes + breakAdd,
        onBreakSince: null,
        ...(p.note ? { note: p.note } : {}),
        flags: [...new Set([...row.flags, ...flags])],
        version: { increment: 1 },
        updatedBy: actor.userId,
        updatedAt: now,
      },
    });
    if (n.count !== 1) {
      const fresh = await tx.attendanceDay.findUnique({ where: { id: row.id } });
      throw conflictWith(fresh?.version, fresh ? this.client(fresh, b.masters) : undefined);
    }
    const updated = await tx.attendanceDay.findUniqueOrThrow({ where: { id: row.id } });
    const done = await this.ctx.recompute(tx, updated, {
      tz: b.tz,
      policy: b.policy,
      masters: b.masters,
      cls,
      closed: false,
      now,
    });
    await this.ctx.event(tx, {
      tenantId: actor.tenantId,
      day: done,
      kind: 'CHECK_OUT',
      at: t.at,
      clientAt: new Date(op.clientTime),
      lat,
      lng,
      accuracyM: p.accuracyM ?? null,
      geofence: geo,
      source: 'SYNC',
      actorUserId: actor.userId,
      operationId: op.operationId,
      data: { flags },
    });
    await this.written(tx, actor, op, 'attendance.check_out', row, done, b.masters);
    return this.ctx.view(done, b.masters, cls?.shift?.code ?? null);
  }

  private async breakAction(
    tx: Tx,
    c: SyncHandlerContext,
    row: AttendanceDay,
    b: { tz: string; policy: AttPolicy; masters: AttMasters; threshold: number },
  ) {
    const { op, now, actor } = c;
    if (op.action !== 'break_start' && op.action !== 'break_end')
      throw reject('INVALID_TRANSITION', `Unknown attendance action ${op.action ?? ''}`);
    if (!b.policy.trackBreaks)
      throw reject('VALIDATION_FAILED', 'Breaks are not tracked by your organization', {
        issues: [{ path: 'action', code: 'NOT_ALLOWED' }],
      });
    const p = this.payload(AttendanceActionPayload, op.payload);
    if (!row.checkInAt || row.checkOutAt) throw reject('INVALID_TRANSITION', 'Not checked in');
    const start = op.action === 'break_start';
    if (start === !!row.onBreakSince)
      throw reject('INVALID_TRANSITION', start ? 'Already on a break' : 'Not on a break');
    const t = recordedTime({
      clientTime: new Date(op.clientTime),
      now,
      skewMs: c.skewMs,
      toleranceMin: b.policy.clockSkewToleranceMin,
      offlineThresholdMs: b.threshold,
      previous: row.onBreakSince ?? row.checkInAt,
    });
    const add =
      !start && row.onBreakSince ? Math.max(0, Math.floor((t.at.getTime() - row.onBreakSince.getTime()) / 60_000)) : 0;
    const n = await tx.attendanceDay.updateMany({
      where: { id: row.id, version: row.version },
      data: {
        onBreakSince: start ? t.at : null,
        breakMinutes: row.breakMinutes + add,
        version: { increment: 1 },
        updatedBy: actor.userId,
        updatedAt: now,
      },
    });
    if (n.count !== 1) throw conflictWith(undefined, undefined);
    const done = await tx.attendanceDay.findUniqueOrThrow({ where: { id: row.id } });
    await this.ctx.event(tx, {
      tenantId: actor.tenantId,
      day: done,
      kind: start ? 'BREAK_START' : 'BREAK_END',
      at: t.at,
      clientAt: new Date(op.clientTime),
      lat: p.lat ?? null,
      lng: p.lng ?? null,
      accuracyM: p.accuracyM ?? null,
      source: 'SYNC',
      actorUserId: actor.userId,
      operationId: op.operationId,
    });
    await this.written(tx, actor, op, `attendance.${op.action}`, row, done, b.masters);
    return this.ctx.view(done, b.masters);
  }

  private async written(
    tx: Tx,
    actor: SyncHandlerContext['actor'],
    op: SyncHandlerContext['op'],
    action: string,
    before: AttendanceDay | null,
    after: AttendanceDay,
    m: AttMasters,
  ) {
    const metadata = { operationId: op.operationId, clientTime: op.clientTime, source: 'mobile_sync' };
    await this.audit.record(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action,
      entity: 'attendance',
      entityId: after.id,
      before: before ? this.client(before, m) : undefined,
      after: this.client(after, m),
      metadata,
    });
    await this.outbox.enqueue(tx, {
      tenantId: actor.tenantId,
      aggregateType: 'attendance',
      aggregateId: after.id,
      eventType: action,
      payload: { version: after.version, userId: after.userId, date: dateToDay(after.date), ...metadata },
    });
  }

  private async notifyLate(tx: Tx, tenantId: string, day: AttendanceDay) {
    const u = await tx.user.findUnique({ where: { id: day.userId }, select: { reportsToUserId: true } });
    if (!u?.reportsToUserId) return;
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'attendance',
      aggregateId: day.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: 'attendance.late_check_in',
        recipients: [u.reportsToUserId],
        data: { userId: day.userId, lateMinutes: day.lateMinutes, date: dateToDay(day.date) },
        dedupeKey: `late:${day.id}`,
        link: { route: 'attendance', params: { id: day.id, userId: day.userId, date: dateToDay(day.date) } },
      },
    });
  }

  /** Geofence anchors of an employee on a day (§3.2): OFFICE geofences, or the first planned customer of the day. */
  async anchors(
    tx: Tx,
    userId: string,
    day: IsoDay,
    kind: 'OFFICE' | 'FIRST_CUSTOMER',
    radiusM: number,
    cls?: DayClass,
  ): Promise<GeofenceAnchor[]> {
    if (kind === 'FIRST_CUSTOMER') {
      const [v] = await tx.$queryRaw<{ customer_id: string; name: string; lat: number; lng: number }[]>`
        SELECT c.id::text AS customer_id, c.name, c.lat, c.lng
          FROM visits v JOIN customers c ON c.id = v.customer_id
         WHERE v.user_id = ${userId}::uuid AND v.planned_date = ${day}::date AND v.deleted_at IS NULL
           AND c.lat IS NOT NULL AND c.lng IS NOT NULL
         ORDER BY v.sequence ASC NULLS LAST, v.created_at ASC LIMIT 1`;
      return v
        ? [{ kind, name: v.name, geofenceId: null, customerId: v.customer_id, lat: v.lat, lng: v.lng, radiusM }]
        : [];
    }
    const prof = await tx.employeeProfile.findFirst({ where: { userId }, select: { officeGeofenceId: true } });
    let rows = prof?.officeGeofenceId
      ? await tx.geofence.findMany({ where: { id: prof.officeGeofenceId, active: true, deletedAt: null } })
      : [];
    if (!rows.length) {
      const nodeId = cls?.nodeId ?? null;
      const types = await tx.$queryRaw<{ code: string }[]>`
        SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
         WHERE l.key = 'geofence_type' AND l.deleted_at IS NULL AND v.deleted_at IS NULL AND v.active
           AND (v.metadata->>'attendanceAnchor')::boolean IS TRUE`;
      if (nodeId && types.length) {
        const anc = await tx.hierarchyClosure.findMany({
          where: { descendantId: nodeId },
          select: { ancestorId: true },
        });
        rows = await tx.geofence.findMany({
          where: {
            active: true,
            deletedAt: null,
            typeCode: { in: types.map((t) => t.code) },
            territoryNodeId: { in: anc.map((a) => a.ancestorId) },
          },
        });
      }
    }
    return rows.map((g) => ({
      kind,
      name: g.name,
      geofenceId: g.id,
      customerId: g.customerId,
      lat: g.centerLat ?? (g.minLat + g.maxLat) / 2,
      lng: g.centerLng ?? (g.minLng + g.maxLng) / 2,
      radiusM: g.radiusM ?? radiusM,
      geometry: g.shape === 'POLYGON' ? ((g.geometry as AreaGeometry | null) ?? null) : null,
    }));
  }

  // ───────────────────────────── jobs ─────────────────────────────

  /**
   * Closes open days at `attendance.autoCheckoutTime` (organization clock; an overnight shift: the next day's clock
   * time after the shift end). The check-out time is the policy time; flag AUTO_CHECKOUT; employee + manager notified.
   */
  async autoCheckout(tx: Tx, tenantId: string, now: Date): Promise<number> {
    const tz = await this.ctx.tz(tx, tenantId);
    const open = await tx.attendanceDay.findMany({
      where: { checkInAt: { not: null }, checkOutAt: null, deletedAt: null },
      take: 20_000,
    });
    if (!open.length) return 0;
    const masters = await this.ctx.masters(tx);
    const pol = new Map<string, AttPolicy>();
    let n = 0;
    for (const row of open) {
      const policy = pol.get(row.userId) ?? (await this.ctx.policyOf(tx, tenantId, row.userId));
      pol.set(row.userId, policy);
      const day = dateToDay(row.date);
      let at = localInstant(day, policy.autoCheckoutTime, tz);
      if (row.expectedEnd && row.expectedEnd > at) at = localInstant(addDays(day, 1), policy.autoCheckoutTime, tz);
      if (at <= row.checkInAt!) at = localInstant(addDays(day, 1), policy.autoCheckoutTime, tz);
      if (now < at) continue;
      const breakAdd = row.onBreakSince
        ? Math.max(0, Math.floor((at.getTime() - row.onBreakSince.getTime()) / 60_000))
        : 0;
      const upd = await tx.attendanceDay.updateMany({
        where: { id: row.id, version: row.version, checkOutAt: null },
        data: {
          checkOutAt: at,
          autoCheckedOut: true,
          onBreakSince: null,
          breakMinutes: row.breakMinutes + breakAdd,
          flags: [...new Set([...row.flags, 'AUTO_CHECKOUT'])],
          version: { increment: 1 },
          updatedAt: now,
        },
      });
      if (upd.count !== 1) continue;
      const cls = (await this.ctx.classify(tx, day, [row.userId])).get(row.userId);
      const fresh = await tx.attendanceDay.findUniqueOrThrow({ where: { id: row.id } });
      const done = await this.ctx.recompute(tx, fresh, { tz, policy, masters, cls, closed: true, now });
      await this.ctx.event(tx, { tenantId, day: done, kind: 'AUTO_CHECKOUT', at, source: 'JOB', actorUserId: null });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: null,
        action: 'attendance.auto_checkout',
        entity: 'attendance',
        entityId: row.id,
        after: { checkOutAt: at.toISOString(), statusCode: done.statusCode },
      });
      const u = await tx.user.findUnique({ where: { id: row.userId }, select: { reportsToUserId: true } });
      const time = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(at);
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'attendance',
        aggregateId: row.id,
        eventType: 'notification.requested',
        payload: {
          templateKey: 'attendance.auto_checkout',
          recipients: [row.userId, ...(u?.reportsToUserId ? [u.reportsToUserId] : [])],
          data: { userId: row.userId, date: day, time },
          dedupeKey: `auto_checkout:${row.id}`,
          link: { route: 'attendance', params: { id: row.id, date: day } },
        },
      });
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'attendance',
        aggregateId: row.id,
        eventType: 'attendance.auto_checkout',
        payload: { userId: row.userId, date: day, version: done.version },
      });
      n++;
    }
    return n;
  }

  /**
   * Day close: rows for every active employee with an attendance role and no row on the closed days — HOLIDAY /
   * WEEKLY_OFF (source CALENDAR) or ABSENT (source JOB); existing days get their final status. Closes the previous
   * 3 days, and today once the organization's auto check-out time has passed. Idempotent.
   */
  async dayClose(tx: Tx, tenantId: string, today: IsoDay, hhmm: string, now: Date): Promise<number> {
    const tz = await this.ctx.tz(tx, tenantId);
    const org = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
    const orgAuto = (obj(obj(org.policyDefaults).attendance).autoCheckoutTime as string | undefined) ?? '22:00';
    const days = [addDays(today, -3), addDays(today, -2), addDays(today, -1), ...(hhmm >= orgAuto ? [today] : [])];
    const masters = await this.ctx.masters(tx);
    let n = 0;
    for (const day of days) {
      const people = await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id::text FROM users u
         WHERE u.status = 'ACTIVE' AND u.created_at < ${dayToDate(addDays(day, 1))}
           AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                        WHERE ur.user_id = u.id AND r.deleted_at IS NULL AND 'att.record.mark' = ANY(r.permission_keys))
           AND NOT EXISTS (SELECT 1 FROM attendance_days a
                            WHERE a.user_id = u.id AND a.date = ${day}::date AND a.deleted_at IS NULL)`;
      if (!people.length) continue;
      const cls = await this.ctx.classify(
        tx,
        day,
        people.map((p) => p.id),
      );
      const policyCache = new Map<string, AttPolicy>();
      for (const p of people) {
        const c = cls.get(p.id);
        const policy = policyCache.get('org') ?? (await this.ctx.policyOf(tx, tenantId, p.id));
        policyCache.set('org', policy);
        // a removed row of the day (cancelled leave) comes back with its id, so phones get an update, not a twin
        const gone = await tx.attendanceDay.findFirst({ where: { userId: p.id, date: dayToDate(day) } });
        const created = gone
          ? await tx.attendanceDay.update({
              where: { id: gone.id },
              data: {
                deletedAt: null,
                source: c?.nonWorking ? 'CALENDAR' : 'JOB',
                statusCode: null,
                statusCodes: [],
                leaveTypeCode: null,
                note: null,
                version: { increment: 1 },
                updatedAt: now,
              },
            })
          : await tx.attendanceDay.create({
              data: {
                id: randomUUID(),
                tenantId,
                userId: p.id,
                date: dayToDate(day),
                source: c?.nonWorking ? 'CALENDAR' : 'JOB',
                version: 1,
                createdAt: now,
                updatedAt: now,
              },
            });
        const done = await this.ctx.recompute(tx, created, { tz, policy, masters, cls: c, closed: true, now });
        await this.ctx.event(tx, {
          tenantId,
          day: done,
          kind: 'DAY_CLOSED',
          at: now,
          source: 'JOB',
          actorUserId: null,
          data: { statusCode: done.statusCode },
        });
        n++;
      }
    }
    return n;
  }

  // ───────────────────────────── phone reads ─────────────────────────────

  async today(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const tz = await this.ctx.tz(tx, auth.tenantId);
      const date = todayIn(tz);
      const policy = await this.ctx.policyOf(tx, auth.tenantId, auth.userId);
      const masters = await this.ctx.masters(tx);
      const cls = (await this.ctx.classify(tx, date, [auth.userId])).get(auth.userId);
      const row = await tx.attendanceDay.findFirst({
        where: { userId: auth.userId, date: dayToDate(date), deletedAt: null },
      });
      const anchors = policy.geofenceRequired
        ? await this.anchors(tx, auth.userId, date, policy.geofenceAnchor, policy.geofenceRadiusM, cls)
        : [];
      const leave = row?.source === 'LEAVE';
      const strip = (a: AttendanceDay) => this.client(a, masters);
      return {
        date,
        day: row ? { ...strip(row), shiftCode: cls?.shift?.code ?? null } : null,
        shift: cls?.shift
          ? {
              code: cls.shift.code,
              start: cls.shift.start,
              end: cls.shift.end,
              graceMinutes: cls.shift.graceMinutes || policy.lateGraceMin,
            }
          : null,
        policy: {
          selfieRequired: policy.selfieRequired,
          selfieMissingAction: policy.selfieMissingAction,
          geofenceRequired: policy.geofenceRequired,
          anchor: policy.geofenceAnchor,
          radiusM: policy.geofenceRadiusM,
          outsideAction: policy.outsideGeofenceAction,
          offlineAllowed: policy.offlineAllowed,
          autoCheckoutTime: policy.autoCheckoutTime,
          trackBreaks: policy.trackBreaks,
        },
        anchors: anchors.map((a) => ({ kind: a.kind, name: a.name, lat: a.lat, lng: a.lng, radiusM: a.radiusM })),
        nonWorking: leave
          ? { kind: 'LEAVE' as const, label: row?.leaveTypeCode ?? 'LEAVE' }
          : (cls?.nonWorking ?? null),
      };
    });
  }

  async daySummary(auth: AuthContext, date?: IsoDay) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const tz = await this.ctx.tz(tx, auth.tenantId);
      const day = date ?? todayIn(tz);
      const row = await tx.attendanceDay.findFirst({
        where: { userId: auth.userId, date: dayToDate(day), deletedAt: null },
      });
      const wf = await loadPublishedWorkflow(tx, 'visit');
      const cat = new Map(wf?.definition.states.map((s) => [s.code, s.category]) ?? []);
      const visits = await tx.visit.findMany({
        where: { userId: auth.userId, plannedDate: dayToDate(day), deletedAt: null },
        select: { status: true, outcome: true, sequence: true },
      });
      const productive = new Set(
        (
          await tx.$queryRaw<{ code: string }[]>`
            SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
             WHERE l.key = 'visit_outcome' AND v.deleted_at IS NULL AND (v.metadata->>'productive')::boolean IS TRUE`
        ).map((r) => r.code),
      );
      const exc = await tx.exceptionEvent.count({ where: { userId: auth.userId, status: 'OPEN' } });
      // Phase 9 modules 5 / 7 / 8: tasks of the day, GPS distance (stored summary), open draft expenses of the day
      const from = startOfDayIn(day, tz);
      const to = startOfDayIn(addDays(day, 1), tz);
      const [t] = await tx.$queryRaw<{ due: number; done: number; overdue: number }[]>`
        SELECT count(*) FILTER (WHERE closed_at IS NULL AND due_at >= ${from} AND due_at < ${to})::int AS due,
               count(*) FILTER (WHERE closed_at >= ${from} AND closed_at < ${to})::int AS done,
               count(*) FILTER (WHERE closed_at IS NULL AND overdue_at IS NOT NULL)::int AS overdue
          FROM tasks WHERE assignee_user_id = ${auth.userId}::uuid AND deleted_at IS NULL`;
      const dist = await tx.locationDailySummary.findFirst({
        where: { userId: auth.userId, date: dayToDate(day) },
        select: { distanceKm: true },
      });
      const expWf = await loadPublishedWorkflow(tx, 'expense_claim');
      const draft = expWf?.definition.states.find((s) => s.initial)?.code ?? null;
      const [ex] = draft
        ? await tx.$queryRaw<{ amount: number | null; n: number }[]>`
            SELECT sum(i.amount)::float8 AS amount, count(*)::int AS n
              FROM expense_items i JOIN expense_claims c ON c.id = i.claim_id
             WHERE c.user_id = ${auth.userId}::uuid AND c.status = ${draft} AND c.deleted_at IS NULL
               AND i.date = ${day}::date`
        : [];
      const worked =
        row?.checkInAt && !row.checkOutAt
          ? Math.max(0, Math.floor((Date.now() - row.checkInAt.getTime()) / 60_000) - row.breakMinutes)
          : (row?.workedMinutes ?? null);
      return {
        date: day,
        checkInAt: row?.checkInAt?.toISOString() ?? null,
        workedMinutes: worked,
        visits: {
          planned: visits.filter((v) => v.sequence !== null).length,
          completed: visits.filter((v) => cat.get(v.status) === 'DONE').length,
          missed: visits.filter((v) => cat.get(v.status) === 'CANCELLED').length,
          pending: visits.filter((v) => cat.get(v.status) === 'OPEN' || cat.get(v.status) === 'IN_PROGRESS').length,
          unplanned: visits.filter((v) => v.sequence === null).length,
          productive: visits.filter((v) => v.outcome && productive.has(v.outcome)).length,
        },
        tasks: t ? { due: t.due, done: t.done, overdue: t.overdue } : null,
        distanceKm: dist ? Number(dist.distanceKm) : null,
        openExceptions: exc,
        draftExpenseAmount: ex?.n ? Math.round((ex.amount ?? 0) * 100) / 100 : null,
      };
    });
  }

  async history(auth: AuthContext, month: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const days = this.ctx.monthDays(month);
      const rows = await tx.attendanceDay.findMany({
        where: {
          userId: auth.userId,
          deletedAt: null,
          date: { gte: dayToDate(days[0]!), lte: dayToDate(days.at(-1)!) },
        },
        orderBy: { date: 'asc' },
      });
      const masters = await this.ctx.masters(tx);
      return rows.map((r) => this.client(r, masters));
    });
  }
}
