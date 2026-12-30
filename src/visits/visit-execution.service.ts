import { type WorkflowDefinition, WorkflowSideEffect } from '../contracts/bootstrap.js';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AttendanceContext } from '../attendance/attendance-context.js';
import { fieldWorkOpenedAt } from '../attendance/attendance-rules.js';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { type AuthContext, systemActor } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, localPartsIn, startOfDayIn, todayIn } from '../common/dates.js';
import { purposeLimits } from './purpose-limits.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { VisitActionPayload } from '../contracts/records.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { FilesService } from '../files/files.service.js';
import { FormsService } from '../forms/forms.service.js';
import { Prisma, type Visit } from '../generated/prisma/client.js';
import { distanceM } from '../geo/geo.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { ExceptionsService } from '../planning/exceptions.service.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { applyFlagChange, flagChange, repairPendingFlag } from '../common/flag-set.js';
import { PERM } from '../rbac/permission-keys.js';
import { grantsFor } from '../rbac/scope.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import { visitRow } from '../sync/prisma-sync.store.js';
import { blocked, reject } from '../sync/sync-outcome.js';
import type { VisitPatch, VisitRow } from '../sync/sync.types.js';
import type {
  HandedOverOutcome,
  VisitHandOver,
  VisitHookCtx,
  VisitRules,
  VisitTransitionRef,
} from '../sync/visit-hooks.js';
import { VisitEventsHub } from '../sync/visit-events.js';
import { TasksService } from '../tasks/tasks.service.js';
import { doneTaskStates, productiveBy } from './visit-productive.js';
import { VisitHandoverService } from './visit-handover.service.js';
import { visitMeanings } from './visit-states.js';
import {
  missingEvidence,
  purposeRuleOf,
  radiusResult,
  recordedTime,
  visitPolicyOf,
  type PurposeRule,
  type VisitPolicy,
} from './visit-rules.js';

type ActionPayload = ReturnType<typeof VisitActionPayload.parse>;
const uniq = (a: string[]) => [...new Set(a)];
/**
 * Whether a completed visit is productive (policy `visit.productiveRule`): an outcome whose master value says so, else a
 * submitted visit form or a closed linked task as the rule allows. Exported so that test fixtures let the real rule
 * decide instead of setting the flag by hand (B3b review).
 */
export async function decideProductive(
  tx: Tx,
  rule: VisitPolicy['productiveRule'],
  codes: string[],
  form: boolean,
  visitId: string,
): Promise<boolean> {
  let outcome = false;
  for (const code of codes) {
    const [r] = await tx.$queryRaw<{ metadata: unknown }[]>`
      SELECT mv.metadata FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = 'visit_outcome' AND mv.code = ${code} AND mv.active LIMIT 1`;
    if (r && obj(r.metadata).productive === true) outcome = true;
  }
  // B3d review (P11-B76): the part of the outcome and the form, and the rule, are kept with the visit as decided now; a
  // task that enters or leaves a DONE state later changes only its own part (recheckProductive)
  const base = productiveBy(rule, { outcome, form, task: false });
  await tx.$executeRaw`UPDATE visits SET productive_base = ${base}, productive_rule = ${rule} WHERE id = ${visitId}::uuid`;
  // review M5: a task linked to the visit is in a DONE-category state of the published task workflow (read only when
  // the rule counts tasks and nothing else made the visit productive)
  const needTask = !base && productiveBy(rule, { outcome, form, task: true });
  let task = false;
  if (needTask) {
    const done = await doneTaskStates(tx);
    task =
      done.length > 0 &&
      !!(await tx.task.findFirst({ where: { visitId, deletedAt: null, status: { in: done } }, select: { id: true } }));
  }
  return productiveBy(rule, { outcome, form, task });
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const TECHNICAL = new Set(['join', 'leave_joint']);
export const VISIT_EVIDENCE_PURPOSES = {
  photo: 'VISIT_PHOTO',
  signature: 'VISIT_SIGNATURE',
  document: 'VISIT_DOCUMENT',
};

/**
 * Visit execution rules (PHASE9_CONTRACT §6.2) plugged into the sync push visit path: attendance first, radius, mock
 * location, accuracy, server-corrected times, evidence (photo / signature / form / outcome per purpose), minimum
 * duration, outcomes + productive, dynamic visit form, unplanned approval, joint visits, follow-ups, the visit trail.
 */
@Injectable()
export class VisitExecutionService implements VisitRules, OnModuleInit {
  constructor(
    private readonly hub: VisitEventsHub,
    private readonly policy: PolicyService,
    private readonly ctx: AttendanceContext,
    private readonly customFields: CustomFieldsService,
    private readonly forms: FormsService,
    private readonly files: FilesService,
    private readonly approvals: ApprovalsService,
    private readonly exceptions: ExceptionsService,
    private readonly scope: ScopeService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly tasks: TasksService,
    private readonly handover: VisitHandoverService,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'SYNC_OFFLINE_THRESHOLD_SECONDS'>,
  ) {}

  onModuleInit(): void {
    this.hub.useRules(this);
    this.approvals.registerCore('visit', {
      decided: (tx, req, outcome, actor, comment) => this.unplannedDecided(tx, req.recordId, outcome, actor, comment),
    });
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    this.files.parents.register({
      type: 'visit',
      module: 'visits',
      // the owner, an active participant (audit 3 F1: not one who left), or visit.record.view in scope of the owner
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT v.id::text FROM visits v WHERE v.id = ANY(${list}::uuid[])
               AND (v.user_id = ${auth.userId}::uuid
                 OR EXISTS (SELECT 1 FROM visit_participants p WHERE p.visit_id = v.id AND p.user_id = ${auth.userId}::uuid
                              AND p.left_at IS NULL)
                 OR ${this.scope.sql(this.scope.visible(auth, PERM.visitView), Prisma.sql`v.user_id`)})`,
        ),
      canAttach: async (tx, auth, id) =>
        !!(await tx.visit.findFirst({ where: { id, userId: auth.userId }, select: { id: true } })),
      position: async (tx, id) => {
        const [c] = await tx.$queryRaw<{ lat: number | null; lng: number | null }[]>`
          SELECT c.lat, c.lng FROM visits v JOIN customers c ON c.id = v.customer_id WHERE v.id = ${id}::uuid`;
        return c?.lat != null && c.lng != null ? { lat: c.lat, lng: c.lng } : null;
      },
      onReady: async (tx, id) => {
        // P10-BF65: lock the visit first, then judge the files (a writer references files before it updates the visit)
        const v = await this.locked(tx, id);
        if (!v) return;
        // review L2: a late upload after MISSING also clears EVIDENCE_MISSING once nothing is outstanding
        const drop = [
          ...(v.flags.includes('EVIDENCE_PENDING_UPLOAD') && !(await this.files.parentPending(tx, 'visit', id))
            ? ['EVIDENCE_PENDING_UPLOAD']
            : []),
          ...(v.flags.includes('EVIDENCE_MISSING') && !(await this.files.parentIncomplete(tx, 'visit', id))
            ? ['EVIDENCE_MISSING']
            : []),
        ];
        if (drop.length)
          await this.setFlags(
            tx,
            v,
            v.flags.filter((f) => !drop.includes(f)),
            false,
          );
      },
      repairPending: (tx) => repairPendingFlag(tx, 'visits', 'visit'),
      onMissing: async (tx, id) => {
        const v = await this.locked(tx, id);
        if (v && !v.flags.includes('EVIDENCE_MISSING'))
          await this.setFlags(
            tx,
            v,
            [...v.flags.filter((f) => f !== 'EVIDENCE_PENDING_UPLOAD'), 'EVIDENCE_MISSING'],
            false,
          );
      },
    });
  }

  // ───────────────────────────── create ─────────────────────────────

  async created(
    c: VisitHookCtx,
    row: VisitRow,
    payload: Record<string, unknown>,
    unplanned: boolean,
  ): Promise<VisitRow> {
    const { tx, tenantId } = c;
    const pol = await this.policyOf(tx, tenantId, row.userId);
    if (unplanned && !pol.allowUnplanned)
      throw blocked('Unplanned visits are not allowed by your organization policy', {
        reason: 'UNPLANNED_NOT_ALLOWED',
      });
    const purposeCode = typeof payload.purposeCode === 'string' && payload.purposeCode ? payload.purposeCode : null;
    if (purposeCode && !(await this.masterMeta(tx, 'visit_purpose', purposeCode)))
      throw reject('VALIDATION_FAILED', 'payload.purposeCode: unknown value', {
        issues: [{ path: 'payload.purposeCode', code: 'OPTION', params: { list: 'visit_purpose' } }],
      });
    const customData = await this.customFields.prepare(tx, tenantId, 'visit', obj(payload.customData));
    const flags: string[] = [];
    let requestId: string | null = null;
    if (unplanned && pol.unplannedNeedsApproval) {
      requestId = await this.requestUnplanned(c, row);
      if (requestId) flags.push('UNPLANNED_PENDING_APPROVAL');
    }
    await tx.visit.update({
      where: { id: row.id },
      data: {
        purposeCode,
        source: unplanned ? 'UNPLANNED' : 'PLANNED',
        customData: customData as Prisma.InputJsonObject,
        unplannedApprovalRequestId: requestId,
      },
    });
    // P10-BF65: added to what the create wrote (never a whole list)
    await applyFlagChange(tx, 'visits', row.id, flagChange([], flags));
    await this.event(tx, c, row.id, 'CREATED', {
      toState: row.status,
      data: { source: unplanned ? 'UNPLANNED' : 'PLANNED' },
    });
    return this.one(tx, row.id, c.actor.userId);
  }

  private async requestUnplanned(c: VisitHookCtx, row: VisitRow): Promise<string | null> {
    const { tx } = c;
    const [me, cust, wf] = await Promise.all([
      tx.user.findUnique({ where: { id: row.userId }, select: { name: true, reportsToUserId: true } }),
      tx.customer.findUnique({ where: { id: row.customerId }, select: { name: true } }),
      loadPublishedWorkflow(tx, 'visit'),
    ]);
    // No approver (no manager above) → the visit stays an ordinary unplanned visit (field reality, logged).
    await tx.$executeRawUnsafe('SAVEPOINT visit_unplanned');
    try {
      const req = await this.approvals.requestCore(tx, {
        auth: { tenantId: c.tenantId, userId: c.actor.userId },
        entityKey: 'visit',
        record: {
          id: row.id,
          version: 0,
          // names only: the date is `facts.date` (organization format on the client)
          title: `${me?.name ?? ''} · ${cust?.name ?? ''}`,
          stateKey: row.status,
          data: {
            userId: row.userId,
            userName: me?.name ?? null,
            customerId: row.customerId,
            customerName: cust?.name ?? null,
            plannedDate: row.plannedDate,
            date: row.plannedDate,
            purposeCode: row.purposeCode ?? null,
            periodStart: row.plannedDate,
            periodEnd: row.plannedDate,
          },
          ownerUserId: row.userId,
          nodeId: null,
          entityVersion: 0,
        },
        workflowKey: 'visit',
        workflowVersion: wf?.version ?? 1,
        transition: { from: row.status, to: row.status, action: 'unplanned', labels: {} },
        comment: null,
      });
      if (req && me?.reportsToUserId)
        await this.notify(tx, c.tenantId, row.id, 'visit.unplanned_pending', [me.reportsToUserId], {
          userName: me.name ?? '',
          customerName: cust?.name ?? '',
        });
      return req?.requestId ?? null;
    } catch (e) {
      if (e instanceof AppError && e.code === 'CONFLICT') {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT visit_unplanned');
        return null;
      }
      throw e;
    }
  }

  private async unplannedDecided(
    tx: Tx,
    id: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const v = await tx.visit.findUnique({ where: { id } });
    if (!v) return;
    const rest = v.flags.filter((f) => f !== 'UNPLANNED_PENDING_APPROVAL');
    const flags = outcome === 'REJECTED' || outcome === 'RETURNED' ? uniq([...rest, 'UNPLANNED_REJECTED']) : rest;
    await this.setFlags(tx, v, flags);
    await tx.visitEvent.create({
      data: {
        tenantId: v.tenantId,
        visitId: id,
        kind: 'APPROVAL_DECIDED',
        actorUserId: actor,
        source: 'SYSTEM',
        data: { outcome, comment },
      },
    });
  }

  // ───────────────────────────── technical actions ─────────────────────────────

  async technical(c: VisitHookCtx): Promise<VisitRow | null> {
    const action = c.op.action ?? '';
    if (!TECHNICAL.has(action)) return null;
    const { tx } = c;
    const v = await tx.visit.findUnique({ where: { id: c.op.entityId } });
    if (!v || v.deletedAt) throw reject('NOT_FOUND', 'Record not found');
    const p = obj(c.op.payload);
    const lat = typeof p.lat === 'number' ? p.lat : null;
    const lng = typeof p.lng === 'number' ? p.lng : null;
    if (action === 'join') {
      if (c.actor.permissions && !c.actor.permissions.has(PERM.visitJoint))
        throw reject('FORBIDDEN', 'You may not join visits', { permission: PERM.visitJoint });
      if (v.userId === c.actor.userId) throw reject('INVALID_TRANSITION', 'This is your own visit');
      if (!(await this.ownerInScope(tx, c.actor.userId, v.userId))) throw reject('NOT_FOUND', 'Record not found');
      const wf = await loadPublishedWorkflow(tx, 'visit');
      const cat = wf?.definition.states.find((s) => s.code === v.status)?.category ?? null;
      const today = todayIn(await this.ctx.tz(tx, c.tenantId), c.now);
      if (!(cat === 'IN_PROGRESS' || (cat === 'OPEN' && dateToDay(v.plannedDate) === today)))
        throw reject('INVALID_TRANSITION', 'Only a visit in progress, or open today, can be joined', {
          reason: 'NOT_JOINABLE',
        });
      if (await tx.visitParticipant.findFirst({ where: { visitId: v.id, userId: c.actor.userId, leftAt: null } }))
        throw reject('DUPLICATE', 'You already joined this visit');
      await this.ensurePrimary(tx, v);
      await tx.visitParticipant.create({
        data: { tenantId: c.tenantId, visitId: v.id, userId: c.actor.userId, role: 'JOINT', lat, lng, joinedAt: c.now },
      });
      await this.event(tx, c, v.id, 'JOINED', { lat, lng, data: { userId: c.actor.userId } });
    } else {
      const part = await tx.visitParticipant.findFirst({
        where: { visitId: v.id, userId: c.actor.userId, role: 'JOINT', leftAt: null },
      });
      if (!part) throw reject('NOT_FOUND', 'You are not on this visit');
      await tx.visitParticipant.update({ where: { id: part.id }, data: { leftAt: c.now } });
      await this.event(tx, c, v.id, 'LEFT', { lat, lng, data: { userId: c.actor.userId } });
    }
    // the owner's and the participants' phones pull the change
    await tx.visit.update({ where: { id: v.id }, data: { version: { increment: 1 }, updatedAt: new Date() } });
    return this.one(tx, v.id, c.actor.userId);
  }

  private async ownerInScope(tx: Tx, actorId: string, ownerId: string): Promise<boolean> {
    const v: Visible = { actorId, grants: grantsFor(RequestContext.get()?.scopes, [PERM.visitJoint]) };
    return this.scope.isVisible(tx, v, ownerId);
  }

  // ───────────────────────────── after a hand-over (P11-C49) ─────────────────────────────

  async handedOver(c: VisitHookCtx, visit: VisitRow): Promise<VisitHandOver | null> {
    if (c.op.op === 'ACTION' && TECHNICAL.has(c.op.action ?? '')) return null;
    return this.handover.latest(c.tx, visit, c.actor.userId);
  }

  async takeBack(c: VisitHookCtx, h: VisitHandOver, workflow: WorkflowDefinition) {
    const pol = await this.policyOf(c.tx, c.tenantId, c.actor.userId);
    const rt = recordedTime(
      c.op.clientTime,
      c.now,
      c.skewMs,
      pol.clockSkewToleranceMin,
      null,
      this.config.SYNC_OFFLINE_THRESHOLD_SECONDS * 1000,
    );
    // a time the server does not trust proves nothing about before or after the hand-over
    const trusted = !rt.flags.includes('CLOCK_SKEW') && !rt.flags.includes('NO_DEVICE_TIME');
    await this.handover.takeBack(c, h, workflow, trusted ? rt.at : null, pol.clockSkewToleranceMin * 60_000);
    return { row: visitRow(await c.tx.visit.findUniqueOrThrow({ where: { id: c.op.entityId } })), workedAt: rt.at };
  }

  serialize(c: VisitHookCtx) {
    return this.handover.serialize(c);
  }

  keepConflict(c: VisitHookCtx, o: HandedOverOutcome) {
    return this.handover.keep(c, o);
  }

  storedConflict(tx: Tx, operationId: string) {
    return this.handover.stored(tx, operationId);
  }

  // ───────────────────────────── transitions ─────────────────────────────

  async beforeTransition(
    c: VisitHookCtx,
    before: VisitRow,
    t: VisitTransitionRef,
    category: string | null,
    raw: Record<string, unknown>,
  ): Promise<VisitPatch & Record<string, unknown>> {
    const { tx, tenantId } = c;
    const p = VisitActionPayload.parse(raw);
    // a visit that ends settles what is open on its work (exceptions, waiting records, their approvals)
    if (category === 'DONE' || category === 'CANCELLED') await this.exceptions.lockWork(tx, before.id);
    const pol = await this.policyOf(tx, tenantId, before.userId);
    const flags = new Set(before.flags ?? []);
    // P10-BF65: evidence flags this transition established itself (always set, see flagChange)
    const asserted = new Set<string>();
    const mark = (f: string) => {
      flags.add(f);
      asserted.add(f);
    };
    const lat = p.lat ?? p.checkInLat ?? null;
    const lng = p.lng ?? p.checkInLng ?? null;
    const hasFix = lat != null && lng != null;
    const floor = category !== 'IN_PROGRESS' && before.checkInAt ? new Date(before.checkInAt) : null;
    const rt = recordedTime(
      c.op.clientTime,
      c.now,
      c.skewMs,
      pol.clockSkewToleranceMin,
      floor,
      this.config.SYNC_OFFLINE_THRESHOLD_SECONDS * 1000,
    );
    const patch: VisitPatch & Record<string, unknown> = {};
    if (p.customData)
      patch.customData = await this.customFields.prepare(tx, tenantId, 'visit', p.customData, before.customData ?? {});
    if (p.isMock) {
      if (pol.mockLocationAction === 'BLOCK')
        throw blocked('Mock locations are not allowed', { reason: 'MOCK_LOCATION' });
      flags.add('MOCK_LOCATION');
    }
    if (p.accuracyM != null && p.accuracyM > pol.accuracyThresholdM) flags.add('LOW_ACCURACY');
    for (const f of rt.flags) flags.add(f);

    if (category === 'IN_PROGRESS') {
      // attendance first (C.2 #21; review H3): an attendance day covers the visit's RECORDED check-in time (a visit
      // synced after the check-out / auto check-out of that day still counts; a stale open day of another day not)
      const covered = await tx.attendanceDay.findFirst({
        where: {
          userId: before.userId,
          deletedAt: null,
          checkInAt: { lte: rt.at },
          OR: [{ checkOutAt: null }, { checkOutAt: { gte: rt.at } }],
        },
        select: {
          id: true,
          date: true,
          checkInAt: true,
          checkOutAt: true,
          fieldWorkStartedAt: true,
          source: true,
          flags: true,
        },
      });
      // Phase 10 (§7.4, review H5): with the start-field-work step, the day must have field work started. The block is
      // liftable: once the person taps Start field work, the SAME queued operation (its recorded time unchanged) goes
      // through; a visit recorded before the start is accepted and flagged BEFORE_FIELD_WORK for review.
      // Review M2: a past day or a day an approved correction made, without a start, opens at its check-in (the step
      // can no longer be recorded for it).
      if (covered && pol.requireAttendance && pol.startFieldWorkStep) {
        const opened = fieldWorkOpenedAt(covered, true, todayIn(await this.ctx.tz(tx, tenantId), new Date()));
        if (!opened)
          throw blocked('Start field work before starting a visit', {
            reason: 'FIELD_WORK_NOT_STARTED',
            dayId: covered.id,
          });
        if (opened > rt.at) flags.add('BEFORE_FIELD_WORK');
      }
      if (!covered) {
        if (pol.requireAttendance) {
          // simulator re-test: "the day is already closed" is its own reason (the phone says so instead of "check in")
          const closed = await tx.attendanceDay.findFirst({
            where: {
              userId: before.userId,
              deletedAt: null,
              checkInAt: { lte: rt.at, gte: new Date(rt.at.getTime() - 86_400_000) },
              checkOutAt: { lt: rt.at },
            },
            select: { id: true, checkOutAt: true },
          });
          if (closed)
            throw blocked('Your attendance day is already checked out', {
              reason: 'DAY_CHECKED_OUT',
              dayId: closed.id,
              recordedAt: rt.at.toISOString(),
            });
          throw blocked('Check in to attendance before starting a visit', { reason: 'ATTENDANCE_REQUIRED' });
        }
        flags.add('NO_ATTENDANCE');
      }
      const cust = await tx.customer.findUnique({ where: { id: before.customerId }, select: { lat: true, lng: true } });
      const hasCustomer = cust?.lat != null && cust.lng != null;
      const dist = hasCustomer && hasFix ? Math.round(distanceM(lat, lng, cust.lat!, cust.lng!)) : null;
      const rr = radiusResult(dist, hasCustomer, hasFix, pol.radiusM);
      if (rr === 'OUTSIDE') {
        if (pol.outOfRadiusAction === 'BLOCK')
          throw blocked('You are outside the customer radius', {
            reason: 'OUT_OF_RADIUS',
            distanceM: dist ?? undefined,
            radiusM: pol.radiusM,
          });
        flags.add('OUT_OF_RADIUS');
      }
      if (rr === 'NO_CUSTOMER_LOCATION') flags.add('NO_CUSTOMER_LOCATION');
      // Phase 10 (simulator H8, §11.8): a check-in without a position never passes the radius check silently. With a
      // customer location and a radius, visit.outOfRadiusAction applies: BLOCK refuses (reason NO_FIX) only when the
      // phone sent noFixReason (a build that knows the rule and blocks on the phone too); an older build's check-in —
      // possibly made offline long ago — is accepted and flagged for review, so finished field work is never lost.
      if (!hasFix) {
        if (rr === 'NO_FIX' && pol.radiusM > 0 && pol.outOfRadiusAction === 'BLOCK' && p.noFixReason)
          throw blocked('Your location is needed to check in at this customer', {
            reason: 'NO_FIX',
            radiusM: pol.radiusM,
            noFixReason: p.noFixReason,
          });
        flags.add('NO_FIX');
      }
      Object.assign(patch, {
        checkInAt: rt.at.toISOString(),
        clientCheckInAt: new Date(c.op.clientTime),
        checkInAccuracyM: p.accuracyM ?? null,
        checkInDistanceM: dist,
        radiusResult: rr,
        noFixReason: hasFix ? null : (p.noFixReason ?? null),
      });
    } else {
      // simulator report (low): a visit that was checked in gets its check-out time even without a location (the time
      // is not location evidence; "Out —" on the manager's day otherwise)
      if (hasFix || before.checkInAt) patch.checkOutAt = rt.at.toISOString();
      patch.clientCheckOutAt = new Date(c.op.clientTime);
    }

    // P9-B4: photo / signature / form evidence declared on the workflow transition (any transition; on a completion
    // it adds to the purpose / policy rules below). Photo / signature misses follow visit.evidenceMissingAction.
    const ev = t.evidence ?? {};
    if ((ev.photo || ev.signature || ev.form) && category !== 'DONE') {
      const pendingUpload = await this.referenceEvidence(c, before, p);
      const counts = await this.evidenceCounts(tx, before.id);
      let formSubmissionId: string | null = before.formSubmissionId ?? null;
      if (p.form)
        formSubmissionId = await this.submitForm(
          c,
          before,
          { ...purposeRuleOf(null, await purposeLimits(tx)), formKey: ev.form ?? null },
          p.form,
        );
      const soft = [
        ...(ev.photo && counts.photos < 1 ? ['photo'] : []),
        ...(ev.signature && counts.signatures < 1 ? ['signature'] : []),
      ];
      const missing = [
        ...(ev.form && !formSubmissionId ? ['form'] : []),
        ...(pol.evidenceMissingAction === 'BLOCK' ? soft : []),
      ];
      if (missing.length) throw reject('EVIDENCE_REQUIRED', 'Add the required evidence', { missing });
      if (soft.length) mark('EVIDENCE_MISSING');
      if (pendingUpload) mark('EVIDENCE_PENDING_UPLOAD');
      if (formSubmissionId !== (before.formSubmissionId ?? null)) patch.formSubmissionId = formSubmissionId;
    }

    if (category === 'DONE') {
      const purpose = purposeRuleOf(
        before.purposeCode ? await this.masterMeta(tx, 'visit_purpose', before.purposeCode) : null,
        await purposeLimits(tx),
      );
      const outcomes = this.outcomesOf(p);
      for (const o of outcomes)
        if (!(await this.masterMeta(tx, 'visit_outcome', o.code)))
          throw reject('VALIDATION_FAILED', 'Unknown outcome', {
            issues: [{ path: 'payload.outcomes', code: 'OPTION', params: { list: 'visit_outcome', code: o.code } }],
          });
      // evidence files (references; unknown ids become PENDING_UPLOAD)
      const pending = await this.referenceEvidence(c, before, p);
      const counts = await this.evidenceCounts(tx, before.id);
      // dynamic visit form
      let formSubmissionId: string | null = before.formSubmissionId ?? null;
      if (p.form) formSubmissionId = await this.submitForm(c, before, purpose, p.form);
      const miss = missingEvidence(pol, purpose, {
        photos: counts.photos,
        signature: counts.signatures > 0,
        form: !!formSubmissionId,
        outcomes: outcomes.length + (p.outcome || before.outcome ? 1 : 0),
      });
      // P9-B4: the completing transition's own evidence on top of the purpose / policy
      if (ev.photo && counts.photos < 1 && !miss.soft.includes('photo')) miss.soft.push('photo');
      if (ev.signature && counts.signatures < 1 && !miss.soft.includes('signature')) miss.soft.push('signature');
      if (ev.form && !formSubmissionId && !miss.hard.includes('form')) miss.hard.push('form');
      // review M4: form / outcome misses are always refused; photo / signature misses follow
      // visit.evidenceMissingAction (BLOCK → refused, FLAG → completed with EVIDENCE_MISSING)
      const missing = [...miss.hard, ...(pol.evidenceMissingAction === 'BLOCK' ? miss.soft : [])];
      if (missing.length) throw reject('EVIDENCE_REQUIRED', 'Add the required evidence', { missing });
      if (miss.soft.length) mark('EVIDENCE_MISSING');
      // duration (server-corrected times); visit.shortDurationAction BLOCK → refused, FLAG → SHORT_DURATION
      const minDur = purpose.minDurationMin ?? pol.minDurationMin;
      const durationMin = before.checkInAt
        ? Math.max(0, Math.floor((rt.at.getTime() - Date.parse(before.checkInAt)) / 60_000))
        : null;
      if (durationMin !== null && durationMin < minDur) {
        if (pol.shortDurationAction === 'BLOCK')
          throw reject('VALIDATION_FAILED', `A visit lasts at least ${minDur} minutes`, {
            issues: [
              {
                path: 'payload',
                code: 'MIN_DURATION',
                // minMinutes / actualMinutes (simulator M1); minutes / required kept for older app builds
                params: { minMinutes: minDur, actualMinutes: durationMin, minutes: durationMin, required: minDur },
              },
            ],
          });
        flags.add('SHORT_DURATION');
      }
      const codes = uniq([...(p.outcome ? [p.outcome] : []), ...outcomes.map((o) => o.code)]);
      const productive = await decideProductive(tx, pol.productiveRule, codes, !!formSubmissionId, before.id);
      if (pending) mark('EVIDENCE_PENDING_UPLOAD');
      Object.assign(patch, {
        completedAt: rt.at.toISOString(),
        outcome: p.outcome ?? before.outcome ?? codes[0] ?? null,
        durationMin,
        productive,
        formSubmissionId,
      });
    }
    patch.flags = [...flags];
    patch.flagsBase = before.flags ?? [];
    patch.flagsAsserted = [...asserted];
    return patch;
  }

  async afterTransition(
    c: VisitHookCtx,
    before: VisitRow,
    after: VisitRow,
    t: VisitTransitionRef,
    category: string | null,
    raw: Record<string, unknown>,
  ): Promise<VisitRow> {
    const { tx } = c;
    const p = VisitActionPayload.parse(raw);
    const lat = p.lat ?? p.checkInLat ?? null;
    const lng = p.lng ?? p.checkInLng ?? null;
    const at = category === 'IN_PROGRESS' ? after.checkInAt : (after.completedAt ?? after.checkOutAt ?? null);
    const base = { lat, lng, accuracyM: p.accuracyM ?? null, fromState: before.status, toState: after.status, at };
    const kind =
      category === 'IN_PROGRESS'
        ? 'CHECK_IN'
        : category === 'DONE'
          ? 'COMPLETED'
          : category === 'CANCELLED'
            ? t.to === 'MISSED' || t.action === 'mark_missed'
              ? 'MISSED'
              : 'CANCELLED'
            : 'TRANSITION';
    await this.event(tx, c, after.id, kind, { ...base, data: { action: t.action } });
    if (category === 'IN_PROGRESS') {
      const v = await tx.visit.findUniqueOrThrow({ where: { id: after.id } });
      await this.ensurePrimary(tx, v, lat, lng);
    }
    if (category === 'DONE') {
      const outcomes = this.outcomesOf(p);
      const rows = outcomes.length ? outcomes : after.outcome ? [{ code: after.outcome, value: null, note: null }] : [];
      if (rows.length)
        await tx.visitOutcome.createMany({
          // entry order kept (created_at + 1 ms each; reads order by created_at)
          data: rows.map((o, i) => ({
            createdAt: new Date(c.now.getTime() + i),
            tenantId: c.tenantId,
            visitId: after.id,
            code: o.code,
            value: o.value,
            note: o.note,
          })),
        });
      if (after.formSubmissionId && after.formSubmissionId !== before.formSubmissionId)
        await this.event(tx, c, after.id, 'FORM_SUBMITTED', { data: { submissionId: after.formSubmissionId } });
      const fileIds = [
        ...(p.photoFileIds ?? []),
        ...(p.signatureFileId ? [p.signatureFileId] : []),
        ...(p.documentFileIds ?? []),
      ];
      if (fileIds.length) await this.event(tx, c, after.id, 'EVIDENCE_ADDED', { data: { fileIds } });
      if (p.followUp) await this.followUp(c, after, p.followUp);
    }
    // P9-B4: workflow evidence on a non-completing transition is part of the trail too
    if (category !== 'DONE' && (t.evidence?.photo || t.evidence?.signature || t.evidence?.form)) {
      const fileIds = [...(p.photoFileIds ?? []), ...(p.signatureFileId ? [p.signatureFileId] : [])];
      if (fileIds.length) await this.event(tx, c, after.id, 'EVIDENCE_ADDED', { data: { fileIds } });
      if (after.formSubmissionId && after.formSubmissionId !== before.formSubmissionId)
        await this.event(tx, c, after.id, 'FORM_SUBMITTED', { data: { submissionId: after.formSubmissionId } });
    }
    // P9-B4: SLA timers of the state the visit left stop; then the workflow's side effects
    if (after.status !== before.status)
      await tx.slaTimer.updateMany({
        where: { recordId: after.id, stoppedAt: null, stateKey: { not: after.status } },
        data: { stoppedAt: c.now },
      });
    await this.sideEffects(c, before, after, t);
    const added = (after.flags ?? []).filter((f) => !(before.flags ?? []).includes(f));
    if (added.length) await this.event(tx, c, after.id, 'FLAGGED', { data: { flags: added } });
    return this.one(tx, after.id, c.actor.userId);
  }

  private async followUp(c: VisitHookCtx, v: VisitRow, f: NonNullable<ActionPayload['followUp']>): Promise<void> {
    const { tx } = c;
    const tz = await this.ctx.tz(tx, c.tenantId);
    // review M6: the follow-up date is checked against the organization-local day of the RECORDED completion (an
    // offline completion synced the next day keeps its "follow-up today"); an earlier date is moved to that day and
    // flagged — the completion is never refused for it.
    const minDay = localPartsIn(v.completedAt ? new Date(v.completedAt) : c.now, tz).day;
    if (f.date < minDay) {
      await this.event(tx, c, v.id, 'FLAGGED', {
        data: { flags: ['FOLLOW_UP_DATE_ADJUSTED'], requestedDate: f.date, date: minDay },
      });
      f = { ...f, date: minDay };
    }
    if (f.kind === 'TASK') {
      // a task for the visit owner, due at the end of that day in the organization's time zone
      const dueAt = new Date(startOfDayIn(addDays(f.date, 1), tz).getTime() - 60_000);
      const t = await this.tasks.createFollowUp(tx, c.tenantId, c.actor.userId, {
        userId: v.userId,
        customerId: v.customerId,
        visitId: v.id,
        dueAt,
        categoryCode: f.taskCategoryCode ?? null,
        note: f.note ?? null,
      });
      await this.event(tx, c, v.id, 'FOLLOW_UP_CREATED', { data: { ...f, taskId: t.id } });
      return;
    }
    if (f.purposeCode && !(await this.masterMeta(tx, 'visit_purpose', f.purposeCode)))
      throw reject('VALIDATION_FAILED', 'Unknown purpose', {
        issues: [{ path: 'payload.followUp.purposeCode', code: 'OPTION', params: { list: 'visit_purpose' } }],
      });
    const r = await this.exceptions.followUpVisit(tx, c.tenantId, c.actor.userId, {
      visitId: v.id,
      planItemId: v.planItemId ?? null,
      customerId: v.customerId,
      userId: v.userId,
      fromDate: v.plannedDate,
      date: f.date,
      purposeCode: f.purposeCode ?? v.purposeCode ?? null,
      note: f.note ?? null,
    });
    await this.event(tx, c, v.id, 'FOLLOW_UP_CREATED', {
      data: { kind: 'VISIT', date: f.date, recordId: r.recordId, planItemId: r.weekItemId, visitId: r.visitId },
    });
  }

  private async submitForm(
    c: VisitHookCtx,
    v: VisitRow,
    purpose: PurposeRule,
    form: NonNullable<ActionPayload['form']>,
  ): Promise<string> {
    const { tx } = c;
    const def = await tx.formDefinition.findFirst({ where: { key: form.formKey }, select: { purpose: true } });
    if (!def || def.purpose !== 'visit' || (purpose.formKey && purpose.formKey !== form.formKey))
      throw reject('VALIDATION_FAILED', 'This form cannot be used on this visit', {
        issues: [{ path: 'payload.form.formKey', code: 'NOT_ALLOWED' }],
      });
    try {
      const s = await this.forms.submitIn(
        tx,
        systemActor(c.tenantId, c.actor.userId),
        { permissions: c.actor.permissions ?? new Set<string>() },
        form.formKey,
        {
          operationId: c.op.operationId,
          formVersion: form.formVersion,
          values: form.values,
          clientTime: c.op.clientTime,
        },
        // simulator round 3 S1: the visit's customer is stored with its form submission
        { entityKey: 'visit', recordId: v.id, customerId: v.customerId },
      );
      return s.id;
    } catch (e) {
      if (e instanceof AppError && e.code === 'VALIDATION_FAILED')
        throw reject('VALIDATION_FAILED', e.message, {
          issues: (Array.isArray(e.details) ? e.details : []).map((d: { path?: string }) => ({
            ...d,
            path: `payload.form.values.${d.path ?? ''}`,
          })),
        });
      throw e;
    }
  }

  // ───────────────────────────── reads ─────────────────────────────

  async enrich(tx: Tx, rows: VisitRow[], viewerId: string): Promise<VisitRow[]> {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.id);
    const [outcomes, files, parts, customers, meanings] = await Promise.all([
      tx.visitOutcome.findMany({ where: { visitId: { in: ids } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      tx.fileMetadata.findMany({
        where: { parentType: 'visit', parentId: { in: ids }, deletedAt: null, status: { not: 'DELETED' } },
        select: { id: true, parentId: true, purpose: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      tx.visitParticipant.findMany({ where: { visitId: { in: ids }, leftAt: null }, orderBy: { joinedAt: 'asc' } }),
      // P10-BF64: the customer's name only (a manager's phone may not hold the team's customers), one query per page
      tx.customer.findMany({
        where: { id: { in: uniq(rows.map((r) => r.customerId)) } },
        select: { id: true, name: true },
      }),
      visitMeanings(tx, ids),
    ]);
    const customerNames = new Map(customers.map((c) => [c.id, c.name] as const));
    const names = new Map(
      (
        await tx.user.findMany({
          where: { id: { in: uniq(parts.map((p) => p.userId)) } },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u.name] as const),
    );
    return rows.map((r) => {
      const fs = files.filter((f) => f.parentId === r.id);
      return {
        ...r,
        customerName: customerNames.get(r.customerId) ?? null,
        statusCategory: meanings.get(r.id)?.category,
        outcomes: outcomes
          .filter((o) => o.visitId === r.id)
          .map((o) => ({ code: o.code, value: o.value === null ? null : Number(o.value), note: o.note })),
        photoFileIds: fs.filter((f) => f.purpose === VISIT_EVIDENCE_PURPOSES.photo).map((f) => f.id),
        signatureFileId: fs.find((f) => f.purpose === VISIT_EVIDENCE_PURPOSES.signature)?.id ?? null,
        documentFileIds: fs.filter((f) => f.purpose === VISIT_EVIDENCE_PURPOSES.document).map((f) => f.id),
        participants: parts
          .filter((p) => p.visitId === r.id)
          .map((p) => ({ userId: p.userId, name: names.get(p.userId) ?? null, role: p.role as 'PRIMARY' | 'JOINT' })),
        // Simulator run 2 H1: JOINT only for a real, active joint participant; a manager's team visit has no role
        // (the field is left out — the contract's `role` is optional OWNER | JOINT)
        ...(r.userId === viewerId
          ? { role: 'OWNER' as const }
          : parts.some((p) => p.visitId === r.id && p.userId === viewerId && p.role === 'JOINT')
            ? { role: 'JOINT' as const }
            : {}),
      };
    });
  }

  async one(tx: Tx, id: string, viewerId: string): Promise<VisitRow> {
    const v = await tx.visit.findUniqueOrThrow({ where: { id } });
    return (await this.enrich(tx, [visitRow(v)], viewerId))[0]!;
  }

  // ───────────────────────────── helpers ─────────────────────────────

  async policyOf(tx: Tx, tenantId: string, userId: string): Promise<VisitPolicy> {
    const { effective } = await this.policy.effectiveFor(tx, tenantId, userId);
    return visitPolicyOf(effective);
  }

  private outcomesOf(p: ActionPayload) {
    return (p.outcomes ?? []).map((o) => ({ code: o.code, value: o.value ?? null, note: o.note ?? null }));
  }

  /** References the evidence files of an action to the visit (unknown ids → PENDING_UPLOAD); true when any pends. */
  private async referenceEvidence(c: VisitHookCtx, v: VisitRow, p: ActionPayload): Promise<boolean> {
    const parent = { type: 'visit' as const, id: v.id };
    let pending = false;
    for (const [ids, purposeKey] of [
      [p.photoFileIds ?? [], VISIT_EVIDENCE_PURPOSES.photo],
      [p.signatureFileId ? [p.signatureFileId] : [], VISIT_EVIDENCE_PURPOSES.signature],
      [p.documentFileIds ?? [], VISIT_EVIDENCE_PURPOSES.document],
    ] as const) {
      const r = await this.files.reference(c.tx, c.tenantId, c.actor.userId, ids, purposeKey, parent);
      pending ||= r.pending;
    }
    return pending;
  }

  /**
   * P9-B4: onExit → transition side effects → onEnter of the visit workflow, as for entity records: queued to the
   * outbox as `workflow.<type>` (consumers: notifications, tasks, SLA timers); re-validated at the point of use,
   * webhooks skipped until Phase 12.
   */
  private async sideEffects(c: VisitHookCtx, before: VisitRow, after: VisitRow, t: VisitTransitionRef) {
    for (const fx of t.effects ?? []) {
      const e = WorkflowSideEffect.safeParse(fx.raw);
      if (!e.success || e.data.type === 'webhook') continue;
      await this.outbox.enqueue(c.tx, {
        tenantId: c.tenantId,
        aggregateType: 'visit',
        aggregateId: after.id,
        eventType: `workflow.${e.data.type}`,
        payload: {
          entityKey: 'visit',
          recordId: after.id,
          action: t.action,
          from: before.status,
          to: after.status,
          trigger: fx.trigger,
          state: fx.state,
          actorUserId: c.actor.userId,
          ownerUserId: after.userId,
          config: e.data.config,
        },
      });
    }
  }

  private async evidenceCounts(tx: Tx, visitId: string) {
    const rows = await tx.fileMetadata.groupBy({
      by: ['purpose'],
      where: {
        parentType: 'visit',
        parentId: visitId,
        deletedAt: null,
        status: { notIn: ['DELETED', 'REJECTED', 'QUARANTINED'] },
      },
      _count: { _all: true },
    });
    const n = (k: string) => rows.find((r) => r.purpose === k)?._count._all ?? 0;
    return { photos: n(VISIT_EVIDENCE_PURPOSES.photo), signatures: n(VISIT_EVIDENCE_PURPOSES.signature) };
  }

  /** Metadata of an active master value (null = no such active value). */
  private async masterMeta(tx: Tx, list: string, code: string): Promise<Record<string, unknown> | null> {
    const [r] = await tx.$queryRaw<{ metadata: unknown }[]>`
      SELECT mv.metadata FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = ${list} AND mv.code = ${code} AND mv.active LIMIT 1`;
    return r ? obj(r.metadata) : null;
  }

  private async ensurePrimary(tx: Tx, v: Visit, lat: number | null = null, lng: number | null = null): Promise<void> {
    const has = await tx.visitParticipant.findFirst({ where: { visitId: v.id, userId: v.userId, leftAt: null } });
    if (!has)
      await tx.visitParticipant.create({
        data: { tenantId: v.tenantId, visitId: v.id, userId: v.userId, role: 'PRIMARY', lat, lng },
      });
  }

  /**
   * `bump` false (simulator run 2 C2): evidence bookkeeping of a file upload / give-up is not an edit of the visit — the
   * version (the optimistic lock of the phone's queued actions) stays; `updatedAt` moves so the change is pulled.
   */
  /** P10-BF65: a change of `v.flags` (as read) applied to the current list; `bump` false = bookkeeping, not an edit. */
  private async setFlags(tx: Tx, v: Visit, flags: string[], bump = true): Promise<void> {
    await applyFlagChange(tx, 'visits', v.id, flagChange(v.flags, flags), { touch: new Date(), bump });
  }

  /** The visit row under a row lock (FOR UPDATE), so file states read afterwards are not older than its flags. */
  private async locked(tx: Tx, id: string): Promise<Visit | null> {
    await tx.$queryRaw`SELECT 1 FROM visits WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.visit.findUnique({ where: { id } });
  }

  private async event(
    tx: Tx,
    c: VisitHookCtx,
    visitId: string,
    kind: string,
    e: {
      at?: string | null;
      lat?: number | null;
      lng?: number | null;
      accuracyM?: number | null;
      fromState?: string | null;
      toState?: string | null;
      data?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    await tx.visitEvent.create({
      data: {
        tenantId: c.tenantId,
        visitId,
        kind,
        at: e.at ? new Date(e.at) : c.now,
        clientAt: new Date(c.op.clientTime),
        lat: e.lat ?? null,
        lng: e.lng ?? null,
        accuracyM: e.accuracyM ?? null,
        fromState: e.fromState ?? null,
        toState: e.toState ?? null,
        actorUserId: c.actor.userId,
        source: 'SYNC',
        operationId: c.op.operationId,
        data: (e.data ?? {}) as Prisma.InputJsonObject,
      },
    });
  }

  private async notify(
    tx: Tx,
    tenantId: string,
    visitId: string,
    templateKey: string,
    recipients: string[],
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'visit',
      aggregateId: visitId,
      eventType: 'notification.requested',
      payload: { templateKey, recipients, data, link: { route: 'visit', params: { id: visitId } } },
    });
  }

  /** Audit helper for web reads of location fields (§6.4). */
  async auditLocationRead(tx: Tx, auth: AuthContext, visitId: string): Promise<void> {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: 'visit.location.viewed',
      entity: 'visit',
      entityId: visitId,
    });
  }
}
