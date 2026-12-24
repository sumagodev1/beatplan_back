import { applyFlagChange, flagChange, flagMergeSql, repairPendingFlag } from '../common/flag-set.js';
import { doneSplit, plannedVisitIds } from '../visits/visit-counts.js';
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, localPartsIn, startOfDayIn, todayIn, type IsoDay } from '../common/dates.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { AttendanceActionPayload, AttendanceCreatePayload, AttendanceUpdatePayload } from '../contracts/records.js';
import { FilesService } from '../files/files.service.js';
import type { AttendanceDay } from '../generated/prisma/client.js';
import { Prisma } from '../generated/prisma/client.js';
import { FieldMaintenanceJob } from '../jobs/field-jobs.js';
import { STEP_CHUNK, type StepTx } from '../jobs/tenant-steps.job.js';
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
  attendanceEmployeeSql,
  attPolicy,
  type AttMasters,
  type AttPolicy,
  type DayClass,
} from './attendance-context.js';
import {
  correctedDay,
  geofenceCheck,
  isOvernight,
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

/**
 * Simulator run 2 C2: the person's own field action on their own open day (check-out, break, field work) is judged by
 * the day's state, not by an exact version, when nobody else changed the day since the phone read it: versions raised
 * by the server's bookkeeping (evidence flags of an older server, recomputed figures) do not turn a normal offline
 * check-out into a conflict. Real conflicts stay: a day closed (checked out, also automatically), corrected or written
 * by someone else (updatedBy), or a base newer than the server's.
 */
/** Phone events within an open day that a check-out may not precede (security audit 3 A2). */
const DAY_PHONE_EVENTS = ['BREAK_START', 'BREAK_END', 'FIELD_WORK_STARTED'] as const;

export function ownStaleBaseOk(
  row: Pick<
    AttendanceDay,
    'version' | 'checkOutAt' | 'autoCheckedOut' | 'updatedBy' | 'source' | 'checkInAt' | 'flags'
  >,
  baseVersion: number | null | undefined,
  actorId: string,
): boolean {
  return (
    baseVersion != null &&
    baseVersion >= 1 &&
    baseVersion < row.version &&
    !!row.checkInAt &&
    !row.checkOutAt &&
    !row.autoCheckedOut &&
    // security audit 3 A1: a day a manager corrected stays a conflict for an older base, even after own actions since
    !correctedDay(row) &&
    (row.updatedBy === null || row.updatedBy === actorId)
  );
}

/** Rows the server writes for a day without a check-in (day close, calendar, approved leave). */
const PLACEHOLDER_SOURCES: ReadonlySet<string> = new Set(['JOB', 'CALENDAR', 'LEAVE']);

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

  /** P10-BF65: the day row under a row lock (FOR UPDATE), so file states read afterwards are not older than its flags. */
  private async lockedDay(tx: Tx, id: string): Promise<AttendanceDay | null> {
    await tx.$queryRaw`SELECT 1 FROM attendance_days WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.attendanceDay.findUnique({ where: { id } });
  }

  onModuleInit(): void {
    // Files (§1): a selfie follows its attendance day; correction evidence follows the correction.
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    this.files?.parents.register({
      type: 'attendance_day',
      module: ATTENDANCE_MODULE,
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
        // P10-BF65: lock the day first, then judge the files (a writer references files before it writes the day)
        const d = await this.lockedDay(tx, id);
        if (!d) return;
        // review L2: a late upload after MISSING also clears EVIDENCE_MISSING once nothing is outstanding
        const drop = [
          ...(d.flags.includes('EVIDENCE_PENDING_UPLOAD') &&
          !(await this.files!.parentPending(tx, 'attendance_day', id))
            ? ['EVIDENCE_PENDING_UPLOAD']
            : []),
          ...(d.flags.includes('EVIDENCE_MISSING') && !(await this.files!.parentIncomplete(tx, 'attendance_day', id))
            ? ['EVIDENCE_MISSING']
            : []),
        ];
        // C2: evidence bookkeeping is not an edit of the day — the version stays, updatedAt moves (pulled).
        // P10-BF65: single flags removed from the current list, never the whole list written back
        if (drop.length)
          await applyFlagChange(tx, 'attendance_days', id, { add: [], remove: drop }, { touch: new Date() });
      },
      repairPending: (tx) => repairPendingFlag(tx, 'attendance_days', 'attendance_day'),
      onMissing: async (tx, id) => {
        const d = await this.lockedDay(tx, id);
        if (d && !d.flags.includes('EVIDENCE_MISSING'))
          await applyFlagChange(
            tx,
            'attendance_days',
            id,
            { add: ['EVIDENCE_MISSING'], remove: ['EVIDENCE_PENDING_UPLOAD'] },
            { touch: new Date() },
          );
      },
    });
    this.files?.parents.register({
      type: 'attendance_correction',
      module: ATTENDANCE_MODULE,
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
      runChunked: async (inTx, tenantId, _day, _hhmm, now) => ({
        autoCheckedOut: await this.autoCheckoutChunks(inTx, tenantId, now),
      }),
    });
    this.field.addStep({
      key: 'dayClose',
      order: 20,
      modules: [ATTENDANCE_MODULE],
      everyMinutes: 60,
      runChunked: async (inTx, tenantId, day, hhmm, now) => ({
        daysClosed: await this.dayCloseChunks(inTx, tenantId, day, hhmm, now),
      }),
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
    // Review H2: with the batch's deviceTime the phone clock is skew-corrected (same correction as recordedTime), so a
    // phone running a few minutes slow is not "offline".
    const clientTime = new Date(op.clientTime);
    const offlineMs = now.getTime() - (clientTime.getTime() - (c.skewMs ?? 0));
    const threshold = this.config.SYNC_OFFLINE_THRESHOLD_SECONDS * 1000;
    if (!policy.offlineAllowed && offlineMs > threshold)
      throw blocked('Offline attendance is not allowed by your organization policy', { reason: 'OFFLINE_NOT_ALLOWED' });
    const base = { tz, policy, masters, threshold };
    if (op.op === 'CREATE') return this.checkIn(tx, c, base);
    const found = await tx.attendanceDay.findUnique({ where: { id: op.entityId } });
    if (!found || found.deletedAt) throw reject('NOT_FOUND', 'Record not found');
    if (found.userId !== actor.userId) throw reject('SCOPE_VIOLATION', 'Record is outside your scope');
    // review re-check S5: the day lock (a leave decision or correction of this day finishes first, then this action
    // reads its committed row and decides with it), then the row lock
    await this.ctx.lockDay(tx, found.userId, dateToDay(found.date));
    const row = await this.lockedDay(tx, found.id);
    if (!row || row.deletedAt) throw reject('NOT_FOUND', 'Record not found');
    if (op.baseVersion !== row.version && !ownStaleBaseOk(row, op.baseVersion, actor.userId))
      throw conflictWith(row.version, this.client(row, masters));
    if (op.op === 'UPDATE') return this.checkOut(tx, c, row, base);
    if (op.op === 'ACTION' && op.action === 'start_field_work') return this.startFieldWork(tx, c, row, base);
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
    // Review H1 #4: one writer at a time per person and day (check-in, leave approve / cancel): every read below
    // sees the committed state of the other writer.
    await this.ctx.lockDay(tx, actor.userId, p.date);
    // Phase 10 H1: the phone may check in with the id of the server's own row it pulled for that day (approved leave,
    // day close ABSENT / WEEKLY_OFF / HOLIDAY): accepted IN PLACE when it is the actor's own row of the same date
    // without a check-in that the code below would replace (not a correction; past closed days still refused there).
    // Review H1 #4: that placeholder may have been removed meanwhile (leave cancelled, replaced by a newer
    // placeholder): the check-in still lands on it (revived), any newer placeholder of the date is replaced.
    // Any other existing id is refused as before (another person's / organization's / a removed punch alike); the
    // actor's own live row of the date with a check-in or a correction gets the date answer below (with details).
    const same = await tx.attendanceDay.findUnique({ where: { id: op.entityId } });
    const own = !!same && same.userId === actor.userId && dateToDay(same.date) === p.date;
    const revive = own && !!same.deletedAt && !same.checkInAt && PLACEHOLDER_SOURCES.has(same.source);
    const inPlace = own && !same.checkInAt && same.source !== 'CORRECTION' && (!same.deletedAt || revive);
    // (no details: the same answer as an id of another organization, refused by the unique key in sync-push).
    // Phase 11 (SEC10-4 L1): answered after every payload and evidence check below (selfie included), so a payload
    // refused anyway gets the same answer for a colleague's row id as for an unknown id. A selfie referenced on the way
    // is rolled back with the refused operation (savepoint).
    const idClash = !!same && !inPlace && !(own && !same.deletedAt);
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
    if (removedPunch || (existing && (existing.checkInAt || existing.source === 'CORRECTION'))) {
      // Review H1 #5: a day marked present by a correction without times is not a check-in of the phone
      const byCorrection = !!existing && !existing.checkInAt && existing.source === 'CORRECTION';
      throw reject(
        'DUPLICATE',
        byCorrection
          ? 'Attendance for this date was marked by a correction. Request a correction with your times instead.'
          : 'Attendance already marked for this date',
        {
          reason: byCorrection ? 'MARKED_BY_CORRECTION' : 'ALREADY_CHECKED_IN',
          date: p.date,
          // the live row of that day (own); none for a removed punch
          ...(existing ? { dayId: existing.id } : {}),
        },
      );
    }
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
    // Review H1: the day is the organization-local day of the recorded check-in (an overnight shift may check in after
    // midnight, on the next calendar day). A mismatch is refused — never a different day's row.
    const recordedDay = localPartsIn(t.at, b.tz).day;
    const overnight = !!cls?.shift && isOvernight(cls.shift.start, cls.shift.end);
    if (recordedDay !== p.date && !(overnight && recordedDay === addDays(p.date, 1)))
      throw reject('VALIDATION_FAILED', 'payload.date: does not match the recorded check-in time', {
        reason: 'DATE_MISMATCH',
        issues: [{ path: 'date', code: 'DATE_MISMATCH', params: { recordedDate: recordedDay } }],
        recordedDate: recordedDay,
        recordedAt: t.at.toISOString(),
      });
    // A day already closed by the server (day close ABSENT / WEEKLY_OFF / HOLIDAY, approved leave) is never replaced
    // for a past day: past days change only through an attendance correction.
    if (existing && p.date < todayIn(b.tz, now) && ['JOB', 'CALENDAR', 'LEAVE'].includes(existing.source))
      throw reject('INVALID_TRANSITION', 'This day is already closed. Request an attendance correction instead.', {
        reason: 'DAY_CLOSED',
        dayId: existing.id,
        date: p.date,
        recordedAt: t.at.toISOString(),
      });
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
    if (idClash) throw reject('DUPLICATE', 'Record already exists');
    // A placeholder of the day close (ABSENT / WEEKLY_OFF / HOLIDAY without a check-in) or approved leave is replaced
    // by the phone's record (its id is the phone's entity id); its events stay in the log (user + date).
    // soft delete: the phone's attendance pull gets a tombstone for the placeholder (one live row per user + date)
    // Phase 10 H1: the phone sent the placeholder's own id → that row takes the check-in in place (version bumped).
    // Review H1 #4: every write below only lands on the row as it was read (version, no check-in, live / removed);
    // under the day lock it always does — otherwise the phone gets the current row and decides again.
    const guarded = async (
      id: string,
      version: number,
      removed: boolean,
      data: Prisma.AttendanceDayUpdateManyMutationInput,
    ) => {
      const n = await tx.attendanceDay.updateMany({
        where: { id, version, checkInAt: null, deletedAt: removed ? { not: null } : null },
        data,
      });
      if (n.count !== 1) {
        const fresh = await tx.attendanceDay.findUnique({ where: { id } });
        throw conflictWith(fresh?.version, fresh ? this.client(fresh, b.masters) : undefined);
      }
    };
    const reuse = inPlace;
    if (existing && existing.id !== op.entityId)
      await guarded(existing.id, existing.version, false, {
        deletedAt: now,
        version: { increment: 1 },
        updatedAt: now,
        updatedBy: actor.userId,
      });
    const checkInFields = {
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
      // review H1 #3: the approved leave of the day as classified now (the same whichever came first)
      leaveTypeCode: cls?.leave?.typeCode ?? null,
      flags: [...new Set(flags)],
      updatedBy: actor.userId,
      updatedAt: now,
    };
    if (reuse)
      await guarded(same.id, same.version, !!same.deletedAt, {
        ...checkInFields,
        checkInGeofence: geo,
        deletedAt: null,
        version: { increment: 1 },
      });
    const row = reuse
      ? await tx.attendanceDay.findUniqueOrThrow({ where: { id: same.id } })
      : await tx.attendanceDay.create({
          data: {
            id: op.entityId,
            tenantId: actor.tenantId,
            userId: actor.userId,
            date: dayToDate(p.date),
            ...checkInFields,
            version: 1,
            createdBy: actor.userId,
            createdAt: now,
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
      data: {
        flags: done.flags,
        ...(existing ? { replaced: existing.id } : {}),
        ...(reuse ? { inPlace: true } : {}),
        ...(revive ? { revived: true } : {}),
      },
    });
    await this.written(tx, actor, op, 'attendance.check_in', reuse ? same : null, done, b.masters);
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
    // security audit 3 A2: a check-out never ends the day before an event the server already recorded for it (a break,
    // field work) — refused with the time of that event, so the phone can show it; the day stays open
    const last = await tx.attendanceEvent.findFirst({
      where: { dayId: row.id, kind: { in: [...DAY_PHONE_EVENTS] } },
      orderBy: { at: 'desc' },
      select: { at: true, kind: true },
    });
    if (last && t.at < last.at)
      throw reject('VALIDATION_FAILED', 'The check-out is earlier than an event already recorded for the day', {
        issues: [
          {
            path: 'clientTime',
            code: 'BEFORE_LAST_EVENT',
            params: { lastEventAt: last.at.toISOString(), lastEventKind: last.kind, checkOutAt: t.at.toISOString() },
          },
        ],
      });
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
        version: { increment: 1 },
        updatedBy: actor.userId,
        updatedAt: now,
      },
    });
    if (n.count !== 1) {
      const fresh = await tx.attendanceDay.findUnique({ where: { id: row.id } });
      throw conflictWith(fresh?.version, fresh ? this.client(fresh, b.masters) : undefined);
    }
    // P10-BF65: the check-out's flags are added to the current list (the row is locked by the update above)
    await applyFlagChange(tx, 'attendance_days', row.id, flagChange(row.flags, [...row.flags, ...flags]));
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

  /**
   * Phase 10 (PHASE10_CONTRACT §7.4, S04-457): "Start field work" on an open day → FIELD_WORK_STARTED event and
   * `fieldWorkStartedAt` (recorded time, skew-corrected like every attendance action). Only with the policy
   * `attendance.startFieldWorkStep`; once per day.
   */
  private async startFieldWork(
    tx: Tx,
    c: SyncHandlerContext,
    row: AttendanceDay,
    b: { tz: string; policy: AttPolicy; masters: AttMasters; threshold: number },
  ) {
    const { op, now, actor } = c;
    if (!b.policy.startFieldWorkStep)
      throw reject('VALIDATION_FAILED', 'Your organization does not use the start field work step', {
        issues: [{ path: 'action', code: 'NOT_ALLOWED' }],
      });
    const p = this.payload(AttendanceActionPayload, op.payload);
    if (!row.checkInAt || row.checkOutAt) throw reject('INVALID_TRANSITION', 'Not checked in');
    if (row.fieldWorkStartedAt) throw reject('INVALID_TRANSITION', 'Field work already started');
    if (p.isMock && b.policy.mockLocationAction === 'BLOCK')
      throw blocked('Mock locations are not allowed', { reason: 'MOCK_LOCATION' });
    const t = recordedTime({
      clientTime: new Date(op.clientTime),
      now,
      skewMs: c.skewMs,
      toleranceMin: b.policy.clockSkewToleranceMin,
      offlineThresholdMs: b.threshold,
      previous: row.checkInAt,
    });
    const n = await tx.attendanceDay.updateMany({
      where: { id: row.id, version: row.version },
      data: { fieldWorkStartedAt: t.at, version: { increment: 1 }, updatedBy: actor.userId, updatedAt: now },
    });
    if (n.count !== 1) {
      const fresh = await tx.attendanceDay.findUnique({ where: { id: row.id } });
      throw conflictWith(fresh?.version, fresh ? this.client(fresh, b.masters) : undefined);
    }
    const done = await tx.attendanceDay.findUniqueOrThrow({ where: { id: row.id } });
    const flags = [...t.flags];
    if (p.isMock) flags.push('MOCK_LOCATION');
    if (p.accuracyM != null && p.accuracyM > b.policy.accuracyThresholdM) flags.push('LOW_ACCURACY');
    await this.ctx.event(tx, {
      tenantId: actor.tenantId,
      day: done,
      kind: 'FIELD_WORK_STARTED',
      at: t.at,
      clientAt: new Date(op.clientTime),
      lat: p.lat ?? null,
      lng: p.lng ?? null,
      accuracyM: p.accuracyM ?? null,
      source: 'SYNC',
      actorUserId: actor.userId,
      operationId: op.operationId,
      data: { flags },
    });
    await this.written(tx, actor, op, 'attendance.start_field_work', row, done, b.masters);
    return this.ctx.view(done, b.masters);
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
    if (n.count !== 1) {
      const fresh = await tx.attendanceDay.findUnique({ where: { id: row.id } });
      throw conflictWith(fresh?.version, fresh ? this.client(fresh, b.masters) : undefined);
    }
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
   * Earliest `attendance.autoCheckoutTime` of the organization, its roles and employee overrides (review M14: today's
   * open rows are only read once some employee can be due).
   */
  private async earliestAutoCheckout(tx: Tx, tenantId: string): Promise<string> {
    const [r] = await tx.$queryRaw<{ t: string | null }[]>`
      SELECT min(t) AS t FROM (
        SELECT policy_settings->'attendance'->>'autoCheckoutTime' AS t FROM tenants WHERE id = ${tenantId}::uuid
        UNION ALL SELECT o.policy->'attendance'->>'autoCheckoutTime' FROM role_policy_overrides o
        UNION ALL SELECT o.policy->'attendance'->>'autoCheckoutTime' FROM user_policy_overrides o) x
       WHERE t ~ '^[0-9]{2}:[0-9]{2}$'`;
    const def = attPolicy({}).autoCheckoutTime;
    return r?.t && r.t < def ? r.t : def;
  }

  /**
   * Instant of the automatic check-out of an open day (review L11): the policy clock time on the day; a shift that ends
   * after it closes at its end + grace; a check-in after the clock time closes after a full day (policy hours).
   * `capped` = not the plain policy time (flag AUTO_CHECKOUT_CAPPED).
   */
  autoCheckoutAt(
    row: Pick<AttendanceDay, 'date' | 'checkInAt' | 'expectedEnd'>,
    policy: AttPolicy,
    tz: string,
  ): { at: Date; capped: boolean } {
    const at = localInstant(dateToDay(row.date), policy.autoCheckoutTime, tz);
    if (row.expectedEnd && row.expectedEnd > at && row.expectedEnd > row.checkInAt!)
      return { at: new Date(row.expectedEnd.getTime() + policy.lateGraceMin * 60_000), capped: true };
    if (at <= row.checkInAt!)
      return {
        at: new Date(row.checkInAt!.getTime() + Math.max(1, policy.fullDayMinHours) * 3_600_000),
        capped: true,
      };
    return { at, capped: false };
  }

  /**
   * Closes open days at `attendance.autoCheckoutTime` (organization clock; see {@link autoCheckoutAt}); flag
   * AUTO_CHECKOUT; employee + manager notified. Set-based (review M14): chunks of {@link STEP_CHUNK} rows, each in
   * its own transaction — policies and calendars read in bulk, one UPDATE … FROM (VALUES) per chunk, events / audit /
   * outbox inserted in bulk.
   */
  async autoCheckoutChunks(inTx: StepTx, tenantId: string, now: Date): Promise<number> {
    let after = '00000000-0000-0000-0000-000000000000';
    let n = 0;
    const plan = await inTx(async (tx) => {
      const tz = await this.ctx.tz(tx, tenantId);
      return { tz, today: todayIn(tz, now), earliest: await this.earliestAutoCheckout(tx, tenantId) };
    });
    const todayOpen = localPartsIn(now, plan.tz).hhmm >= plan.earliest;
    for (;;) {
      const r = await inTx((tx) => this.autoCheckoutChunk(tx, tenantId, now, plan.tz, plan.today, todayOpen, after));
      n += r.closed;
      if (!r.last) return n;
      after = r.last;
    }
  }

  /** One transaction: the whole step (tests / small organizations). */
  async autoCheckout(tx: Tx, tenantId: string, now: Date): Promise<number> {
    return this.autoCheckoutChunks((fn) => fn(tx), tenantId, now);
  }

  private async autoCheckoutChunk(
    tx: Tx,
    tenantId: string,
    now: Date,
    tz: string,
    today: IsoDay,
    todayOpen: boolean,
    after: string,
  ): Promise<{ closed: number; last: string | null }> {
    const open = await tx.$queryRaw<AttendanceDay[]>`
      SELECT a.id, a.user_id AS "userId", a.date, a.check_in_at AS "checkInAt", a.expected_end AS "expectedEnd",
             a.on_break_since AS "onBreakSince", a.break_minutes AS "breakMinutes", a.flags, a.version,
             a.source, a.check_out_at AS "checkOutAt", a.work_type_code AS "workTypeCode", a.status_code AS "statusCode"
        FROM attendance_days a
       WHERE a.check_in_at IS NOT NULL AND a.check_out_at IS NULL AND a.deleted_at IS NULL AND a.id > ${after}::uuid
         AND (a.date < ${today}::date ${todayOpen ? Prisma.sql`OR a.date = ${today}::date` : Prisma.empty})
       ORDER BY a.id LIMIT ${STEP_CHUNK}`;
    if (!open.length) return { closed: 0, last: null };
    const last = open.length === STEP_CHUNK ? open[open.length - 1]!.id : null;
    const users = [...new Set(open.map((r) => r.userId))];
    const policies = await this.ctx.policiesOf(tx, tenantId, users);
    const due: { row: AttendanceDay; at: Date; capped: boolean; policy: AttPolicy }[] = [];
    for (const row of open) {
      const policy = policies.get(row.userId)!;
      const { at, capped } = this.autoCheckoutAt(row, policy, tz);
      if (now >= at) due.push({ row, at, capped, policy });
    }
    if (!due.length) return { closed: 0, last };
    const masters = await this.ctx.masters(tx);
    const byDay = new Map<IsoDay, string[]>();
    for (const d of due) {
      const k = dateToDay(d.row.date);
      byDay.set(k, [...(byDay.get(k) ?? []), d.row.userId]);
    }
    const cls = new Map<string, DayClass | undefined>();
    for (const [day, ids] of byDay)
      for (const [u, c] of await this.ctx.classify(tx, day, ids)) cls.set(`${day}|${u}`, c);
    const values = due.map(({ row, at, capped, policy }) => {
      const breakAdd = row.onBreakSince
        ? Math.max(0, Math.floor((at.getTime() - row.onBreakSince.getTime()) / 60_000))
        : 0;
      const next = {
        ...row,
        checkOutAt: at,
        breakMinutes: row.breakMinutes + breakAdd,
        flags: [...new Set([...row.flags, 'AUTO_CHECKOUT', ...(capped ? ['AUTO_CHECKOUT_CAPPED'] : [])])],
      };
      const st = this.ctx.statusFields(next, {
        tz,
        policy,
        masters,
        cls: cls.get(`${dateToDay(row.date)}|${row.userId}`),
        closed: true,
      });
      // P10-BF65: written as a change of the list read (evidence hooks may have changed it meanwhile)
      return { row, at, next, st, fc: flagChange(row.flags, st?.flags ?? next.flags) };
    });
    const updated = await tx.$queryRaw<{ id: string }[]>`
      UPDATE attendance_days a SET
        check_out_at = v.at, auto_checked_out = true, on_break_since = NULL, break_minutes = v.brk,
        flags = ${flagMergeSql(Prisma.sql`a.flags`, Prisma.sql`v.fadd`, Prisma.sql`v.frem`)},
        status_code = COALESCE(v.st, a.status_code),
        status_codes = CASE WHEN v.keep THEN a.status_codes ELSE v.sts END,
        late_minutes = CASE WHEN v.keep THEN a.late_minutes ELSE v.late END,
        early_exit_minutes = CASE WHEN v.keep THEN a.early_exit_minutes ELSE v.early END,
        worked_minutes = CASE WHEN v.keep THEN a.worked_minutes ELSE v.worked END,
        expected_start = COALESCE(v.es, a.expected_start), expected_end = COALESCE(v.ee, a.expected_end),
        shift_id = CASE WHEN v.keep THEN a.shift_id ELSE v.shift END,
        version = a.version + 1, updated_at = ${now}
        FROM (VALUES ${Prisma.join(
          values.map(
            ({ row, at, next, st, fc }) =>
              Prisma.sql`(${row.id}::uuid, ${row.version}::int, ${at}::timestamptz, ${next.breakMinutes}::int,
                ${fc.add}::text[], ${fc.remove}::text[], ${st?.statusCode ?? null}::text, ${st?.statusCodes ?? []}::text[],
                ${st?.lateMinutes ?? null}::int, ${st?.earlyExitMinutes ?? null}::int, ${st?.workedMinutes ?? null}::int,
                ${st?.expectedStart ?? null}::timestamptz, ${st?.expectedEnd ?? null}::timestamptz,
                ${st?.shiftId ?? null}::uuid, ${!st}::boolean)`,
          ),
        )}) AS v(id, ver, at, brk, fadd, frem, st, sts, late, early, worked, es, ee, shift, keep)
       WHERE a.id = v.id AND a.version = v.ver AND a.check_out_at IS NULL
       RETURNING a.id::text`;
    const ok = new Set(updated.map((u) => u.id));
    const done = values.filter((v) => ok.has(v.row.id));
    if (!done.length) return { closed: 0, last };
    const managers = new Map(
      (
        await tx.user.findMany({
          where: { id: { in: [...new Set(done.map((d) => d.row.userId))] } },
          select: { id: true, reportsToUserId: true },
        })
      ).map((u) => [u.id, u.reportsToUserId]),
    );
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    await this.ctx.events(
      tx,
      done.map(({ row, at }) => ({ tenantId, day: row, kind: 'AUTO_CHECKOUT', at, source: 'JOB' })),
    );
    await this.audit.recordMany(
      tx,
      done.map(({ row, at, st }) => ({
        tenantId,
        actorUserId: null,
        action: 'attendance.auto_checkout',
        entity: 'attendance',
        entityId: row.id,
        after: { checkOutAt: at.toISOString(), statusCode: st?.statusCode ?? row.statusCode },
      })),
    );
    await this.outbox.enqueueMany(
      tx,
      done.flatMap(({ row, at }) => {
        const day = dateToDay(row.date);
        const mgr = managers.get(row.userId);
        return [
          {
            tenantId,
            aggregateType: 'attendance',
            aggregateId: row.id,
            eventType: 'notification.requested',
            payload: {
              templateKey: 'attendance.auto_checkout',
              recipients: [row.userId, ...(mgr ? [mgr] : [])],
              data: { userId: row.userId, date: day, time: fmt.format(at) },
              dedupeKey: `auto_checkout:${row.id}`,
              link: { route: 'attendance', params: { id: row.id, date: day } },
            },
          },
          {
            tenantId,
            aggregateType: 'attendance',
            aggregateId: row.id,
            eventType: 'attendance.auto_checkout',
            payload: { userId: row.userId, date: day, version: row.version + 1 },
          },
        ];
      }),
    );
    return { closed: done.length, last };
  }

  /**
   * Day close: rows for every active employee with the attendance permission and no row on the closed days —
   * HOLIDAY / WEEKLY_OFF (source CALENDAR) or ABSENT (source JOB). Rows that already exist are not touched (their
   * status was computed when they were written). Closes the previous 3 days, and today once the organization's auto
   * check-out time has passed. Idempotent. Set-based (review M3 / M14): chunks of {@link STEP_CHUNK} employees per
   * day, each in its own transaction, with every employee's own effective policy.
   */
  async dayCloseChunks(inTx: StepTx, tenantId: string, today: IsoDay, hhmm: string, now: Date): Promise<number> {
    const plan = await inTx(async (tx) => {
      const org = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { policyDefaults: true } });
      return { tz: await this.ctx.tz(tx, tenantId), orgAuto: attPolicy(org.policyDefaults).autoCheckoutTime };
    });
    const days = [addDays(today, -3), addDays(today, -2), addDays(today, -1), ...(hhmm >= plan.orgAuto ? [today] : [])];
    let n = 0;
    for (const day of days) {
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const r = await inTx((tx) => this.dayCloseChunk(tx, tenantId, plan.tz, day, now, after));
        n += r.created;
        if (!r.last) break;
        after = r.last;
      }
    }
    return n;
  }

  /** One transaction: the whole step (tests / small organizations). */
  async dayClose(tx: Tx, tenantId: string, today: IsoDay, hhmm: string, now: Date): Promise<number> {
    return this.dayCloseChunks((fn) => fn(tx), tenantId, today, hhmm, now);
  }

  private async dayCloseChunk(
    tx: Tx,
    tenantId: string,
    tz: string,
    day: IsoDay,
    now: Date,
    after: string,
  ): Promise<{ created: number; last: string | null }> {
    // candidates in id order (cursor), then those without a live row of the day
    const people = await tx.$queryRaw<{ id: string; missing: boolean }[]>`
      SELECT u.id::text,
             NOT EXISTS (SELECT 1 FROM attendance_days a
                          WHERE a.user_id = u.id AND a.date = ${day}::date AND a.deleted_at IS NULL) AS missing
        FROM users u
       WHERE u.status = 'ACTIVE' AND u.created_at < ${startOfDayIn(addDays(day, 1), tz)} AND u.id > ${after}::uuid
         AND ${attendanceEmployeeSql(Prisma.sql`u.id`)}
       ORDER BY u.id LIMIT ${STEP_CHUNK}`;
    const last = people.length === STEP_CHUNK ? people[people.length - 1]!.id : null;
    const candidates = people.filter((p) => p.missing).map((p) => p.id);
    if (!candidates.length) return { created: 0, last };
    // review re-check S2: under the day lock of each candidate (a check-in / leave decision of the day waits or has
    // committed), people who have a live row by now are skipped; one person never fails the chunk
    await this.ctx.lockDays(tx, candidates, day);
    const live = new Set(
      (
        await tx.attendanceDay.findMany({
          where: { userId: { in: candidates }, date: dayToDate(day), deletedAt: null },
          select: { userId: true },
        })
      ).map((r) => r.userId),
    );
    const ids = candidates.filter((u) => !live.has(u));
    if (!ids.length) return { created: 0, last };
    const [cls, policies, masters, gone] = await Promise.all([
      this.ctx.classify(tx, day, ids),
      this.ctx.policiesOf(tx, tenantId, ids),
      this.ctx.masters(tx),
      // a removed row of the day (cancelled leave) comes back with its id, so phones get an update, not a twin
      tx.attendanceDay.findMany({
        where: { userId: { in: ids }, date: dayToDate(day), deletedAt: { not: null }, checkInAt: null },
        orderBy: { updatedAt: 'desc' },
      }),
    ]);
    const goneOf = new Map<string, AttendanceDay>();
    for (const g of gone) if (!goneOf.has(g.userId)) goneOf.set(g.userId, g);
    const rows = ids.map((userId) => {
      const c = cls.get(userId);
      const prev = goneOf.get(userId);
      const base = {
        id: prev?.id ?? randomUUID(),
        userId,
        date: dayToDate(day),
        source: c?.nonWorking ? 'CALENDAR' : 'JOB',
        checkInAt: null,
        checkOutAt: null,
        breakMinutes: 0,
        workTypeCode: null,
        flags: [] as string[],
        statusCode: null,
      };
      const st = this.ctx.statusFields(base, { tz, policy: policies.get(userId)!, masters, cls: c, closed: true })!;
      return { base, st, prev };
    });
    const written = new Set<string>();
    const fresh = rows.filter((r) => !r.prev);
    if (fresh.length)
      for (const r of await tx.attendanceDay.createManyAndReturn({
        select: { id: true },
        data: fresh.map(({ base, st }) => ({
          id: base.id,
          tenantId,
          userId: base.userId,
          date: base.date,
          source: base.source,
          ...st,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })),
        skipDuplicates: true,
      }))
        written.add(r.id);
    // a removed row comes back only as it was read: still removed, same version, no check-in
    for (const { base, st, prev } of rows.filter((r) => r.prev)) {
      const n = await tx.attendanceDay.updateMany({
        where: { id: prev!.id, version: prev!.version, deletedAt: { not: null }, checkInAt: null },
        data: {
          deletedAt: null,
          source: base.source,
          checkInAt: null,
          checkOutAt: null,
          leaveTypeCode: null,
          note: null,
          ...st,
          version: { increment: 1 },
          updatedAt: now,
        },
      });
      if (n.count === 1) written.add(base.id);
    }
    await this.ctx.events(
      tx,
      rows
        .filter(({ base }) => written.has(base.id))
        .map(({ base, st }) => ({
          tenantId,
          day: base,
          kind: 'DAY_CLOSED',
          at: now,
          source: 'JOB',
          data: { statusCode: st.statusCode },
        })),
    );
    return { created: written.size, last };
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
              graceMinutes: cls.shift.graceMinutes ?? policy.lateGraceMin,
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
        nonWorking: leave ? { kind: 'LEAVE' as const, label: row?.leaveTypeCode ?? null } : (cls?.nonWorking ?? null),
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
        select: { id: true, status: true, outcome: true, sequence: true },
      });
      const doneIds = visits.filter((v) => cat.get(v.status) === 'DONE').map((v) => v.id);
      const linkedDone = await plannedVisitIds(tx, doneIds);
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
          completed: doneIds.length,
          ...doneSplit(doneIds.length, linkedDone.size),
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
