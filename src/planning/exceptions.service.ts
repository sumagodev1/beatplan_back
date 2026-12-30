import { seesAll } from '../rbac/scope.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { type MoveWarning, TransferService, VISITS_GROUP } from '../people/transfer.service.js';
import type { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  CarryForwardsQuery,
  ExceptionActionRequest,
  ExceptionBulkActionRequest,
  ExceptionsQuery,
  PlanItemsMoveRequest,
} from '../contracts/planning.js';
import { HANDED_OVER, reasonOf } from '../contracts/system-reason.js';
import {
  EXCEPTION_KINDS,
  PENDING_MOVE_ACTIONS,
  type PendingAction,
  type PlanLoadWarning,
} from '../contracts/planning.js';
import {
  type ApprovalRequest,
  type CarryForwardRecord,
  type ExceptionEvent,
  Prisma,
  type PlanItem,
} from '../generated/prisma/client.js';
import { logger } from '../common/logging/logger.js';
import { CommitOutcomeUnknownError, retryOnSerializationFailure } from '../common/prisma-errors.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { CustomersService } from '../customers/customers.service.js';
import { SYSTEM_CANCEL_ACTION } from '../customers/customer-writer.service.js';
import { customerActiveSql } from '../beats/beat-records.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { AuthzService } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { VisitEventsHub, type VisitTransitionEvent } from '../sync/visit-events.js';
import type { Candidate } from './generation-rules.js';
import { type DayLoad, loadIssues, periodBounds, periodLabel } from './period-math.js';
import { PeriodsService } from './periods.service.js';
import { PlanGenerationService } from './plan-generation.service.js';
import {
  type Authz,
  capacityOf,
  escalateAfterOf,
  intPolicy,
  type PlanCtx,
  PlanStore,
  type PlanWithPeriod,
  versionConflict,
} from './plan-store.js';
import { PlanningMaintenanceJob, STEP_ORDER } from './planning-job.js';
import { countedItemSql } from './kpi-engine.js';
import { masterValues } from './planning-masters.js';
import { LIVE_ITEM_STATES, type PlacedVisit, PlansService } from './plans.service.js';

type In<T extends z.ZodType> = z.output<T>;
type ActionInput = Omit<In<typeof ExceptionActionRequest>, 'version'>;
/** Escalation hook (module 5: an issue to the next manager up). */
export type EscalationListener = (
  tx: Tx,
  ex: ExceptionEvent,
  fromOwner: string | null,
  toOwner: string,
  reason: string,
) => Promise<void>;

type MoveAction = 'RESCHEDULE' | 'REASSIGN' | 'CARRY_FORWARD';
/**
 * What a move leaves for its answer (P11-C75). With `later` the months are not counted per visit: the visits are
 * collected and `warnOf` counts once after the last one (a count over a whole company takes a while, and a move of
 * hundreds of visits must not fail for a warning).
 */
type MoveNotes = { warnings: PlanLoadWarning[]; later?: PlacedVisit[] };
/** P11-C48: an open visit about to be handed over, and its planned item or the record its work waits as */
type HandOverItem = {
  visitId: string;
  date: IsoDay;
  /** the weekly item (canonical, also when its week was cancelled after the day was published) */
  itemId: string | null;
  /** the item that carries the visit: the daily copy, or the weekly item itself */
  carrierId: string | null;
  recordId: string | null;
};
/** States of planned work that is still to be done or decided; any other state = moved on, done or cancelled. */
const OPEN_WORK_STATES = ['PLANNED', 'PENDING', 'MISSED'];
/** Is this item (weekly item, or a daily copy of it) still current planned work? */
const currentWorkSql = (item: Prisma.Sql) => Prisma.sql`(
  EXISTS (SELECT 1 FROM plan_items cw WHERE cw.id = ${item} AND cw.deleted_at IS NULL
             AND cw.state = ANY(${OPEN_WORK_STATES}::text[]))
  OR EXISTS (SELECT 1 FROM plan_items cw WHERE cw.source_item_id = ${item} AND cw.deleted_at IS NULL
                AND cw.state = ANY(${OPEN_WORK_STATES}::text[])))`;
/**
 * The record behind a missed visit whose work never had an item of this person (handed over to somebody without a
 * weekly plan): exception `e` names the visit only, the record leads to the first item of the work.
 */
const waitedWorkSql = Prisma.sql`LEFT JOIN LATERAL (
  SELECT wr.id, wr.from_item_id, wr.superseded_by_id FROM carry_forward_records wr
   WHERE e.plan_item_id IS NULL AND e.kind = 'MISSED' AND wr.new_user_id = e.user_id AND wr.from_visit_id = e.visit_id
     AND wr.decision <> 'FOLLOW_UP' AND wr.closed_at IS NOT NULL AND wr.from_item_id IS NOT NULL
   ORDER BY wr.created_at DESC, wr.id LIMIT 1) w ON TRUE`;
/** The planned work an exception is about: its item, the waiting record it came from, and whether it is still current. */
type ExceptionWork = { itemId: string; root: string; recordId: string | null; current: boolean };
const workMoved = () =>
  new AppError('CONFLICT', 'This work was moved, done or cancelled meanwhile. Close the exception.', {
    reason: 'WORK_NOT_CURRENT',
  });
/** stored pending_action JSON → the PendingAction contract shape (null when absent or not a move) */
function pendingOf(v: unknown): z.infer<typeof PendingAction> | null {
  if (!v || typeof v !== 'object') return null;
  const p = v as Record<string, unknown>;
  const action = p.action as (typeof PENDING_MOVE_ACTIONS)[number];
  if (!PENDING_MOVE_ACTIONS.includes(action) || typeof p.userId !== 'string') return null;
  const str = (x: unknown) => (typeof x === 'string' ? x : null);
  return { action, userId: p.userId, date: str(p.date), reason: str(p.reason), remark: str(p.remark) };
}
const MOVE_STATE: Record<MoveAction, string> = {
  RESCHEDULE: 'RESCHEDULED',
  REASSIGN: 'REASSIGNED',
  CARRY_FORWARD: 'CARRIED_FORWARD',
};
const MOVE_SOURCE: Record<MoveAction, string> = {
  RESCHEDULE: 'RESCHEDULED',
  REASSIGN: 'REASSIGNED',
  CARRY_FORWARD: 'CARRY_FORWARD',
};
const notFound = () => new AppError('NOT_FOUND', 'Exception not found');
/** Load issues a hand-over made → warnings of the transfer / exit answer, one per day and rule. */
function loadWarnings(toUserId: string, load: ReturnType<typeof loadIssues>): MoveWarning[] {
  const base = { group: VISITS_GROUP.key, toUserId };
  const dup = new Map<IsoDay, string[]>();
  for (const d of load.duplicates) dup.set(d.date, [...(dup.get(d.date) ?? []), d.customerId]);
  return [
    ...load.capacity.map((x) => ({
      code: 'CAPACITY_EXCEEDED',
      params: { ...base, date: x.date, planned: x.planned, max: x.max },
    })),
    ...[...dup].map(([date, ids]) => ({
      code: 'DUPLICATE_VISIT',
      params: { ...base, date, count: ids.length, customerIds: [...new Set(ids)] },
    })),
  ];
}

const commitmentMoveWarnings = (toUserId: string, list: PlanLoadWarning[]): MoveWarning[] =>
  list.map((w) => ({
    code: w.code,
    params: { group: VISITS_GROUP.key, toUserId, date: w.date, planned: w.planned, max: w.max },
  }));

/**
 * Warnings of several receiving weeks in one answer: each month once, with everybody moved into it. A draft week counts
 * only for itself, so the highest number stands.
 */
export function mergeWarnings(list: readonly PlanLoadWarning[]): PlanLoadWarning[] {
  const by = new Map<string, PlanLoadWarning>();
  for (const w of list) {
    const key = [w.code, w.date, w.max].join('|');
    const customers = new Map([...(by.get(key)?.customers ?? []), ...w.customers].map((x) => [x.id, x]));
    const planned = Math.max(by.get(key)?.planned ?? 0, w.planned ?? 0);
    by.set(key, { ...w, planned, customers: [...customers.values()] });
  }
  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.max ?? 0) - (b.max ?? 0));
}

/**
 * Planning exceptions (PHASE8_CONTRACT §5 / §11.4): missed visits (visit moved to a CANCELLED-category state from the
 * phone), pending work (planned items of approved / running weekly plans not done by the end of their day — job),
 * absences and present-without-visits (module 5). Managers act: RESCHEDULE / REASSIGN / CARRY_FORWARD create the
 * follow-up plan item (and visit when that day is published) linked to the original (origin chain, carry-forward
 * records), CANCEL ends the work with a reason, ESCALATE moves ownership one level up (back traversal), CLOSE closes an
 * informational exception. Repeated carry-forward escalates at policy `planning.carryForwardEscalateAfter`.
 * Carry-forward goes through the approval engine when a rule on entity `carry_forward` matches.
 */
/** P11-C49: why planned work ended or closed when a visit went back to its first person (plan history, records) */
const HANDOVER_CONFLICT = 'HANDOVER_CONFLICT';
const MOVE_OR_CANCEL = new Set(['RESCHEDULE', 'REASSIGN', 'CARRY_FORWARD', 'CANCEL']);

export type ExceptionActionOption = {
  action: string;
  labels: Record<string, string>;
  reasonRequired: boolean;
  dateRequired: boolean;
  userRequired: boolean;
};

/** Active values of master exception_action (metadata.enabled ≠ false) → what each action needs and for which kinds. */
export async function exceptionActionsMaster(
  tx: Tx,
): Promise<Map<string, ExceptionActionOption & { kinds: string[] }>> {
  const out = new Map<string, ExceptionActionOption & { kinds: string[] }>();
  for (const v of (await masterValues(tx, 'exception_action')).values()) {
    const md = v.metadata;
    if (md.enabled === false) continue;
    out.set(v.code, {
      action: v.code,
      labels: v.labels,
      reasonRequired: md.reasonRequired === true,
      dateRequired: md.dateRequired === true,
      userRequired: md.userRequired === true,
      kinds: Array.isArray(md.kinds) ? md.kinds.map(String) : [],
    });
  }
  return out;
}

/** Does `to` fall in a later week than `from`? */
export function crossesWeek(from: IsoDay, to: IsoDay, weekStart: number): boolean {
  return to > periodBounds('WEEK', from, weekStart).end;
}

@Injectable()
export class ExceptionsService implements OnModuleInit {
  private readonly escalations: EscalationListener[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly plans: PlansService,
    private readonly periods: PeriodsService,
    private readonly generation: PlanGenerationService,
    private readonly entitlements: EntitlementService,
    private readonly customers: CustomersService,
    private readonly approvals: ApprovalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly hub: VisitEventsHub,
    private readonly job: PlanningMaintenanceJob,
    private readonly transfer: TransferService,
    private readonly authz: AuthzService,
  ) {}

  onModuleInit(): void {
    this.hub.onTransition((tx, e) => this.visitTransitioned(tx, e));
    // P11-C48: visits handed over at an exit or transfer bring their planned work along as a follow-up item of the new
    // person (as every other reassignment), so the new person's figures never count done-planned work without a plan
    this.transfer.register({
      ...VISITS_GROUP,
      apply: async (tx, ctx, userId, mode, toUserId, from) => {
        const before = toUserId ? await this.handOverItems(tx, userId, from) : [];
        const n = await VISITS_GROUP.apply(tx, ctx, userId, mode, toUserId, from);
        if (toUserId && before.length)
          ctx.warnings?.push(...(await this.handOverFollowUps(tx, ctx, userId, before, toUserId)));
        return n;
      },
    });
    // P11-C51: the person's last working day, for the contact of their phone before an exit or transfer
    this.transfer.useWorkingDays(async (tx, tenantId, userId, from, to) => {
      const { working } = await this.generation.calendarOf(tx, tenantId, userId, from, to);
      return working;
    });
    // review M12: a deactivated customer's future planned work ends with it (plan items in step with the visits the
    // customer module cancels); history kept, plans versioned
    this.customers.registerStatusListener((tx, ids, active) =>
      active ? Promise.resolve(0) : this.customerInactive(tx, ids),
    );
    this.plans.setOriginProvider((tx, items) => this.origins(tx, items));
    this.generation.registerInputs((tx, owner, from, to) => this.pendingInputs(tx, owner, from, to));
    this.generation.registerAfterGenerate((tx, planId, links) => this.linkInputs(tx, planId, links));
    this.approvals.registerCore('carry_forward', {
      decided: (tx, req, outcome, actor, comment) => this.approvalDecided(tx, req, outcome, actor, comment),
    });
    this.job.addStep({
      key: 'exceptions',
      order: STEP_ORDER.exceptions,
      modules: ['beat_planning'],
      run: async (tx, tenantId, day) => ({ pendingExceptions: await this.flagPending(tx, tenantId, day) }),
    });
  }

  onEscalation(l: EscalationListener): void {
    this.escalations.push(l);
  }

  // ───────────────────────────── visit transitions → item states, missed exceptions ─────────────────────────────

  private async visitTransitioned(tx: Tx, e: VisitTransitionEvent): Promise<void> {
    if (e.category !== 'DONE' && e.category !== 'CANCELLED') return;
    // handed-over work without a weekly plan of this person: no item points at the visit, only the record it waits as
    const waiting = await this.waitingOf(tx, e.visitId);
    const items = await tx.planItem.findMany({ where: { visitId: e.visitId, deletedAt: null } });
    if (!items.length && !waiting.length) return;
    // SEC8-L5: planning reacts only while the organization has the module
    if (!(await this.entitlements.enabledModules(e.tenantId)).includes('beat_planning')) return;
    const linked = [...new Set(items.flatMap((i) => [i.id, i.sourceItemId].filter((x): x is string => !!x)))];
    // the weekly item can carry the visit itself (hand-over): its daily copies are the same work
    const copies = linked.length
      ? await tx.planItem.findMany({ where: { sourceItemId: { in: linked }, deletedAt: null }, select: { id: true } })
      : [];
    const ids = [...new Set([...linked, ...copies.map((i) => i.id)])];
    const canonical = items.length ? (items[0]!.sourceItemId ?? items[0]!.id) : null;
    if (e.category === 'DONE') {
      await this.reconcileLateCompletion(tx, e, ids);
      await tx.planItem.updateMany({
        where: { id: { in: ids }, state: { in: ['PLANNED', 'PENDING', 'MISSED'] } },
        data: { state: 'EXECUTED', version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.endWaiting(tx, e, waiting, 'VISIT_COMPLETED');
      // a pending / missed exception of this work closes by itself (done late)
      if (canonical)
        await this.settleOpen(tx, e.tenantId, [{ itemId: canonical }], { reason: 'VISIT_COMPLETED', actorId: null });
      return;
    }
    // planned work that did not happen: MISSED (reason = master missed_reason; pending work never disappears)
    await tx.planItem.updateMany({
      where: { id: { in: ids }, state: { in: ['PLANNED', 'PENDING'] } },
      data: { state: 'MISSED', version: { increment: 1 }, updatedAt: new Date() },
    });
    if (waiting.length && (await this.wasCancelled(tx, e))) {
      // cancelled by somebody entitled to: the work ends with the visit (its reason stays on the visit)
      await this.endWaiting(tx, e, waiting, 'VISIT_CANCELLED');
      return;
    }
    const raised = await this.raise(tx, {
      tenantId: e.tenantId,
      kind: 'MISSED',
      userId: e.userId,
      customerId: e.customerId,
      visitId: e.visitId,
      // work that waited has no item of this person; the exception finds it through the visit's record
      planItemId: waiting.length ? null : canonical,
      date: e.plannedDate,
      reasonCode: e.missedReason,
      remark: e.notes,
      source: 'SYNC',
      createdBy: e.actorUserId,
    });
    // now decided through the exception, no longer waiting for a plan
    if (raised) await this.endWaiting(tx, e, waiting, 'VISIT_MISSED');
  }

  /**
   * Records that wait for a weekly plan and name this visit, locked (hand-over without a plan). Found by the visit
   * alone: whoever the record names, the work ends with its visit.
   */
  private async waitingOf(tx: Tx, visitId: string): Promise<CarryForwardRecord[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM carry_forward_records
       WHERE from_visit_id = ${visitId}::uuid AND to_item_id IS NULL AND closed_at IS NULL AND decision <> 'FOLLOW_UP'
       ORDER BY id FOR UPDATE`;
    if (!rows.length) return [];
    return tx.carryForwardRecord.findMany({ where: { id: { in: rows.map((r) => r.id) } } });
  }

  /** Did the visit get here through the workflow's cancel action (not by being missed)? */
  private async wasCancelled(tx: Tx, e: VisitTransitionEvent): Promise<boolean> {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    return !!wf?.definition.transitions.some(
      (t) => t.action === SYSTEM_CANCEL_ACTION && t.from === e.from && t.to === e.to,
    );
  }

  /** Waiting records end with their visit: closed (history kept), a reassignment waiting for approval is withdrawn. */
  private async endWaiting(
    tx: Tx,
    e: Pick<VisitTransitionEvent, 'tenantId' | 'visitId' | 'missedReason' | 'notes' | 'to'> & {
      actorUserId: string | null;
    },
    records: CarryForwardRecord[],
    reason: 'VISIT_COMPLETED' | 'VISIT_CANCELLED' | 'VISIT_MISSED',
  ): Promise<void> {
    for (const r of records) {
      if (r.pendingRequestId) await this.approvals.cancelCore(tx, r.pendingRequestId, e.actorUserId, e.notes);
      await tx.carryForwardRecord.update({
        where: { id: r.id },
        data: { closedAt: new Date(), pendingRequestId: null, pendingAction: Prisma.DbNull },
      });
      await this.audit.record(tx, {
        tenantId: e.tenantId,
        actorUserId: e.actorUserId,
        action: 'planning.waiting_work_closed',
        entity: 'carry_forward_record',
        entityId: r.id,
        after: { visitId: e.visitId, visitStatus: e.to, reasonCode: e.missedReason, remark: e.notes },
        reason,
      });
    }
  }

  /**
   * Open exceptions of these items, locked (each approval request before its exception, as a decision takes them). An
   * approval can start while this waits, so it looks again until nothing new appears.
   */
  private async lockOpen(tx: Tx, itemIds: string[]): Promise<{ id: string; request: string | null }[]> {
    if (!itemIds.length) return [];
    const locked = new Set<string>();
    for (;;) {
      const rows = await tx.$queryRaw<{ request: string }[]>`
        SELECT approval_request_id::text AS request FROM exception_events
         WHERE plan_item_id = ANY(${itemIds}::uuid[]) AND status = 'OPEN' AND approval_request_id IS NOT NULL`;
      const next = rows.map((r) => r.request).filter((id) => !locked.has(id));
      if (next.length) {
        await tx.$queryRaw`SELECT 1 FROM approval_requests WHERE id = ANY(${next}::uuid[]) ORDER BY id FOR UPDATE`;
        for (const id of next) locked.add(id);
      }
      const open = await tx.$queryRaw<{ id: string; request: string | null }[]>`
        SELECT id::text, approval_request_id::text AS request FROM exception_events
         WHERE plan_item_id = ANY(${itemIds}::uuid[]) AND status = 'OPEN' ORDER BY id FOR UPDATE`;
      if (open.every((x) => !x.request || locked.has(x.request))) return open;
    }
  }

  /**
   * The visits of these planned items (weekly items and their daily copies), locked. One order for everybody who moves
   * planned work: approval requests, exceptions, visits, waiting records, items, plans of the new person.
   */
  private async lockVisits(tx: Tx, itemIds: string[]): Promise<void> {
    if (itemIds.length)
      await tx.$queryRaw`
        SELECT 1 FROM visits WHERE id IN (
          SELECT visit_id FROM plan_items WHERE visit_id IS NOT NULL
             AND (id = ANY(${itemIds}::uuid[]) OR source_item_id = ANY(${itemIds}::uuid[])))
         ORDER BY id FOR UPDATE`;
  }

  /**
   * What is still open on work that moved on (handed over, moved by another exception, done): the exceptions close with
   * the reason and, when there is one, the new person, day and visit; approvals still waiting are cancelled (the engine
   * tells the requester). Nothing may act on that work any more. Set-based (a hand-over moves hundreds of items).
   */
  private async settleOpen(
    tx: Tx,
    tenantId: string,
    work: { itemId: string; userId?: string; date?: IsoDay; visitId?: string }[],
    x: { reason: string; actorId: string | null; comment?: string | null; except?: string },
  ): Promise<number> {
    const open = (await this.lockOpen(tx, [...new Set(work.map((w) => w.itemId))])).filter((o) => o.id !== x.except);
    if (!open.length) return 0;
    for (const o of open) if (o.request) await this.approvals.cancelCore(tx, o.request, x.actorId, x.comment ?? null);
    const ids = open.map((o) => o.id);
    await tx.$executeRaw`
      WITH w AS (
        SELECT DISTINCT ON (item) * FROM unnest(${work.map((m) => m.itemId)}::uuid[], ${work.map((m) => m.userId ?? null)}::uuid[],
          ${work.map((m) => m.date ?? null)}::date[], ${work.map((m) => m.visitId ?? null)}::uuid[]) AS u(item, usr, d, visit)),
      upd AS (
        UPDATE exception_events e SET status = 'CLOSED', actioned_at = now(), pending_action = NULL,
               approval_request_id = NULL, version = e.version + 1, updated_at = now()
          FROM w WHERE e.id = ANY(${ids}::uuid[]) AND w.item = e.plan_item_id
        RETURNING e.id, e.owner_user_id, w.usr, w.d, w.visit),
      act AS (
        INSERT INTO exception_actions (id, tenant_id, exception_id, action, params, new_user_id, new_date, new_visit_id,
                                       reason, remark, actor_user_id)
        SELECT gen_random_uuid(), ${tenantId}::uuid, upd.id, 'CLOSE', '{"auto": true}'::jsonb, upd.usr, upd.d, upd.visit,
               ${x.reason}, ${x.comment ?? null}, ${x.actorId}::uuid FROM upd)
      INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
      SELECT gen_random_uuid(), ${tenantId}::uuid, 'exception_event', upd.id::text, 'exception.close',
             jsonb_build_object('exceptionId', upd.id, 'status', 'CLOSED', 'ownerUserId', upd.owner_user_id) FROM upd`;
    await this.audit.record(tx, {
      tenantId,
      actorUserId: x.actorId,
      action: 'exception.close',
      entity: 'exception_event',
      entityId: ids.length === 1 ? ids[0]! : tenantId,
      after: { status: 'CLOSED', reason: x.reason, exceptionIds: ids },
    });
    return ids.length;
  }

  /** The work behind these exceptions (nothing for the ones about a person's day). */
  private async workOf(tx: Tx, exceptionIds: string[]): Promise<Map<string, ExceptionWork>> {
    if (!exceptionIds.length) return new Map();
    const rows = await tx.$queryRaw<(ExceptionWork & { id: string })[]>`
      SELECT e.id::text, i.id::text AS "itemId", COALESCE(i.origin_item_id, i.id)::text AS root, w.id::text AS "recordId",
             CASE WHEN e.plan_item_id IS NULL THEN w.superseded_by_id IS NULL
                  ELSE ${currentWorkSql(Prisma.sql`e.plan_item_id`)} END AS current
        FROM exception_events e ${waitedWorkSql}
        JOIN plan_items i ON i.id = COALESCE(e.plan_item_id, w.from_item_id)
       WHERE e.id = ANY(${exceptionIds}::uuid[])`;
    return new Map(rows.map(({ id, ...r }) => [id, r]));
  }

  /**
   * A visit completed offline after its work was moved (carried forward / rescheduled / reassigned — e.g. synced after
   * the week closure, review H2): the original work counts as EXECUTED, the still-planned follow-ups of that work are
   * cancelled (their open visits too) and the conflict is kept visible in the exception's history + audit.
   */
  private async reconcileLateCompletion(tx: Tx, e: VisitTransitionEvent, ids: string[]): Promise<void> {
    const moved = await tx.planItem.findMany({
      where: { id: { in: ids }, state: { in: ['CARRIED_FORWARD', 'RESCHEDULED', 'REASSIGNED'] } },
    });
    if (!moved.length) return;
    await tx.planItem.updateMany({
      where: { id: { in: moved.map((m) => m.id) } },
      data: { state: 'EXECUTED', version: { increment: 1 }, updatedAt: new Date() },
    });
    // all names of this work: a record made from a daily item (its week was cancelled) goes by the weekly item
    const roots = [
      ...new Set(
        (
          await tx.planItem.findMany({
            where: { id: { in: ids } },
            select: { id: true, originItemId: true, sourceItemId: true },
          })
        ).flatMap((i) => [i.originItemId, i.sourceItemId, i.id].filter((x): x is string => !!x)),
      ),
    ];
    const follow = await tx.planItem.findMany({
      where: {
        originItemId: { in: roots },
        id: { notIn: ids },
        deletedAt: null,
        state: { in: ['PLANNED', 'PENDING', 'MISSED'] },
        createdAt: { gte: moved.reduce((a, m) => (m.createdAt < a ? m.createdAt : a), moved[0]!.createdAt) },
      },
      select: { id: true, planId: true },
    });
    if (follow.length) {
      await this.cancelOpenVisitsOf(
        tx,
        follow.map((f) => f.id),
        e.actorUserId,
        'Done late on the original visit',
      );
      await tx.planItem.updateMany({
        where: { OR: [{ id: { in: follow.map((f) => f.id) } }, { sourceItemId: { in: follow.map((f) => f.id) } }] },
        data: { state: 'CANCELLED', version: { increment: 1 }, updatedAt: new Date() },
      });
      // open exceptions of the cancelled follow-ups close as resolved by the late completion
      await this.settleOpen(
        tx,
        e.tenantId,
        follow.map((f) => ({ itemId: f.id })),
        { reason: 'VISIT_COMPLETED', actorId: null },
      );
    }
    // a follow-up that still waits for a weekly plan must not be planned after the work was done
    await this.endWaiting(
      tx,
      e,
      await tx.carryForwardRecord.findMany({
        where: { originItemId: { in: roots }, toItemId: null, closedAt: null, decision: { not: 'FOLLOW_UP' } },
        orderBy: { id: 'asc' },
      }),
      'VISIT_COMPLETED',
    );
    const exs = await tx.exceptionEvent.findMany({ where: { planItemId: { in: moved.map((m) => m.id) } } });
    for (const ex of exs)
      await this.logAction(
        tx,
        ex,
        'LATE_COMPLETION',
        { visitId: e.visitId, followUpsCancelled: follow.map((f) => f.id) },
        { reason: 'VISIT_COMPLETED_AFTER_MOVE' },
        e.actorUserId,
      );
    await this.audit.record(tx, {
      tenantId: e.tenantId,
      actorUserId: e.actorUserId,
      action: 'planning.late_completion',
      entity: 'visit',
      entityId: e.visitId,
      after: { movedItems: moved.map((m) => m.id), followUpsCancelled: follow.map((f) => f.id) },
    });
  }

  private async customerInactive(tx: Tx, customerIds: string[]): Promise<number> {
    if (!customerIds.length) return 0;
    const rows = await tx.$queryRaw<{ plan_id: string }[]>`
      UPDATE plan_items i SET state = 'CANCELLED', version = i.version + 1, updated_at = now()
       WHERE i.customer_id = ANY(${customerIds}::uuid[]) AND i.deleted_at IS NULL AND i.state = 'PLANNED'
         AND i.date >= (now() AT TIME ZONE (SELECT t.timezone FROM tenants t
                          WHERE t.id = current_setting('app.current_tenant_id')::uuid))::date
         AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.id = i.visit_id AND v.check_in_at IS NOT NULL)
      RETURNING i.plan_id::text`;
    const plans = [...new Set(rows.map((r) => r.plan_id))];
    if (plans.length) {
      await tx.$executeRaw`UPDATE plans SET version = version + 1, updated_at = now() WHERE id = ANY(${plans}::uuid[])`;
      const [t] = await tx.$queryRaw<{ id: string }[]>`SELECT current_setting('app.current_tenant_id') AS id`;
      await this.generation.bulkTrail(tx, t!.id, plans, 'CUSTOMER_INACTIVE', null, 'Customer deactivated');
    }
    // handed-over work that waits for a weekly plan ends with its visit (which the customer module cancels)
    await this.endInactive(tx, customerIds);
    return 0;
  }

  private async endInactive(tx: Tx, customerIds: string[]): Promise<void> {
    const rows = await tx.$queryRaw<{ id: string; visit: string; status: string }[]>`
      SELECT r.id::text, v.id::text AS visit, v.status FROM carry_forward_records r JOIN visits v ON v.id = r.from_visit_id
       WHERE r.customer_id = ANY(${customerIds}::uuid[]) AND r.to_item_id IS NULL AND r.closed_at IS NULL
         AND r.decision <> 'FOLLOW_UP' AND v.status = ANY(${await this.store.openVisitStates(tx)}::text[])
       ORDER BY r.id`;
    if (!rows.length) return;
    const recs = await tx.carryForwardRecord.findMany({ where: { id: { in: rows.map((r) => r.id) } } });
    for (const r of recs)
      await this.endWaiting(
        tx,
        {
          tenantId: r.tenantId,
          // the customer module names the actor on the visit it cancels
          actorUserId: null,
          visitId: r.fromVisitId!,
          to: rows.find((x) => x.id === r.id)!.status,
          missedReason: null,
          notes: 'Customer deactivated',
        },
        [r],
        'VISIT_CANCELLED',
      );
  }

  /** Creates an exception unless the same work already has one of that kind (idempotent). */
  async raise(
    tx: Tx,
    x: {
      tenantId: string;
      kind: 'MISSED' | 'PENDING' | 'ABSENCE' | 'PRESENT_NO_VISIT' | 'PLANNED_MOVE';
      userId: string;
      customerId?: string | null;
      visitId?: string | null;
      planItemId?: string | null;
      date: IsoDay;
      reasonCode?: string | null;
      remark?: string | null;
      source: string;
      createdBy: string | null;
      replanningEventId?: string | null;
      /** default: the employee's reporting manager */
      ownerUserId?: string | null;
    },
  ): Promise<ExceptionEvent | null> {
    const existing = x.planItemId
      ? await tx.exceptionEvent.findFirst({ where: { kind: x.kind, planItemId: x.planItemId } })
      : x.visitId
        ? await tx.exceptionEvent.findFirst({ where: { kind: x.kind, visitId: x.visitId } })
        : await tx.exceptionEvent.findFirst({ where: { kind: x.kind, userId: x.userId, date: dayToDate(x.date) } });
    if (existing) return null;
    const owner = x.ownerUserId ?? (await this.store.managersOf(tx, x.userId, 1))[0];
    const ex = await tx.exceptionEvent.create({
      data: {
        tenantId: x.tenantId,
        kind: x.kind,
        userId: x.userId,
        customerId: x.customerId ?? null,
        visitId: x.visitId ?? null,
        planItemId: x.planItemId ?? null,
        date: dayToDate(x.date),
        reasonCode: x.reasonCode ?? null,
        remark: x.remark ?? null,
        ownerUserId: owner ?? null,
        source: x.source,
        createdBy: x.createdBy,
        replanningEventId: x.replanningEventId ?? null,
      },
    });
    await this.audit.record(tx, {
      tenantId: x.tenantId,
      actorUserId: x.createdBy,
      action: 'exception.raised',
      entity: 'exception_event',
      entityId: ex.id,
      after: { kind: ex.kind, userId: ex.userId, date: x.date, reasonCode: ex.reasonCode },
    });
    await this.notify(
      tx,
      x.tenantId,
      `exception.${x.kind.toLowerCase()}`,
      [owner].filter((u): u is string => !!u),
      {
        exceptionId: ex.id,
        userId: ex.userId,
        customerId: ex.customerId,
        date: x.date,
      },
    );
    return ex;
  }

  /** In-app notification request (outbox; the push / e-mail adapters consume it). */
  async notify(tx: Tx, tenantId: string, template: string, recipients: string[], data: Record<string, unknown>) {
    if (!recipients.length) return;
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'notification',
      aggregateId:
        [data.exceptionId, data.issueId, data.replanningEventId, data.planId].find(
          (x): x is string => typeof x === 'string',
        ) ?? tenantId,
      eventType: 'planning.notification',
      payload: { template, recipients: [...new Set(recipients)], data },
    });
  }

  /**
   * Job step: planned VISIT items of approved / running weekly plans dated in the last 7 days before `day`, still
   * PLANNED (not executed, missed or moved) → PENDING exception + item state PENDING (canonical = the weekly item).
   */
  async flagPending(tx: Tx, tenantId: string, day: IsoDay): Promise<number> {
    const back = intPolicy(await this.store.policyOf(tx, tenantId, null), 'pendingLookbackDays');
    return this.flagPendingBulk(tx, tenantId, addDays(day, -back), addDays(day, -1));
  }

  /**
   * Bulk PENDING exceptions for still-PLANNED weekly VISIT items dated `from`..`to` (approved / running / done plans),
   * skipping work that already has a PENDING or an OPEN exception. One statement: exceptions, item states (weekly item
   * and its daily copies), one notification per manager. Idempotent (unique per item + kind).
   */
  async flagPendingBulk(tx: Tx, tenantId: string, from: IsoDay, to: IsoDay): Promise<number> {
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      WITH cand AS (
        SELECT i.id, i.user_id, i.customer_id, i.date,
               COALESCE(i.visit_id, (SELECT d.visit_id FROM plan_items d WHERE d.source_item_id = i.id
                   AND d.deleted_at IS NULL AND d.visit_id IS NOT NULL LIMIT 1)) AS visit_id
          FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.deleted_at IS NULL
               -- SEC10-2 M2: weekly items, and items of own daily plans (in no weekly plan; daily copies of weekly items
               -- are never counted twice)
               AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`p`)}
         WHERE i.tenant_id = ${tenantId}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
           AND i.state = 'PLANNED' AND i.user_id IS NOT NULL
           AND i.date BETWEEN ${from}::date AND ${to}::date
           AND EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                        WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                          AND s ->> 'category' IN ('IN_PROGRESS', 'DONE'))
           AND NOT EXISTS (SELECT 1 FROM exception_events e WHERE e.plan_item_id = i.id
                            AND (e.kind = 'PENDING' OR e.status = 'OPEN'))),
      ins AS (
        INSERT INTO exception_events (id, tenant_id, kind, user_id, customer_id, visit_id, plan_item_id, date,
                                      owner_user_id, source)
        SELECT gen_random_uuid(), ${tenantId}::uuid, 'PENDING', c.user_id, c.customer_id, c.visit_id, c.id, c.date,
               -- owner = the nearest manager, the same resolution as raise() (store.managersOf(user, 1)[0]) — L8
               u.reports_to_user_id, 'JOB'
          FROM cand c JOIN users u ON u.id = c.user_id
        ON CONFLICT DO NOTHING
        RETURNING id, plan_item_id, owner_user_id),
      upd AS (
        UPDATE plan_items x SET state = 'PENDING', version = x.version + 1, updated_at = now()
         WHERE x.deleted_at IS NULL AND x.state = 'PLANNED'
           AND (x.id IN (SELECT plan_item_id FROM ins) OR x.source_item_id IN (SELECT plan_item_id FROM ins))
        RETURNING x.id),
      notif AS (
        INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
        SELECT gen_random_uuid(), ${tenantId}::uuid, 'notification', ins.owner_user_id::text, 'planning.notification',
               jsonb_build_object('template', 'exception.pending', 'recipients', jsonb_build_array(ins.owner_user_id),
                                  'data', jsonb_build_object('count', count(*), 'from', ${from}::text, 'to', ${to}::text))
          FROM ins WHERE ins.owner_user_id IS NOT NULL GROUP BY ins.owner_user_id
        RETURNING id)
      SELECT (SELECT count(*) FROM ins)::int AS n, (SELECT count(*) FROM upd)::int AS u, (SELECT count(*) FROM notif)::int AS m`;
    const n = r?.n ?? 0;
    if (n)
      await this.audit.record(tx, {
        tenantId,
        actorUserId: null,
        action: 'exception.pending_flagged',
        entity: 'exception_event',
        entityId: tenantId,
        after: { from, to, count: n },
      });
    return n;
  }

  /**
   * Week closure (P.2 step 8): open MISSED / PENDING / ABSENCE work dated `from`..`to` (no approval waiting) is carried
   * forward by the system to the same weekday `shift` days later (not before `today`), same employee: carry-forward
   * records (chain count), exception ACTIONED + action CARRY_FORWARD (`params.auto`), original items CARRIED_FORWARD;
   * the work is added at once to the employee's live weekly plan of that week when it exists, else it waits as that
   * week's generation input. Chains reaching the organization's `carryForwardEscalateAfter` escalate. Bulk SQL.
   */
  async carryForwardBulk(
    tx: Tx,
    tenantId: string,
    from: IsoDay,
    to: IsoDay,
    actorId: string | null,
    shift: number,
    today: IsoDay,
  ): Promise<{
    carried: number;
    kept: number;
    overCapacity: number;
    duplicates: number;
    /** weekly plans with a month beyond its approved commitment (P11-C75) */
    overCommitment: number;
    visitsCancelled: number;
  }> {
    const none = { carried: 0, kept: 0, overCapacity: 0, duplicates: 0, overCommitment: 0, visitsCancelled: 0 };
    // open work of the week; inactive customers / employees keep their exception OPEN for a person to decide (H2)
    // (so does work that moved on, was done or cancelled meanwhile: it is not carried a second time)
    const open = await tx.$queryRaw<{ id: string; user_id: string; d: Date; work: string; movable: boolean }[]>`
      SELECT e.id::text, e.user_id::text, GREATEST(e.date + ${shift}::int, ${today}::date) AS d,
             COALESCE(e.plan_item_id, e.id)::text AS work,
             (u.status = 'ACTIVE' AND (c.id IS NULL OR (c.deleted_at IS NULL AND ${customerActiveSql(Prisma.sql`c`)}))
              AND CASE WHEN e.plan_item_id IS NULL THEN w.superseded_by_id IS NULL
                       ELSE ${currentWorkSql(Prisma.sql`e.plan_item_id`)} END) AS movable
        FROM exception_events e JOIN users u ON u.id = e.user_id LEFT JOIN customers c ON c.id = e.customer_id
        ${waitedWorkSql}
       WHERE e.tenant_id = ${tenantId}::uuid AND e.status = 'OPEN' AND e.kind IN ('MISSED', 'PENDING', 'ABSENCE')
         AND (e.plan_item_id IS NOT NULL OR w.id IS NOT NULL) AND e.approval_request_id IS NULL
         AND e.date BETWEEN ${from}::date AND ${to}::date
         -- a move of the same work that waits for a decision comes first
         AND NOT EXISTS (SELECT 1 FROM exception_events o WHERE o.plan_item_id = e.plan_item_id AND o.id <> e.id
                            AND o.status = 'OPEN' AND o.approval_request_id IS NOT NULL)
       ORDER BY e.created_at DESC, e.id`;
    // two open exceptions of the same work (absent, then missed) are one piece of work: the latest carries it
    const works = new Set<string>();
    const movable = open.filter((o) => o.movable && !works.has(o.work) && works.add(o.work));
    const kept = open.filter((o) => !o.movable).length;
    if (!movable.length) return { ...none, kept };
    const org = await this.plans.systemCtx(tx, tenantId, actorId);
    // the new day = the employee's first working day on or after (same weekday + shift, not before today)
    const newDate = new Map<string, IsoDay>();
    const byUser = new Map<string, typeof movable>();
    for (const o of movable) byUser.set(o.user_id, [...(byUser.get(o.user_id) ?? []), o]);
    // calendars of all employees in a fixed number of queries (10 000 employees at closure)
    const allDays = movable.map((o) => dateToDay(o.d)).sort();
    const cals = await this.generation.calendarsOf(
      tx,
      tenantId,
      [...byUser.keys()],
      allDays[0]!,
      addDays(allDays[allDays.length - 1]!, 21),
    );
    for (const [u, list] of byUser) {
      const days = [...(cals.get(u) ?? [])].sort();
      for (const o of list) {
        const d = dateToDay(o.d);
        newDate.set(o.id, days.find((x) => x >= d) ?? d);
      }
    }
    const ids = movable.map((o) => o.id);
    const dates = ids.map((i) => newDate.get(i)!);
    for (const d of new Set(dates)) await this.periods.ensure(tx, tenantId, 'WEEK', d, org.settings.weekStart);
    const remark = 'Week closure';
    const pol = await this.store.policyOf(tx, tenantId, null);
    const limit = escalateAfterOf(pol);
    // One statement, driven by the week's open exceptions (rows with planner statistics) — never by rows written
    // earlier in this transaction: record ids and new item ids are generated up front, the new items go into the live
    // weekly plan of the target week (sequence appended per day; none → the record waits for that week's generation).
    const [r] = await tx.$queryRaw<
      {
        n: number;
        hot: string[] | null;
        new_items: string[] | null;
        plans: string[] | null;
        originals: string[] | null;
      }[]
    >`
      WITH nd AS (SELECT * FROM unnest(${ids}::uuid[], ${dates}::date[]) AS nd(id, d)),
      ex AS (
        SELECT e.id, e.user_id, e.customer_id, e.plan_item_id, e.date, e.reason_code, e.visit_id, w.id AS waited_id,
               COALESCE(i.origin_item_id, i.id) AS root, p.period_id, nd.d AS new_date,
               (SELECT pp.id FROM planning_periods pp WHERE pp.tenant_id = ${tenantId}::uuid AND pp.kind = 'WEEK'
                   AND pp.start_date <= nd.d AND pp.end_date >= nd.d LIMIT 1) AS new_period_id,
               i.beat_id, i.purpose, i.priority, i.time_from, i.time_to, i.expected_outcome
          FROM exception_events e JOIN nd ON nd.id = e.id ${waitedWorkSql}
          JOIN plan_items i ON i.id = COALESCE(e.plan_item_id, w.from_item_id) JOIN plans p ON p.id = i.plan_id
         WHERE e.status = 'OPEN' AND e.approval_request_id IS NULL
         FOR UPDATE OF e),
      prior AS (
        SELECT r.origin_item_id, count(*) AS n, count(*) FILTER (WHERE r.decision = 'CARRY_FORWARD') AS cf
          FROM carry_forward_records r
         WHERE r.origin_item_id IN (SELECT root FROM ex) GROUP BY r.origin_item_id),
      plan AS (
        SELECT DISTINCT ON (ex.id) ex.id AS ex_id, p.id AS plan_id
          FROM ex JOIN plans p ON p.owner_user_id = ex.user_id AND p.kind = 'WEEK' AND p.period_id = ex.new_period_id
                               AND p.deleted_at IS NULL
         WHERE NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                            WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                              AND s ->> 'category' IN ('CANCELLED', 'DONE'))
         ORDER BY ex.id, p.created_at DESC),
      tgt AS (
        SELECT plan.ex_id, plan.plan_id, gen_random_uuid() AS item_id,
               row_number() OVER (PARTITION BY plan.plan_id, ex.new_date ORDER BY ex.date, ex.id) AS rn
          FROM plan JOIN ex ON ex.id = plan.ex_id),
      newitems AS (
        INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, beat_id, date, sequence,
                                time_from, time_to, purpose, priority, expected_outcome, source, origin_item_id, created_by)
        SELECT tgt.item_id, ${tenantId}::uuid, tgt.plan_id, 'VISIT', ex.user_id, ex.customer_id, ex.beat_id, ex.new_date,
               COALESCE((SELECT max(sequence) FROM plan_items s WHERE s.plan_id = tgt.plan_id AND s.date = ex.new_date
                           AND s.deleted_at IS NULL), 0) + tgt.rn,
               ex.time_from, ex.time_to, ex.purpose, ex.priority, ex.expected_outcome, 'CARRY_FORWARD', ex.root,
               ${actorId}::uuid
          FROM tgt JOIN ex ON ex.id = tgt.ex_id
        RETURNING id, plan_id),
      recs AS (
        INSERT INTO carry_forward_records (id, tenant_id, origin_item_id, from_item_id, to_item_id, exception_id, decision,
                                           customer_id, original_user_id, original_date, original_period_id, new_user_id,
                                           new_date, new_period_id, reason_code, remark, chain_count, actor_user_id,
                                           from_visit_id, purpose_code)
        SELECT gen_random_uuid(), ${tenantId}::uuid, ex.root, ex.plan_item_id, tgt.item_id, ex.id, 'CARRY_FORWARD',
               ex.customer_id, ex.user_id, ex.date, ex.period_id, ex.user_id, ex.new_date, ex.new_period_id,
               ex.reason_code, ${remark}, COALESCE(prior.n, 0) + 1, ${actorId}::uuid,
               CASE WHEN ex.plan_item_id IS NULL THEN ex.visit_id END,
               CASE WHEN ex.plan_item_id IS NULL THEN ex.purpose END
          FROM ex LEFT JOIN prior ON prior.origin_item_id = ex.root LEFT JOIN tgt ON tgt.ex_id = ex.id
        RETURNING id, exception_id, new_date, new_user_id, chain_count),
      waited AS (
        UPDATE carry_forward_records o SET superseded_by_id = recs.id
          FROM recs JOIN ex ON ex.id = recs.exception_id WHERE o.id = ex.waited_id),
      items AS (
        UPDATE plan_items x SET state = 'CARRIED_FORWARD', version = x.version + 1, updated_at = now()
         WHERE x.deleted_at IS NULL AND x.state IN ('PLANNED', 'MISSED', 'PENDING')
           AND (x.id IN (SELECT plan_item_id FROM ex) OR x.source_item_id IN (SELECT plan_item_id FROM ex))
        RETURNING x.id),
      exu AS (
        UPDATE exception_events e SET status = 'ACTIONED', actioned_at = now(), version = e.version + 1, updated_at = now()
         WHERE e.id IN (SELECT id FROM ex) RETURNING e.id),
      acts AS (
        INSERT INTO exception_actions (id, tenant_id, exception_id, action, params, new_user_id, new_date, remark,
                                       actor_user_id)
        SELECT gen_random_uuid(), ${tenantId}::uuid, recs.exception_id, 'CARRY_FORWARD',
               jsonb_build_object('auto', true, 'weekClosure', true, 'carryForwardRecordId', recs.id,
                                  'chainCount', recs.chain_count),
               recs.new_user_id, recs.new_date, ${remark}, ${actorId}::uuid
          FROM recs RETURNING id),
      notes AS (
        -- grouped notifications to the employees
        INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
        SELECT gen_random_uuid(), ${tenantId}::uuid, 'notification', recs.new_user_id::text, 'planning.notification',
               jsonb_build_object('template', 'planning.carry_forward', 'recipients', jsonb_build_array(recs.new_user_id),
                                  'data', jsonb_build_object('count', count(*), 'auto', true,
                                                            'date', min(recs.new_date)::text))
          FROM recs GROUP BY recs.new_user_id RETURNING id)
      SELECT (SELECT count(*) FROM recs)::int AS n,
             (SELECT array_agg(ex.id::text) FROM ex LEFT JOIN prior ON prior.origin_item_id = ex.root
               WHERE ${limit}::int > 0 AND COALESCE(prior.cf, 0) + 1 >= ${limit}::int) AS hot,
             (SELECT array_agg(id::text) FROM newitems) AS new_items,
             (SELECT array_agg(DISTINCT plan_id::text) FROM newitems) AS plans,
             (SELECT array_agg(plan_item_id::text) FROM ex WHERE plan_item_id IS NOT NULL) AS originals,
             (SELECT count(*) FROM items)::int AS i,
             (SELECT count(*) FROM exu)::int AS e, (SELECT count(*) FROM acts)::int AS a,
             (SELECT count(*) FROM notes)::int AS o`;
    const n = r?.n ?? 0;
    if (!n) return { ...none, kept };
    const newItems = r?.new_items ?? [];
    const weekPlans = r?.plans ?? [];
    // the moved work also reaches live daily plans of its new day (published → visits), review H2
    const dayPlans = await this.generation.toDailyPlans(tx, tenantId, newItems, actorId);
    // the original open visits (not checked in) are cancelled in bulk by the visit workflow (review H2)
    const visitsCancelled = await this.cancelOpenVisitsOf(
      tx,
      r?.originals ?? [],
      actorId,
      'Carried forward at week close',
    );
    await this.settleOpen(
      tx,
      tenantId,
      (r?.originals ?? []).map((itemId) => ({ itemId })),
      { reason: 'WORK_MOVED', actorId },
    );
    // versions + trail of every plan the closure added work to
    const touched = [...weekPlans, ...dayPlans];
    const added = await tx.$queryRaw<PlacedVisit[]>`
      SELECT plan_id::text AS "planId", date::text AS date, customer_id::text AS "customerId"
        FROM plan_items WHERE id = ANY(${newItems}::uuid[])`;
    const beyond = await this.plans.commitmentWarnings(tx, added);
    if (touched.length) {
      await tx.$executeRaw`
        UPDATE plans SET version = version + 1, updated_at = now() WHERE id = ANY(${touched}::uuid[])`;
      await this.generation.bulkTrail(
        tx,
        tenantId,
        touched,
        'CARRY_FORWARD_IN',
        actorId,
        'Week closure carry-forward',
        beyond,
      );
    }
    // capacity / duplicates are warnings (never skip carried work)
    const [w] = weekPlans.length
      ? await tx.$queryRaw<{ over: number; dup: number }[]>`
          WITH d AS (
            SELECT i.plan_id, i.date, count(*) AS n, count(*) - count(DISTINCT i.customer_id) AS dup
              FROM plan_items i
             WHERE i.plan_id = ANY(${weekPlans}::uuid[]) AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
               AND i.state = ANY(${LIVE_ITEM_STATES}::text[])
             GROUP BY i.plan_id, i.date)
          SELECT count(*) FILTER (WHERE n > ${capacityOf(pol)}::int)::int AS over,
                 COALESCE(sum(dup), 0)::int AS dup FROM d`
      : [];
    // escalation of chains at the organization limit
    for (const id of r?.hot ?? []) {
      const ex = await tx.exceptionEvent.findUniqueOrThrow({ where: { id } });
      await this.escalate(tx, tenantId, ex, actorId, 'CARRY_FORWARD_LIMIT', 'Week closure', true);
    }
    await this.audit.record(tx, {
      tenantId,
      actorUserId: actorId,
      action: 'exception.carry_forward_bulk',
      entity: 'exception_event',
      entityId: tenantId,
      after: { from, to, count: n, shift },
    });
    return {
      carried: n,
      kept,
      overCapacity: w?.over ?? 0,
      duplicates: pol.allowDuplicateVisits ? 0 : (w?.dup ?? 0),
      overCommitment: beyond.size,
      visitsCancelled,
    };
  }

  /** Open (not checked-in) visits of the items and their daily copies → the visit workflow's `cancel` (bulk). */
  async cancelOpenVisitsOf(tx: Tx, itemIds: string[], actorId: string | null, note: string): Promise<number> {
    if (!itemIds.length) return 0;
    const wf = await loadPublishedWorkflow(tx, 'visit');
    if (!wf) return 0;
    let n = 0;
    for (const t of wf.definition.transitions.filter((x) => x.action === 'cancel'))
      n += await tx.$executeRaw`
        UPDATE visits v SET status = ${t.to}, notes = COALESCE(v.notes, ${note}), version = v.version + 1,
               updated_by = ${actorId}::uuid, updated_at = now()
          FROM plan_items i
         WHERE (i.id = ANY(${itemIds}::uuid[]) OR i.source_item_id = ANY(${itemIds}::uuid[]))
           AND i.visit_id = v.id AND v.status = ${t.from} AND v.check_in_at IS NULL AND v.deleted_at IS NULL`;
    return n;
  }

  // ───────────────────────────── reads ─────────────────────────────

  private exSql(c: PlanCtx, alias = 'e'): Prisma.Sql {
    if (seesAll(c.visible)) return Prisma.sql`TRUE`;
    const a = Prisma.raw(alias);
    return Prisma.sql`(${a}.owner_user_id = ${c.actorId}::uuid OR ${this.store.scope.sql(c.visible, Prisma.sql`${a}.user_id`)})`;
  }

  private async load(tx: Tx, c: PlanCtx, id: string, lock = false): Promise<ExceptionEvent> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT e.id::text FROM exception_events e WHERE e.id = ${id}::uuid AND ${this.exSql(c)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!r) throw notFound();
    return tx.exceptionEvent.findUniqueOrThrow({ where: { id } });
  }

  async rows(tx: Tx, list: ExceptionEvent[]) {
    if (!list.length) return [];
    const uids = [...new Set(list.flatMap((e) => [e.userId, e.ownerUserId].filter((x): x is string => !!x)))];
    const users = await tx.user.findMany({ where: { id: { in: uids } }, select: { id: true, name: true } });
    const cust = await tx.customer.findMany({
      where: { id: { in: list.map((e) => e.customerId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const un = new Map(users.map((u) => [u.id, u.name]));
    const cn = new Map(cust.map((u) => [u.id, u.name]));
    const work = await this.workOf(
      tx,
      list.map((e) => e.id),
    );
    const counts = await tx.$queryRaw<{ o: string; n: bigint }[]>`
      SELECT origin_item_id::text AS o, count(*) FILTER (WHERE decision = 'CARRY_FORWARD') AS n FROM carry_forward_records
       WHERE origin_item_id = ANY(${[...new Set([...work.values()].map((w) => w.root))]}::uuid[]) GROUP BY origin_item_id`;
    const cm = new Map(counts.map((r) => [r.o, Number(r.n)]));
    const last = await tx.$queryRaw<{ e: string; action: string }[]>`
      SELECT DISTINCT ON (exception_id) exception_id::text AS e, action FROM exception_actions
       WHERE exception_id = ANY(${list.map((e) => e.id)}::uuid[]) ORDER BY exception_id, created_at DESC, id DESC`;
    const lm = new Map(last.map((r) => [r.e, r.action]));
    // actions the exception offers now (master exception_action, review M9 / §11.9), escalation only with someone above
    const master = await exceptionActionsMaster(tx);
    const above = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text FROM users u
       WHERE u.id = ANY(${[...new Set(list.map((e) => e.ownerUserId ?? e.userId))]}::uuid[])
         AND u.reports_to_user_id IS NOT NULL`;
    const hasAbove = new Set(above.map((r) => r.id));
    const available = (e: ExceptionEvent) =>
      e.status !== 'OPEN' || e.approvalRequestId
        ? []
        : [...master.values()]
            .filter((m) => m.kinds.includes(e.kind))
            .filter((m) => (MOVE_OR_CANCEL.has(m.action) ? !!work.get(e.id)?.current : true))
            .filter((m) => m.action !== 'ESCALATE' || hasAbove.has(e.ownerUserId ?? e.userId))
            .map(({ kinds: _k, ...m }) => m);
    return list.map((e) => ({
      availableActions: available(e),
      id: e.id,
      kind: e.kind as 'MISSED',
      status: e.status as 'OPEN',
      userId: e.userId,
      userName: un.get(e.userId) ?? null,
      customerId: e.customerId,
      customerName: e.customerId ? (cn.get(e.customerId) ?? null) : null,
      visitId: e.visitId,
      planItemId: e.planItemId,
      date: dateToDay(e.date),
      reasonCode: e.reasonCode,
      remark: e.remark,
      ownerUserId: e.ownerUserId,
      ownerName: e.ownerUserId ? (un.get(e.ownerUserId) ?? null) : null,
      escalationLevel: e.escalationLevel,
      source: e.source,
      replanningEventId: e.replanningEventId,
      carryForwardCount: cm.get(work.get(e.id)?.root ?? '') ?? 0,
      pendingAction: pendingOf(e.pendingAction),
      approvalRequestId: e.approvalRequestId,
      lastAction: lm.get(e.id) ?? null,
      version: e.version,
      createdAt: e.createdAt.toISOString(),
      updatedAt: e.updatedAt.toISOString(),
    }));
  }

  async list(auth: AuthContext, q: In<typeof ExceptionsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.exceptionView, PERM.planReassign]);
      return this.listIn(tx, c, q);
    });
  }

  /** §11.9: totals per queue (kind + escalated) in my scope, OPEN by default, + those owned by me — one call. */
  async counts(auth: AuthContext, status?: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.exceptionView, PERM.planReassign]);
      const conds = [this.exSql(c)];
      if (status) conds.push(Prisma.sql`e.status = ${status}`);
      const rows = await tx.$queryRaw<{ kind: string; n: number; mine: number; esc: number }[]>`
        SELECT e.kind, count(*)::int AS n, count(*) FILTER (WHERE e.owner_user_id = ${c.actorId}::uuid)::int AS mine,
               count(*) FILTER (WHERE e.escalation_level > 0)::int AS esc
          FROM exception_events e WHERE ${Prisma.join(conds, ' AND ')} GROUP BY e.kind`;
      const byKind: Record<string, number> = Object.fromEntries(EXCEPTION_KINDS.map((k) => [k, 0]));
      for (const r of rows) byKind[r.kind] = r.n;
      return {
        status: status ?? null,
        byKind,
        escalated: rows.reduce((a, r) => a + r.esc, 0),
        mine: rows.reduce((a, r) => a + r.mine, 0),
        total: rows.reduce((a, r) => a + r.n, 0),
      };
    });
  }

  async listIn(tx: Tx, c: PlanCtx, q: Partial<In<typeof ExceptionsQuery>> & { page: number; pageSize: number }) {
    const conds = [this.exSql(c)];
    if (q.kind) conds.push(Prisma.sql`e.kind = ${q.kind}`);
    if (q.status) conds.push(Prisma.sql`e.status = ${q.status}`);
    if (q.userId) conds.push(Prisma.sql`e.user_id = ${q.userId}::uuid`);
    if (q.ownerUserId) conds.push(Prisma.sql`e.owner_user_id = ${q.ownerUserId}::uuid`);
    if (q.mine === 'true') conds.push(Prisma.sql`e.owner_user_id = ${c.actorId}::uuid`);
    if (q.from) conds.push(Prisma.sql`e.date >= ${q.from}::date`);
    if (q.to) conds.push(Prisma.sql`e.date <= ${q.to}::date`);
    if (q.replanningEventId) conds.push(Prisma.sql`e.replanning_event_id = ${q.replanningEventId}::uuid`);
    const where = Prisma.join(conds, ' AND ');
    const [n] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM exception_events e WHERE ${where}`;
    const ids = await tx.$queryRaw<{ id: string }[]>`
      SELECT e.id::text FROM exception_events e WHERE ${where}
       ORDER BY e.status = 'OPEN' DESC, e.date DESC, e.created_at DESC, e.id
       LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
    const list = await tx.exceptionEvent.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
    const by = new Map(list.map((e) => [e.id, e]));
    return {
      items: await this.rows(
        tx,
        ids.map((r) => by.get(r.id)!),
      ),
      total: Number(n?.n ?? 0),
    };
  }

  private async detailOf(tx: Tx, ex: ExceptionEvent) {
    const [row] = await this.rows(tx, [ex]);
    const pol = await this.store.policyOf(tx, ex.tenantId, ex.userId);
    const acts = await tx.exceptionAction.findMany({
      where: { exceptionId: ex.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const users = await tx.user.findMany({
      where: { id: { in: acts.map((a) => a.actorUserId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const un = new Map(users.map((u) => [u.id, u.name]));
    let chain: Awaited<ReturnType<ExceptionsService['recordRows']>> = [];
    const root = (await this.workOf(tx, [ex.id])).get(ex.id)?.root;
    if (root)
      chain = await this.recordRows(
        tx,
        await tx.carryForwardRecord.findMany({
          where: { originItemId: root },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
    return {
      ...row!,
      actions: acts.map((a) => ({
        id: a.id,
        action: a.action,
        params: (a.params ?? {}) as Record<string, unknown>,
        newPlanItemId: a.newPlanItemId,
        newVisitId: a.newVisitId,
        newUserId: a.newUserId,
        newDate: a.newDate ? dateToDay(a.newDate) : null,
        reason: a.reason,
        remark: a.remark,
        actorUserId: a.actorUserId,
        actorName: a.actorUserId ? (un.get(a.actorUserId) ?? null) : null,
        at: a.createdAt.toISOString(),
      })),
      chain,
      /** §11.9: the employee's carry-forward escalation threshold (how many moves before approval) */
      policy: { carryForwardEscalateAfter: escalateAfterOf(pol) },
    };
  }

  async detail(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.exceptionView, PERM.planReassign]);
      return this.detailOf(tx, await this.load(tx, c, id));
    });
  }

  /**
   * Phase 9 (§9): reassign a carry-forward that still waits for a plan (`toItemId` null) — same approval rules as an
   * exception REASSIGN (core entity carry_forward, action `reassign`); applied: a new record in the chain, the old one
   * closed (`closedAt`, `supersededById`).
   */
  async reassignWaiting(
    auth: AuthContext,
    id: string,
    input: { userId: string; date?: IsoDay; reason: string; remark?: string | null; version?: number },
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.exceptionAction]);
      const { record: r, begun } = await this.lockWaiting(tx, id);
      if (!r) throw new AppError('NOT_FOUND', 'Carry-forward not found');
      await this.store.scope.assertVisible(tx, c.visible, r.newUserId, 'Carry-forward');
      if (input.version !== undefined && input.version !== r.version)
        throw new AppError('CONFLICT', 'This work was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: r.version,
        });
      if (r.toItemId || r.closedAt)
        throw new AppError('CONFLICT', 'This work is not waiting any more', { reason: 'NOT_WAITING' });
      if (begun)
        throw new AppError('CONFLICT', 'The visit of this work has begun; the work ends with that visit', {
          reason: 'WORK_NOT_CURRENT',
        });
      if (r.pendingRequestId)
        throw new AppError('CONFLICT', 'A reassignment waits for approval', { reason: 'APPROVAL_PENDING' });
      if (input.userId === r.newUserId)
        throw invalid('Choose another employee', [{ path: 'userId', code: 'SAME_USER' }]);
      await this.store.scope.assertVisible(tx, c.visible, input.userId, 'Employee');
      const u = await tx.user.findUnique({ where: { id: input.userId }, select: { status: true } });
      if (!u || u.status !== 'ACTIVE')
        throw invalid('The employee is not active', [{ path: 'userId', code: 'INACTIVE' }]);
      const date = input.date ?? dateToDay(r.newDate);
      if (date < c.today) throw invalid('The new day is in the past', [{ path: 'date', code: 'PAST_DAY' }]);
      const params = {
        action: 'REASSIGN',
        userId: input.userId,
        date,
        reason: input.reason,
        remark: input.remark ?? null,
      };
      const req = await this.approvals.requestCore(tx, {
        auth,
        entityKey: 'carry_forward',
        record: {
          id: r.id,
          version: 0,
          title: `Reassign ${dateToDay(r.newDate)} → ${date}`,
          stateKey: 'WAITING',
          data: {
            ...params,
            fromDate: dateToDay(r.newDate),
            fromUserId: r.newUserId,
            customerId: r.customerId,
            kind: 'WAITING',
          },
          ownerUserId: r.newUserId,
          nodeId: null,
          entityVersion: 0,
        },
        workflowKey: 'carry_forward',
        workflowVersion: 1,
        transition: { from: 'OPEN', to: 'ACTIONED', action: 'reassign', labels: {} },
        comment: input.remark ?? input.reason,
      });
      if (req) {
        const saved = await tx.carryForwardRecord.update({
          where: { id: r.id },
          data: { pendingRequestId: req.requestId, pendingAction: params },
        });
        return (await this.recordRows(tx, [saved]))[0]!;
      }
      const next = await this.chainWaiting(tx, r, input.userId, date, input.reason, input.remark ?? null, auth.userId);
      return (await this.recordRows(tx, [next]))[0]!;
    });
  }

  /**
   * A waiting record under its locks, the visit it names first (as a push, a hand-over and a plan that takes waiting
   * work in lock them), and whether that visit has begun or is done: then nobody else can get the work any more.
   */
  private async lockWaiting(tx: Tx, id: string): Promise<{ record: CarryForwardRecord | null; begun: boolean }> {
    const [visit] = await tx.$queryRaw<{ status: string }[]>`
      SELECT v.status FROM visits v WHERE v.deleted_at IS NULL AND v.id = (
        SELECT r.from_visit_id FROM carry_forward_records r WHERE r.id = ${id}::uuid AND r.decision <> 'FOLLOW_UP')
         FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM carry_forward_records WHERE id = ${id}::uuid FOR UPDATE`;
    const record = await tx.carryForwardRecord.findUnique({ where: { id } });
    if (!visit) return { record, begun: false };
    const wf = await loadPublishedWorkflow(tx, 'visit');
    const category = wf?.definition.states.find((x) => x.code === visit.status)?.category;
    return { record, begun: category === 'IN_PROGRESS' || category === 'DONE' };
  }

  /** `r` as locked by `lockWaiting`, still waiting and not begun. */
  private async chainWaiting(
    tx: Tx,
    r: CarryForwardRecord,
    userId: string,
    date: IsoDay,
    reason: string,
    remark: string | null,
    actor: string | null,
  ): Promise<CarryForwardRecord> {
    const next = await tx.carryForwardRecord.create({
      data: {
        tenantId: r.tenantId,
        originItemId: r.originItemId,
        fromItemId: r.fromItemId,
        fromVisitId: r.fromVisitId,
        purposeCode: r.purposeCode,
        toItemId: null,
        exceptionId: r.exceptionId,
        decision: 'REASSIGN',
        customerId: r.customerId,
        originalUserId: r.originalUserId,
        originalDate: r.originalDate,
        originalPeriodId: r.originalPeriodId,
        newUserId: userId,
        newDate: dayToDate(date),
        newPeriodId: null,
        reasonCode: reason,
        remark,
        chainCount: r.chainCount + 1,
        actorUserId: actor,
      },
    });
    await tx.carryForwardRecord.update({
      where: { id: r.id },
      data: { closedAt: new Date(), supersededById: next.id },
    });
    // P11-C48: handed-over work waits with its visit; the visit goes along, else it stays behind without planned work
    // and the new person's plan makes a second one
    if (r.fromVisitId) {
      const [moved] = await tx.$queryRaw<{ version: number; day: string; item: string | null }[]>`
        UPDATE visits v SET user_id = ${userId}::uuid, planned_date = ${date}::date, plan_item_id = NULL,
               version = v.version + 1, updated_at = now()
          FROM (SELECT id, version, planned_date, plan_item_id FROM visits WHERE id = ${r.fromVisitId}::uuid FOR UPDATE) b
         WHERE v.id = b.id AND v.user_id = ${r.newUserId}::uuid AND v.deleted_at IS NULL
           AND v.status = ANY(${await this.store.openVisitStates(tx)}::text[])
        RETURNING b.version, b.planned_date::text AS day, b.plan_item_id::text AS item`;
      // P11-C49: the moment the visit left the first person, for their offline work that arrives later
      if (moved)
        await tx.visitEvent.create({
          data: {
            tenantId: r.tenantId,
            visitId: r.fromVisitId,
            kind: 'HANDED_OVER',
            at: new Date(),
            actorUserId: actor,
            source: 'WEB',
            data: {
              fromUserId: r.newUserId,
              // as stored: the id can come from a request in capital letters
              toUserId: next.newUserId,
              version: moved.version,
              plannedDate: moved.day,
              planItemId: moved.item,
            },
          },
        });
    }
    const cust = r.customerId
      ? await tx.customer.findUnique({ where: { id: r.customerId }, select: { name: true } })
      : null;
    await this.notify(tx, r.tenantId, 'planning.carry_forward', [userId], {
      customerName: cust?.name ?? '',
      date,
      count: 1,
      recordId: next.id,
    });
    return next;
  }

  async recordRows(tx: Tx, recs: CarryForwardRecord[]) {
    if (!recs.length) return [];
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(recs.flatMap((r) => [r.originalUserId, r.newUserId]))] } },
      select: { id: true, name: true },
    });
    const cust = await tx.customer.findMany({
      where: { id: { in: recs.map((r) => r.customerId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const periods = await tx.planningPeriod.findMany({
      where: { id: { in: recs.flatMap((r) => [r.originalPeriodId, r.newPeriodId]).filter((x): x is string => !!x) } },
    });
    const pm = new Map(periods.map((p) => [p.id, periodLabel('WEEK', dateToDay(p.startDate))]));
    const un = new Map(users.map((u) => [u.id, u.name]));
    const cn = new Map(cust.map((u) => [u.id, u.name]));
    return recs.map((r) => ({
      id: r.id,
      originItemId: r.originItemId,
      fromItemId: r.fromItemId,
      fromVisitId: r.fromVisitId,
      toItemId: r.toItemId,
      exceptionId: r.exceptionId,
      decision: r.decision,
      customerId: r.customerId,
      customerName: r.customerId ? (cn.get(r.customerId) ?? null) : null,
      originalUserId: r.originalUserId,
      originalUserName: un.get(r.originalUserId) ?? null,
      originalDate: dateToDay(r.originalDate),
      originalWeek: r.originalPeriodId ? (pm.get(r.originalPeriodId) ?? null) : null,
      newUserId: r.newUserId,
      newUserName: un.get(r.newUserId) ?? null,
      newDate: dateToDay(r.newDate),
      newWeek: r.newPeriodId ? (pm.get(r.newPeriodId) ?? null) : null,
      reasonCode: r.reasonCode,
      remark: reasonOf(r.remark).text,
      ...reasonOf(r.remark).system,
      chainCount: r.chainCount,
      actorUserId: r.actorUserId,
      pendingRequestId: r.pendingRequestId,
      pendingAction: pendingOf(r.pendingAction),
      version: r.version,
      at: r.createdAt.toISOString(),
    }));
  }

  async carryForwards(auth: AuthContext, q: In<typeof CarryForwardsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.exceptionView, PERM.planReassign, PERM.planView]);
      const conds = [
        seesAll(c.visible)
          ? Prisma.sql`TRUE`
          : this.store.scope.perGrant(
              c.visible,
              (one) => Prisma.sql`(${this.store.scope.sql(one, Prisma.sql`r.original_user_id`)}
               OR ${this.store.scope.sql(one, Prisma.sql`r.new_user_id`)})`,
            ),
      ];
      if (q.userId)
        conds.push(Prisma.sql`(r.original_user_id = ${q.userId}::uuid OR r.new_user_id = ${q.userId}::uuid)`);
      if (q.customerId) conds.push(Prisma.sql`r.customer_id = ${q.customerId}::uuid`);
      if (q.originItemId) conds.push(Prisma.sql`r.origin_item_id = ${q.originItemId}::uuid`);
      if (q.waiting !== undefined)
        conds.push(
          q.waiting ? Prisma.sql`r.to_item_id IS NULL AND r.closed_at IS NULL` : Prisma.sql`r.to_item_id IS NOT NULL`,
        );
      if (q.from) conds.push(Prisma.sql`r.original_date >= ${q.from}::date`);
      if (q.to) conds.push(Prisma.sql`r.original_date <= ${q.to}::date`);
      const where = Prisma.join(conds, ' AND ');
      const [n] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM carry_forward_records r WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id::text FROM carry_forward_records r WHERE ${where} ORDER BY r.created_at DESC, r.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const recs = await tx.carryForwardRecord.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
      const by = new Map(recs.map((r) => [r.id, r]));
      return {
        items: await this.recordRows(
          tx,
          ids.map((r) => by.get(r.id)!),
        ),
        total: Number(n?.n ?? 0),
      };
    });
  }

  // ───────────────────────────── actions ─────────────────────────────

  async act(auth: AuthContext, id: string, input: In<typeof ExceptionActionRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planReassign);
        const ex = await this.load(tx, c, id, true);
        if (ex.version !== input.version) throw versionConflict(ex.version, 'exception');
        const { version: _v, ...rest } = input;
        const notes: MoveNotes = { warnings: [] };
        const saved = await this.actIn(tx, c, ex, rest, notes);
        return { ...(await this.detailOf(tx, saved)), warnings: notes.warnings };
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * POST /admin/plans/:id/items/move (P8-B4): reassign / reschedule still-PLANNED visits of a plan (the listed items,
   * or every remaining one from today). Each move is a PLANNED_MOVE exception run through the exception move path: same
   * carry-forward record, origin link, visit cancellation, follow-up placement and approval routing (same-week
   * REASSIGN → action `reassign`; later week → `carry_forward`). One transaction; the plan gets a version row.
   */
  async moveItems(auth: AuthContext, authz: Authz, planId: string, input: In<typeof PlanItemsMoveRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planReassign);
        await this.lockMove(tx, c, planId, input);
        const plan = await this.store.load(tx, c, planId, true);
        if (plan.version !== input.version) throw versionConflict(plan.version);
        if (input.action === 'RESCHEDULE' && !input.date)
          throw invalid('Give the new day', [{ path: 'date', code: 'REQUIRED' }]);
        if (input.action === 'REASSIGN' && !input.userId)
          throw invalid('Choose the employee', [{ path: 'userId', code: 'REQUIRED' }]);
        const items = await tx.planItem.findMany({
          where: {
            planId,
            deletedAt: null,
            itemType: 'VISIT',
            state: 'PLANNED',
            date: { gte: dayToDate(c.today) },
            ...(input.itemIds ? { id: { in: input.itemIds } } : {}),
          },
          orderBy: [{ date: 'asc' }, { sequence: 'asc' }],
        });
        const found = new Set(items.map((i) => i.id));
        const missing = (input.itemIds ?? []).filter((id) => !found.has(id));
        if (missing.length)
          throw invalid(
            'Only planned visits from today can be moved',
            missing.map((id) => ({ path: `itemIds.${input.itemIds!.indexOf(id)}`, code: 'NOT_MOVABLE' })),
          );
        if (!items.length) throw invalid('Nothing planned to move', [{ path: 'itemIds', code: 'NOTHING_TO_MOVE' }]);
        const moved: ExceptionEvent[] = [];
        const later: PlacedVisit[] = [];
        for (const it of items) {
          // the canonical work is the weekly item (a daily copy points at it)
          const canon = it.sourceItemId ? await tx.planItem.findUniqueOrThrow({ where: { id: it.sourceItemId } }) : it;
          const ex = await this.raise(tx, {
            tenantId: c.tenantId,
            kind: 'PLANNED_MOVE',
            userId: canon.userId ?? plan.ownerUserId!,
            customerId: canon.customerId,
            planItemId: canon.id,
            visitId: it.visitId ?? null,
            date: dateToDay(canon.date ?? dayToDate(c.today)),
            remark: input.remark ?? null,
            reasonCode: null,
            source: 'MANUAL',
            createdBy: c.actorId,
          });
          if (!ex)
            throw new AppError('CONFLICT', 'A move of this visit is already waiting for approval', {
              reason: 'APPROVAL_PENDING',
              itemId: it.id,
            });
          moved.push(
            await this.moveIn(
              tx,
              c,
              ex,
              {
                action: input.action,
                date: input.date,
                userId: input.userId,
                reason: input.reason,
                remark: input.remark,
              },
              { warnings: [], later },
            ),
          );
        }
        const warnings = [...(await this.warnOf(tx, c.actorId, later, input.action)).values()].flat();
        // the follow-up may have landed in this same plan (reschedule in the week): continue from the stored version
        const now = await tx.plan.findUniqueOrThrow({ where: { id: plan.id } });
        const saved = await this.store.bump(tx, now, now.version, { updatedBy: c.actorId });
        await this.store.trail(tx, c.actorId, saved, 'ITEMS_MOVED', input.reason, null, {
          action: input.action,
          items: items.length,
          userId: input.userId ?? null,
          date: input.date ?? null,
        });
        return {
          moved: await this.rows(tx, moved),
          plan: await this.plans.detailOf(tx, c, authz, { ...saved, period: plan.period }),
          warnings: mergeWarnings(warnings),
        };
      },
      { timeoutMs: 120_000 },
    );
  }

  /**
   * The locks of a move of several visits, all at the start and in the order of a hand-over: the plan's own approval
   * request, what is open on the visits, the visits, then the plan and the plans that receive work, by id. Two moves
   * between the same plans in opposite directions then wait for each other. What is read here without a lock is read
   * again by the caller.
   */
  private async lockMove(
    tx: Tx,
    c: PlanCtx,
    planId: string,
    input: Pick<In<typeof PlanItemsMoveRequest>, 'itemIds' | 'userId' | 'date'>,
  ): Promise<void> {
    const plan = await this.store.load(tx, c, planId);
    if (plan.approvalRequestId)
      await tx.$queryRaw`SELECT 1 FROM approval_requests WHERE id = ${plan.approvalRequestId}::uuid FOR UPDATE`;
    const items = await tx.planItem.findMany({
      where: {
        planId,
        deletedAt: null,
        itemType: 'VISIT',
        state: 'PLANNED',
        date: { gte: dayToDate(c.today) },
        ...(input.itemIds ? { id: { in: input.itemIds } } : {}),
      },
      select: { id: true, sourceItemId: true, date: true },
    });
    const works = [...new Set(items.map((i) => i.sourceItemId ?? i.id))];
    await this.lockOpen(tx, works);
    await this.lockVisits(tx, works);
    const owner = input.userId ?? plan.ownerUserId;
    const days = input.date ? [input.date] : [...new Set(items.flatMap((i) => (i.date ? [dateToDay(i.date)] : [])))];
    const weeks = [...new Set(days.map((d) => periodBounds('WEEK', d, c.settings.weekStart).start))];
    await tx.$queryRaw`
      SELECT 1 FROM plans WHERE id = ${planId}::uuid OR id IN (
        SELECT p.id FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
         WHERE p.owner_user_id = ${owner}::uuid AND p.deleted_at IS NULL
           AND ((p.kind = 'WEEK' AND pp.start_date = ANY(${weeks}::date[]))
             OR (p.kind = 'DAY' AND pp.start_date = ANY(${days}::date[]))))
       ORDER BY id FOR UPDATE`;
  }

  /** Bulk actions (absence replanning, exception lists): each item in its own transaction, one result per item. */
  async bulk(auth: AuthContext, input: In<typeof ExceptionBulkActionRequest>) {
    const out: {
      id: string;
      ok: boolean;
      exception: unknown;
      error: { code: string; message: string; details?: unknown } | null;
      warnings?: PlanLoadWarning[];
    }[] = [];
    const { items, ...action } = input;
    const later = new Map<string, PlacedVisit[]>();
    for (const it of items) {
      try {
        // each item is its own transaction: one that lost a deadlock runs again, the others stand
        const done = await retryOnSerializationFailure(() =>
          this.prisma.withTenant(
            auth.tenantId,
            async (tx) => {
              const c = await this.store.ctx(tx, auth, PERM.planReassign);
              const e = await this.load(tx, c, it.id, true);
              if (e.version !== it.version) throw versionConflict(e.version, 'exception');
              const placed: PlacedVisit[] = [];
              const saved = await this.actIn(tx, c, e, action, { warnings: [], later: placed });
              return { exception: (await this.rows(tx, [saved]))[0]!, placed };
            },
            { timeoutMs: 60_000 },
          ),
        );
        later.set(it.id, done.placed);
        out.push({ id: it.id, ok: true, exception: done.exception, error: null });
      } catch (err) {
        // every item answers (review M10): earlier items are committed, so an unexpected error never turns the
        // whole request into a 500 — it is that item's INTERNAL_ERROR (logged)
        if (!(err instanceof AppError)) logger.error({ err, exceptionId: it.id }, 'bulk exception action failed');
        const e =
          err instanceof AppError
            ? err
            : err instanceof CommitOutcomeUnknownError
              ? new AppError('INTERNAL_ERROR', 'This item may have been processed. Reload before you repeat it.', {
                  reason: 'RESULT_UNKNOWN',
                })
              : new AppError('INTERNAL_ERROR', 'This item could not be processed');
        out.push({
          id: it.id,
          ok: false,
          exception: null,
          error: { code: e.code, message: e.message, details: e.details },
        });
      }
    }
    await this.warnBulk(auth, action.action, later, out);
    return out;
  }

  /** The moves stand already: without a count they only lack their warning. */
  private async warnBulk(
    auth: AuthContext,
    action: string,
    later: Map<string, PlacedVisit[]>,
    out: { id: string; warnings?: PlanLoadWarning[] }[],
  ): Promise<void> {
    const placed = [...later.values()].flat();
    if (!placed.length) return;
    try {
      const beyond = await retryOnSerializationFailure(() =>
        this.prisma.withTenant(auth.tenantId, (tx) => this.warnOf(tx, auth.userId, placed, action), {
          timeoutMs: 60_000,
        }),
      );
      for (const o of out) {
        // each visit with the months it was moved into
        const mine = (later.get(o.id) ?? []).flatMap((v) =>
          (beyond.get(v.planId) ?? [])
            .filter((w) => w.date.slice(0, 7) === v.date.slice(0, 7))
            .map((w) => ({ ...w, customers: w.customers.filter((x) => x.id === v.customerId) })),
        );
        if (mine.length) o.warnings = mine;
      }
    } catch (err) {
      logger.error({ err }, 'monthly commitment of moved visits could not be counted');
    }
  }

  /** The months these moves took beyond their commitment, per receiving week, each with an entry in its history. */
  private async warnOf(
    tx: Tx,
    actorId: string | null,
    placed: PlacedVisit[],
    action: string,
  ): Promise<Map<string, PlanLoadWarning[]>> {
    const beyond = await this.plans.commitmentWarnings(tx, placed);
    for (const id of [...beyond.keys()].sort()) {
      const saved = await tx.plan.update({
        where: { id },
        data: { version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.store.trail(tx, actorId, saved, 'EXCEPTION_ACTION', action, null, { warnings: beyond.get(id) });
    }
    return beyond;
  }

  /** `notes` receives what a move of the work warns about (P11-C75); a move never fails for it. */
  async actIn(
    tx: Tx,
    c: PlanCtx,
    ex: ExceptionEvent,
    a: ActionInput,
    notes: MoveNotes = { warnings: [] },
  ): Promise<ExceptionEvent> {
    if (ex.status !== 'OPEN')
      throw new AppError('INVALID_TRANSITION', 'The exception is not open', { from: ex.status, action: a.action });
    // the action must be an active value of master exception_action enabled for this kind (review M9)
    const m = (await exceptionActionsMaster(tx)).get(a.action);
    if (!m || !m.kinds.includes(ex.kind))
      throw new AppError('INVALID_TRANSITION', 'This action is not available for this exception', {
        from: ex.status,
        action: a.action,
        allowed: [...(await exceptionActionsMaster(tx)).values()]
          .filter((x) => x.kinds.includes(ex.kind))
          .map((x) => x.action),
      });
    const missing = [
      m.reasonRequired && !a.reason ? 'reason' : null,
      m.dateRequired && !a.date ? 'date' : null,
      m.userRequired && !a.userId ? 'userId' : null,
    ].filter((x): x is string => !!x);
    if (missing.length)
      throw invalid(
        'Some details are missing',
        missing.map((path) => ({ path, code: 'REQUIRED' })),
      );
    if (ex.approvalRequestId)
      throw new AppError('CONFLICT', 'A decision is waiting for approval', {
        reason: 'APPROVAL_PENDING',
        approvalRequestId: ex.approvalRequestId,
      });
    if (a.action === 'ESCALATE')
      return this.escalate(tx, c.tenantId, ex, c.actorId, a.reason ?? 'ESCALATED', a.remark ?? null);
    if (a.action === 'CLOSE' || a.action === 'CANCEL') {
      if (!a.reason) throw invalid('Give a reason', [{ path: 'reason', code: 'REQUIRED' }]);
      if (a.action === 'CANCEL') {
        const work = (await this.workOf(tx, [ex.id])).get(ex.id);
        if (!work) throw invalid('Nothing planned to cancel', [{ path: 'action', code: 'NO_PLAN_ITEM' }]);
        await this.lockVisits(tx, [work.itemId]);
        if (!(await this.takeWork(tx, ex, work, 'CANCELLED'))) throw workMoved();
        await this.cancelOpenVisit(tx, ex, c.actorId, `Cancelled: ${a.reason}`);
        await this.settleOthers(tx, c, ex, 'WORK_CANCELLED', a.reason);
      }
      const saved = await tx.exceptionEvent.update({
        where: { id: ex.id },
        data: {
          status: a.action === 'CANCEL' ? 'ACTIONED' : 'CLOSED',
          actionedAt: new Date(),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.logAction(tx, saved, a.action, {}, { reason: a.reason, remark: a.remark ?? null }, c.actorId);
      return saved;
    }
    return this.moveIn(tx, c, ex, a, notes);
  }

  /** Moves (RESCHEDULE / REASSIGN / CARRY_FORWARD) of an exception's work: approval routing, then applyMove. */
  private async moveIn(
    tx: Tx,
    c: PlanCtx,
    ex: ExceptionEvent,
    a: ActionInput,
    notes: MoveNotes,
  ): Promise<ExceptionEvent> {
    // moves: RESCHEDULE / REASSIGN / CARRY_FORWARD
    const move = a.action as MoveAction;
    const work = (await this.workOf(tx, [ex.id])).get(ex.id);
    if (!work) throw invalid('Nothing planned to move', [{ path: 'action', code: 'NO_PLAN_ITEM' }]);
    if (!work.current) throw workMoved();
    const date =
      a.date ?? (move === 'REASSIGN' ? (dateToDay(ex.date) < c.today ? c.today : dateToDay(ex.date)) : undefined);
    if (!date) throw invalid('Give the new day', [{ path: 'date', code: 'REQUIRED' }]);
    if (date < c.today) throw invalid('The new day is in the past', [{ path: 'date', code: 'PAST_DAY' }]);
    const userId = a.userId ?? (move === 'REASSIGN' ? undefined : ex.userId);
    if (!userId) throw invalid('Choose the employee', [{ path: 'userId', code: 'REQUIRED' }]);
    if (move === 'REASSIGN' && userId === ex.userId)
      throw invalid('Choose another employee', [{ path: 'userId', code: 'SAME_USER' }]);
    if (move === 'RESCHEDULE' && a.userId && a.userId !== ex.userId)
      throw invalid('Reschedule keeps the employee; use reassign', [{ path: 'userId', code: 'NOT_ALLOWED' }]);
    if (userId !== ex.userId) {
      await this.store.scope.assertVisible(tx, c.visible, userId, 'Employee');
      const u = await tx.user.findUnique({ where: { id: userId }, select: { status: true } });
      if (!u || u.status !== 'ACTIVE')
        throw invalid('The employee is not active', [{ path: 'userId', code: 'INACTIVE' }]);
    }
    const params = { action: move, date, userId, reason: a.reason ?? null, remark: a.remark ?? null };
    // SEC8-M6: a reschedule / reassign into a later week is a carry-forward for approval routing and counting;
    // P8-B4: a same-week REASSIGN asks the engine too (action `reassign`) so an organization rule can require approval
    const later = move === 'CARRY_FORWARD' || crossesWeek(dateToDay(ex.date), date, c.settings.weekStart);
    if (later || move === 'REASSIGN') {
      const req = await this.approvals.requestCore(tx, {
        auth: c.auth,
        entityKey: 'carry_forward',
        record: {
          id: ex.id,
          version: 0,
          title: `Carry forward ${dateToDay(ex.date)} → ${date}`,
          stateKey: ex.status,
          data: {
            ...params,
            fromDate: dateToDay(ex.date),
            fromUserId: ex.userId,
            customerId: ex.customerId,
            kind: ex.kind,
          },
          ownerUserId: ex.userId,
          nodeId: null,
          entityVersion: 0,
        },
        workflowKey: 'carry_forward',
        workflowVersion: 1,
        transition: { from: 'OPEN', to: 'ACTIONED', action: later ? 'carry_forward' : 'reassign', labels: {} },
        comment: a.remark ?? a.reason ?? null,
      });
      if (req) {
        const saved = await tx.exceptionEvent.update({
          where: { id: ex.id },
          data: {
            pendingAction: params,
            approvalRequestId: req.requestId,
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });
        await this.logAction(
          tx,
          saved,
          'APPROVAL_REQUESTED',
          params,
          { reason: a.reason ?? null, remark: a.remark ?? null },
          c.actorId,
        );
        return saved;
      }
    }
    const moved = await this.applyMove(tx, c, ex, move, date, userId, a.reason ?? null, a.remark ?? null, notes);
    if (!moved) throw workMoved();
    return moved;
  }

  /**
   * Ends the exception's work in this state, only while it is still current (the update itself decides, so a hand-over
   * or another move at the same moment cannot be overtaken). False = somebody was faster, nothing changed.
   */
  private async takeWork(tx: Tx, ex: ExceptionEvent, work: ExceptionWork, state: string): Promise<boolean> {
    if (work.recordId) {
      const [r] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM carry_forward_records
         WHERE id = ${work.recordId}::uuid AND superseded_by_id IS NULL FOR UPDATE`;
      return !!r;
    }
    const n = await tx.planItem.updateMany({
      where: {
        OR: [{ id: work.itemId }, { sourceItemId: work.itemId }],
        deletedAt: null,
        state: { in: OPEN_WORK_STATES },
      },
      data: { state, version: { increment: 1 }, updatedAt: new Date() },
    });
    return n.count > 0;
  }

  /** The other open exceptions of the same work end with it (absent and missed, a move waiting for approval). */
  private async settleOthers(
    tx: Tx,
    c: PlanCtx,
    ex: ExceptionEvent,
    reason: string,
    comment: string | null,
    to: { userId?: string; date?: IsoDay } = {},
  ) {
    if (!ex.planItemId) return;
    await this.settleOpen(tx, c.tenantId, [{ itemId: ex.planItemId, ...to }], {
      reason,
      comment,
      actorId: c.actorId,
      except: ex.id,
    });
  }

  /** null = the work is not current any more (moved, done or cancelled meanwhile); nothing was changed. */

  private async applyMove(
    tx: Tx,
    c: PlanCtx,
    ex: ExceptionEvent,
    move: MoveAction,
    date: IsoDay,
    userId: string,
    reason: string | null,
    remark: string | null,
    notes: MoveNotes = { warnings: [] },
  ): Promise<ExceptionEvent | null> {
    const planned = (await this.workOf(tx, [ex.id])).get(ex.id);
    if (planned) await this.lockVisits(tx, [planned.itemId]);
    // read again: a hand-over may have been faster while this waited
    const work = planned && (await this.workOf(tx, [ex.id])).get(ex.id);
    // the original work ends with the move (history keeps it)
    if (!work || !(await this.takeWork(tx, ex, work, MOVE_STATE[move]))) return null;
    const item = await tx.planItem.findUniqueOrThrow({ where: { id: work.itemId } });
    const root = work.root;
    const fromPlan = await tx.plan.findUniqueOrThrow({ where: { id: item.planId } });
    await this.cancelOpenVisit(tx, ex, c.actorId, `Moved: ${move}`);
    await this.settleOthers(tx, c, ex, 'WORK_MOVED', reason, { userId, date });
    // follow-up item in the target employee's weekly plan of that week (+ the daily plan of that day)
    // work that waited had no item of its own: nothing left a plan
    const from = !work.recordId && item.date ? { planId: item.planId, date: dateToDay(item.date) } : undefined;
    const placed = await this.placeFollowUp(tx, c, item, root, move, date, userId, from, notes.later);
    notes.warnings.push(...placed.warnings);
    const week = await this.periods.ensure(tx, c.tenantId, 'WEEK', date, c.settings.weekStart);
    const prior = await tx.carryForwardRecord.count({ where: { originItemId: root } });
    const rec = await tx.carryForwardRecord.create({
      data: {
        tenantId: c.tenantId,
        originItemId: root,
        // missed work that never had an item of this person: the item is somebody else's and keeps its own history
        ...(work.recordId
          ? { fromItemId: null, fromVisitId: ex.visitId, purposeCode: item.purpose }
          : { fromItemId: item.id }),
        toItemId: placed.weekItemId,
        exceptionId: ex.id,
        decision: move,
        customerId: item.customerId,
        originalUserId: ex.userId,
        originalDate: ex.date,
        originalPeriodId: fromPlan.periodId,
        newUserId: userId,
        newDate: dayToDate(date),
        newPeriodId: week.id,
        reasonCode: ex.reasonCode ?? reason,
        remark,
        chainCount: prior + 1,
        actorUserId: c.actorId,
      },
    });
    if (work.recordId)
      await tx.carryForwardRecord.update({ where: { id: work.recordId }, data: { supersededById: rec.id } });
    let saved = await tx.exceptionEvent.update({
      where: { id: ex.id },
      data: {
        status: 'ACTIONED',
        actionedAt: new Date(),
        pendingAction: Prisma.DbNull,
        approvalRequestId: null,
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    await tx.exceptionAction.create({
      data: {
        tenantId: c.tenantId,
        exceptionId: ex.id,
        action: move,
        params: {
          date,
          userId,
          carryForwardRecordId: rec.id,
          chainCount: rec.chainCount,
          ...(placed.warnings.length ? { warnings: placed.warnings } : {}),
        },
        newPlanItemId: placed.dayItemId ?? placed.weekItemId,
        newVisitId: placed.visitId,
        newUserId: userId,
        newDate: dayToDate(date),
        reason,
        remark,
        actorUserId: c.actorId,
      },
    });
    await this.audit.record(tx, {
      tenantId: c.tenantId,
      actorUserId: c.actorId,
      action: `exception.${move.toLowerCase()}`,
      entity: 'exception_event',
      entityId: ex.id,
      after: { date, userId, chainCount: rec.chainCount, weekItemId: placed.weekItemId },
    });
    await this.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'exception_event',
      aggregateId: ex.id,
      eventType: `exception.${move.toLowerCase()}`,
      payload: { exceptionId: ex.id, carryForwardRecordId: rec.id, newUserId: userId, newDate: date },
    });
    await this.notify(tx, c.tenantId, `planning.${move.toLowerCase()}`, [userId, ex.userId], {
      exceptionId: ex.id,
      customerId: item.customerId,
      date,
      count: 1,
    });
    // repeated carry-forward of the same work escalates (policy of the employee who now has it); every move into a
    // later week counts (SEC8-M6)
    if (move === 'CARRY_FORWARD' || crossesWeek(dateToDay(ex.date), date, c.settings.weekStart)) {
      const pol = await this.store.policyOf(tx, c.tenantId, userId);
      const [cnt] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM carry_forward_records r
         WHERE r.origin_item_id = ${root}::uuid
           AND (r.decision = 'CARRY_FORWARD' OR r.new_period_id IS DISTINCT FROM r.original_period_id)`;
      const carried = cnt?.n ?? 0;
      const limit = escalateAfterOf(pol);
      if (limit > 0 && carried >= limit) {
        saved = await this.escalate(
          tx,
          c.tenantId,
          saved,
          null,
          'CARRY_FORWARD_LIMIT',
          `Carried forward ${carried} times`,
          true,
        );
      }
    }
    return saved;
  }

  /**
   * Adds the moved work to the target plans; returns the new items (week item null = waits as next-week input) and the
   * months it takes beyond their approved commitment (P11-C75), which also stand in the weekly plan's history.
   */
  private async placeFollowUp(
    tx: Tx,
    c: PlanCtx,
    item: Pick<PlanItem, 'customerId' | 'beatId' | 'purpose' | 'priority' | 'timeFrom' | 'timeTo' | 'expectedOutcome'>,
    root: string | null,
    move: MoveAction | 'FOLLOW_UP',
    date: IsoDay,
    userId: string,
    /** the planned visit this one continues, when it ended with the move */
    from?: PlacedVisit['from'],
    /** collects the visit instead of counting its month now */
    later?: PlacedVisit[],
  ): Promise<{
    weekItemId: string | null;
    dayItemId: string | null;
    visitId: string | null;
    warnings: PlanLoadWarning[];
  }> {
    const b = periodBounds('WEEK', date, c.settings.weekStart);
    const findPlan = async (kind: 'WEEK' | 'DAY', start: IsoDay) => {
      const [p] = await tx.$queryRaw<{ id: string }[]>`
        SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
         WHERE p.kind = ${kind} AND p.owner_user_id = ${userId}::uuid AND p.deleted_at IS NULL AND pp.start_date = ${start}::date
           AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                            WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                              AND s ->> 'category' IN ('CANCELLED', 'DONE'))
         ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p`;
      return p ? await tx.plan.findUniqueOrThrow({ where: { id: p.id } }) : null;
    };
    const week = await findPlan('WEEK', b.start);
    if (!week) return { weekItemId: null, dayItemId: null, visitId: null, warnings: [] };
    const base = {
      itemType: 'VISIT' as const,
      customerId: item.customerId,
      beatId: item.beatId,
      date,
      sequence: null,
      purposeCode: item.purpose,
      priorityCode: item.priority,
      timeFrom: item.timeFrom,
      timeTo: item.timeTo,
      expectedOutcome: item.expectedOutcome,
      originItemId: root,
      userId,
    };
    const weekP = { ...week, period: await tx.planningPeriod.findUniqueOrThrow({ where: { id: week.periodId } }) };
    const src = move === 'FOLLOW_UP' ? 'FOLLOW_UP' : MOVE_SOURCE[move];
    const before = await this.plans.loadOf(tx, weekP);
    const [wi] = await this.plans.addItemsIn(tx, c, weekP, [base], src, { skipCheck: true });
    await this.plans.checkLoad(tx, c, weekP, before);
    const wsaved = await tx.plan.update({
      where: { id: week.id },
      data: { version: { increment: 1 }, updatedAt: new Date() },
    });
    const placed: PlacedVisit = { planId: week.id, date, customerId: item.customerId, from };
    if (later) later.push(placed);
    const warnings = later ? [] : ((await this.plans.commitmentWarnings(tx, [placed])).get(week.id) ?? []);
    await this.store.trail(tx, c.actorId, wsaved, 'EXCEPTION_ACTION', move, null, {
      itemId: wi!.id,
      ...(warnings.length ? { warnings } : {}),
    });
    let dayItemId: string | null = null;
    let visitId: string | null = null;
    const day = await findPlan('DAY', date);
    if (day) {
      const dayP = { ...day, period: await tx.planningPeriod.findUniqueOrThrow({ where: { id: day.periodId } }) };
      const [di] = await this.plans.addItemsIn(tx, c, dayP, [{ ...base, sourceItemId: wi!.id }], src, {
        skipCheck: true,
      });
      dayItemId = di!.id;
      const dsaved = await tx.plan.update({
        where: { id: day.id },
        data: { version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.store.trail(tx, c.actorId, dsaved, 'EXCEPTION_ACTION', move, null, { itemId: di!.id });
      if (day.publishedAt) {
        await this.generation.createVisitsFor(tx, c.tenantId, [day.id], c.actorId);
        visitId = (await tx.planItem.findUnique({ where: { id: di!.id }, select: { visitId: true } }))?.visitId ?? null;
      }
    }
    return { weekItemId: wi!.id, dayItemId, visitId, warnings };
  }

  /**
   * P11-C48: the planned work of the open visits a hand-over is about to move (read before the move), per visit: the
   * live planned item itself (weekly item, or item of an own daily plan), or the record it still waits as (handed over
   * before to a person without a weekly plan). In the order of the stops: day, stop number, time.
   */
  private async handOverItems(tx: Tx, userId: string, from: IsoDay): Promise<HandOverItem[]> {
    const open = await this.store.openVisitStates(tx);
    if (!open.length) return [];
    // the order of a decision, of a push and of a plan that takes waiting work in: approval requests (of a waiting
    // record, of an exception on this work), exceptions, visits, records
    await tx.$queryRaw`
      SELECT 1 FROM approval_requests WHERE id IN (
        SELECT pending_request_id FROM carry_forward_records
         WHERE new_user_id = ${userId}::uuid AND to_item_id IS NULL AND closed_at IS NULL AND pending_request_id IS NOT NULL)
       ORDER BY id FOR UPDATE`;
    const planned = (
      await tx.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT COALESCE(i.source_item_id, i.id)::text AS id
          FROM visits v JOIN plan_items i ON i.visit_id = v.id AND i.deleted_at IS NULL AND i.state IN ('PLANNED', 'PENDING')
         WHERE v.user_id = ${userId}::uuid AND v.deleted_at IS NULL AND v.status IN (${Prisma.join(open)})
           AND v.planned_date >= ${dayToDate(from)}`
    ).map((r) => r.id);
    await this.lockOpen(tx, planned);
    await tx.$queryRaw`
      SELECT 1 FROM visits WHERE user_id = ${userId}::uuid AND deleted_at IS NULL AND status IN (${Prisma.join(open)})
         AND planned_date >= ${dayToDate(from)} ORDER BY id FOR UPDATE`;
    const waiting = await tx.$queryRaw<
      { id: string; visit: string | null; key: string; stop: number | null; time: string | null }[]
    >`
      SELECT r.id::text, r.from_visit_id::text AS visit, r.customer_id::text || '|' || r.new_date::text AS key,
             f.sequence AS stop, f.time_from AS time
        FROM carry_forward_records r JOIN plan_items f ON f.id = r.from_item_id
       WHERE r.new_user_id = ${userId}::uuid AND r.to_item_id IS NULL AND r.closed_at IS NULL
         AND r.customer_id IS NOT NULL
       ORDER BY r.id FOR UPDATE OF r`;
    const visits = await tx.$queryRaw<
      {
        id: string;
        date: string;
        key: string;
        itemId: string | null;
        carrierId: string | null;
        stop: number | null;
        time: string | null;
      }[]
    >`
      SELECT DISTINCT ON (v.id) v.id::text, v.planned_date::text AS date,
             v.customer_id::text || '|' || v.planned_date::text AS key, w.id::text AS "itemId", i.id::text AS "carrierId",
             COALESCE(i.sequence, w.sequence, v.sequence) AS stop, COALESCE(i.time_from, w.time_from) AS time
        FROM visits v
        -- the weekly item may be cancelled (its week, after the day was published): the live daily item is still planned
        LEFT JOIN (plan_items i JOIN plan_items w ON w.id = COALESCE(i.source_item_id, i.id))
               ON i.visit_id = v.id AND i.deleted_at IS NULL AND i.state IN ('PLANNED', 'PENDING')
       WHERE v.user_id = ${userId}::uuid AND v.deleted_at IS NULL AND v.status IN (${Prisma.join(open)})
         AND v.planned_date >= ${dayToDate(from)}
       ORDER BY v.id, (i.source_item_id IS NULL) DESC`;
    // a waiting record belongs to the visit it names; one that names none, to the visit of its customer and day (as
    // publishing that day would join them)
    const named = new Map(waiting.filter((r) => r.visit).map((r) => [r.visit!, r]));
    const unnamed = new Map<string, typeof waiting>();
    for (const r of waiting) if (!r.visit) unnamed.set(r.key, [...(unnamed.get(r.key) ?? []), r]);
    const work = visits.flatMap((v): ((typeof visits)[number] & { recordId: string | null })[] => {
      if (v.itemId) return [{ ...v, recordId: null }];
      const r = named.get(v.id) ?? unnamed.get(v.key)?.shift();
      return r ? [{ ...v, recordId: r.id, stop: r.stop ?? v.stop, time: r.time }] : [];
    });
    const last = Number.MAX_SAFE_INTEGER;
    return work
      .sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          (a.stop ?? last) - (b.stop ?? last) ||
          (a.time ?? '~').localeCompare(b.time ?? '~') ||
          a.id.localeCompare(b.id),
      )
      .map((v) => ({
        visitId: v.id,
        date: v.date,
        itemId: v.itemId,
        carrierId: v.carrierId,
        recordId: v.recordId,
      }));
  }

  /**
   * The person's plans in force (not cancelled / done) of these periods, the oldest per period start, locked. A plan
   * can end while this waits for its lock, so the choice is made again under the locks until it stands.
   */
  private async plansInForce(
    tx: Tx,
    userId: string,
    kind: 'WEEK' | 'DAY',
    starts: IsoDay[],
  ): Promise<Map<IsoDay, PlanWithPeriod>> {
    const locked = new Set<string>();
    for (;;) {
      const rows = await tx.$queryRaw<{ id: string; start: string }[]>`
        SELECT DISTINCT ON (pp.start_date) p.id::text, pp.start_date::text AS start
          FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
         WHERE p.kind = ${kind} AND p.owner_user_id = ${userId}::uuid AND p.deleted_at IS NULL
           AND pp.start_date = ANY(${starts}::date[])
           AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                            WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                              AND s ->> 'category' IN ('CANCELLED', 'DONE'))
         ORDER BY pp.start_date, p.created_at`;
      const next = rows.map((r) => r.id).filter((id) => !locked.has(id));
      if (!next.length) {
        const plans = await tx.plan.findMany({ where: { id: { in: rows.map((r) => r.id) } } });
        const periods = await tx.planningPeriod.findMany({ where: { id: { in: plans.map((p) => p.periodId) } } });
        const periodById = new Map(periods.map((x) => [x.id, x]));
        const byId = new Map(plans.map((p) => [p.id, { ...p, period: periodById.get(p.periodId)! }]));
        return new Map(rows.map((r) => [r.start, byId.get(r.id)!]));
      }
      await tx.$queryRaw`SELECT 1 FROM plans WHERE id = ANY(${next}::uuid[]) ORDER BY id FOR UPDATE`;
      for (const id of next) locked.add(id);
    }
  }

  /** Work that waits for this person's weeks (no plan there yet) as day load. */
  private async waitingLoad(tx: Tx, userId: string, dates: IsoDay[]): Promise<DayLoad[]> {
    if (!dates.length) return [];
    const rows = await tx.$queryRaw<DayLoad[]>`
      SELECT r.new_date::text AS date, r.customer_id::text AS "customerId", r.new_user_id::text AS "userId"
        FROM carry_forward_records r
       WHERE r.new_user_id = ${userId}::uuid AND r.to_item_id IS NULL AND r.closed_at IS NULL
         AND r.customer_id IS NOT NULL AND r.new_date = ANY(${dates}::date[])`;
    return rows;
  }

  /**
   * P11-C48: after the hand-over moved the visits (their items are REASSIGNED): for each, a follow-up item of the new
   * person in that week's weekly plan (and the daily plan of the day), linked to the same visit — origin chain and a
   * REASSIGN carry-forward record as every other reassignment. Without a weekly plan the record waits as input of that
   * week (it names the visit, which joins the item made from it). Work that already waited is chained: the giver's
   * record closes and the new one continues it, so work handed over twice stays one visit.
   * The old items keep their state and history but no longer point at the visit. Set-based: one insert per plan, the
   * links and the records in a few statements (an exit hands over hundreds of visits in one transaction).
   * Never refused for the load; days over the limit and duplicates it makes come back as warnings.
   */
  private async handOverFollowUps(
    tx: Tx,
    ctx: { tenantId: string; actorUserId: string },
    fromUserId: string,
    before: HandOverItem[],
    toUserId: string,
  ): Promise<MoveWarning[]> {
    const moved = new Set(
      (
        await tx.visit.findMany({
          where: { id: { in: before.map((m) => m.visitId) }, userId: toUserId },
          select: { id: true },
        })
      ).map((v) => v.id),
    );
    const records = new Map(
      (
        await tx.carryForwardRecord.findMany({
          where: { id: { in: before.map((m) => m.recordId).filter((x): x is string => !!x) } },
        })
      ).map((r) => [r.id, r]),
    );
    const sourceId = (m: HandOverItem) => m.itemId ?? records.get(m.recordId!)!.fromItemId!;
    const sources = new Map(
      (
        await tx.planItem.findMany({
          where: { id: { in: before.flatMap((m) => [sourceId(m), ...(m.carrierId ? [m.carrierId] : [])]) } },
        })
      ).map((i) => [i.id, i]),
    );
    const list = before
      .filter((m) => moved.has(m.visitId) && (m.recordId || sources.get(m.carrierId!)?.state === 'REASSIGNED'))
      .map((m) => {
        const item = sources.get(sourceId(m))!;
        const record = m.recordId ? records.get(m.recordId)! : null;
        return { ...m, item, record, root: record?.originItemId ?? item.originItemId ?? item.id };
      });
    if (!list.length) return [];
    const c = await this.plans.systemCtx(tx, ctx.tenantId, ctx.actorUserId);
    const visitIds = list.map((m) => m.visitId);
    await tx.$executeRaw`
      UPDATE plan_items SET visit_id = NULL, version = version + 1, updated_at = now()
       WHERE visit_id = ANY(${visitIds}::uuid[])`;
    const weekOf = (d: IsoDay) => periodBounds('WEEK', d, c.settings.weekStart).start;
    const weeks = await this.plansInForce(tx, toUserId, 'WEEK', [...new Set(list.map((m) => weekOf(m.date)))]);
    const days = await this.plansInForce(tx, toUserId, 'DAY', [...new Set(list.map((m) => m.date))]);
    const pol = await this.store.policyOf(tx, c.tenantId, toUserId);
    const rules = { maxPerDay: capacityOf(pol), allowDuplicates: !!pol.allowDuplicateVisits };
    const warnings: MoveWarning[] = [];
    const base = ({ item: i, date, root }: (typeof list)[number]) => ({
      itemType: 'VISIT' as const,
      customerId: i.customerId,
      beatId: i.beatId,
      date,
      sequence: null,
      purposeCode: i.purpose,
      priorityCode: i.priority,
      timeFrom: i.timeFrom,
      timeTo: i.timeTo,
      expectedOutcome: i.expectedOutcome,
      originItemId: root,
      userId: toUserId,
    });
    const bump = async (p: { id: string }, n: number, beyond: PlanLoadWarning[] = []) => {
      const saved = await tx.plan.update({
        where: { id: p.id },
        data: { version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.store.trail(tx, c.actorId, saved, 'EXCEPTION_ACTION', 'REASSIGN', null, {
        handedOver: n,
        ...(beyond.length ? { warnings: beyond } : {}),
      });
    };
    const weekItem = new Map<string, string>();
    for (const [start, plan] of weeks) {
      const ms = list.filter((m) => weekOf(m.date) === start);
      const load = await this.plans.loadOf(tx, plan);
      const made = await this.plans.addItemsIn(tx, c, plan, ms.map(base), 'REASSIGNED', { skipCheck: true });
      made.forEach((it, k) => weekItem.set(ms[k]!.visitId, it.id));
      warnings.push(...loadWarnings(toUserId, loadIssues(await this.plans.loadOf(tx, plan), rules, load)));
    }
    // P11-C75: the months these weeks take beyond their approved commitment, once all of the work is in
    const beyond = await this.plans.commitmentWarnings(
      tx,
      list.flatMap((m) => {
        const plan = weekItem.has(m.visitId) && weeks.get(weekOf(m.date));
        return plan ? [{ planId: plan.id, date: m.date, customerId: m.item.customerId }] : [];
      }),
    );
    for (const [start, plan] of weeks)
      await bump(plan, list.filter((m) => weekOf(m.date) === start).length, beyond.get(plan.id));
    warnings.push(...commitmentMoveWarnings(toUserId, mergeWarnings([...beyond.values()].flat())));
    const dayItem = new Map<string, string>();
    for (const [date, plan] of days) {
      const ms = list.filter((m) => m.date === date && weekItem.has(m.visitId));
      if (!ms.length) continue;
      const made = await this.plans.addItemsIn(
        tx,
        c,
        plan,
        ms.map((m) => ({ ...base(m), sourceItemId: weekItem.get(m.visitId)! })),
        'REASSIGNED',
        { skipCheck: true },
      );
      made.forEach((it, k) => dayItem.set(ms[k]!.visitId, it.id));
      await bump(plan, ms.length);
    }
    // the visit follows its new item (the daily copy when there is one); a visit whose work waits has none yet
    const target = list.map((m) => dayItem.get(m.visitId) ?? weekItem.get(m.visitId) ?? null);
    await tx.$executeRaw`
      UPDATE plan_items i SET visit_id = x.v, updated_at = now()
        FROM unnest(${target}::uuid[], ${visitIds}::uuid[]) AS x(i, v) WHERE i.id = x.i`;
    await tx.$executeRaw`
      UPDATE visits v SET plan_item_id = x.i, version = v.version + 1, updated_at = now()
        FROM unnest(${target}::uuid[], ${visitIds}::uuid[]) AS x(i, v) WHERE v.id = x.v`;
    // one REASSIGN record per visit, chained after the records of the same origin
    const waitingDates = [...new Set(list.filter((m) => !weekItem.has(m.visitId)).map((m) => m.date))];
    const waitingBefore = await this.waitingLoad(tx, toUserId, waitingDates);
    const fromPeriod = new Map(
      (await tx.plan.findMany({ where: { id: { in: [...new Set(list.map((m) => m.item.planId))] } } })).map((p) => [
        p.id,
        p.periodId,
      ]),
    );
    const prior = new Map(
      (
        await tx.$queryRaw<{ o: string; n: number }[]>`
          SELECT origin_item_id::text AS o, count(*)::int AS n FROM carry_forward_records
           WHERE origin_item_id = ANY(${list.map((m) => m.root)}::uuid[]) GROUP BY 1`
      ).map((r) => [r.o, r.n]),
    );
    const periodOf = new Map<IsoDay, string>();
    for (const start of new Set(list.map((m) => weekOf(m.date))))
      periodOf.set(start, (await this.periods.ensure(tx, c.tenantId, 'WEEK', start, c.settings.weekStart)).id);
    const next = list.map((m) => {
      const { item: i, record: r } = m;
      const n = (prior.get(m.root) ?? 0) + 1;
      prior.set(m.root, n);
      return {
        id: randomUUID(),
        tenantId: c.tenantId,
        originItemId: m.root,
        fromItemId: i.id,
        fromVisitId: m.visitId,
        toItemId: weekItem.get(m.visitId) ?? null,
        exceptionId: r?.exceptionId ?? null,
        decision: 'REASSIGN',
        customerId: i.customerId,
        originalUserId: r?.originalUserId ?? i.userId ?? fromUserId,
        originalDate: r?.originalDate ?? i.date ?? dayToDate(m.date),
        originalPeriodId: r ? r.originalPeriodId : fromPeriod.get(i.planId)!,
        newUserId: toUserId,
        newDate: dayToDate(m.date),
        newPeriodId: periodOf.get(weekOf(m.date))!,
        reasonCode: r?.reasonCode ?? null,
        remark: HANDED_OVER,
        chainCount: n,
        actorUserId: ctx.actorUserId,
      };
    });
    await tx.carryForwardRecord.createMany({ data: next });
    // what was still open on this work (an absence, a move waiting for approval) is settled by the hand-over
    await this.settleOpen(
      tx,
      ctx.tenantId,
      list.flatMap((m) => (m.itemId ? [{ itemId: m.itemId, userId: toUserId, date: m.date, visitId: m.visitId }] : [])),
      { reason: HANDED_OVER, actorId: ctx.actorUserId },
    );
    for (const m of list)
      if (m.record?.pendingRequestId)
        await this.approvals.cancelCore(tx, m.record.pendingRequestId, ctx.actorUserId, null);
    // work that waited for the giver continues in the new record (as reassignWaiting does)
    const chained = list.flatMap((m, k) => (m.recordId ? [{ from: m.recordId, to: next[k]!.id }] : []));
    if (chained.length)
      await tx.$executeRaw`
        UPDATE carry_forward_records r SET closed_at = now(), superseded_by_id = x.n, pending_request_id = NULL,
                                           pending_action = NULL
          FROM unnest(${chained.map((x) => x.from)}::uuid[], ${chained.map((x) => x.to)}::uuid[]) AS x(o, n)
         WHERE r.id = x.o`;
    warnings.push(
      ...loadWarnings(toUserId, loadIssues(await this.waitingLoad(tx, toUserId, waitingDates), rules, waitingBefore)),
    );
    return warnings.sort((a, b) => String(a.params.date).localeCompare(String(b.params.date)));
  }

  /**
   * A visit and everything open on its work, locked before the visit changes: the approval requests of its waiting
   * records and of its open exceptions, those exceptions, the visit, its records. The order of a decision and of a
   * hand-over; a visit that ends would otherwise take its requests last and could stop a decision for good.
   */
  async lockWork(tx: Tx, visitId: string): Promise<void> {
    const items = (
      await tx.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT COALESCE(source_item_id, id)::text AS id FROM plan_items
         WHERE visit_id = ${visitId}::uuid AND deleted_at IS NULL`
    ).map((r) => r.id);
    await tx.$queryRaw`
      SELECT 1 FROM approval_requests WHERE id IN (
        SELECT pending_request_id FROM carry_forward_records
         WHERE from_visit_id = ${visitId}::uuid AND closed_at IS NULL AND pending_request_id IS NOT NULL
        UNION SELECT approval_request_id FROM exception_events
         WHERE plan_item_id = ANY(${items}::uuid[]) AND status = 'OPEN' AND approval_request_id IS NOT NULL)
       ORDER BY id FOR UPDATE`;
    await this.lockOpen(tx, items);
    await tx.$queryRaw`SELECT 1 FROM visits WHERE id = ${visitId}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM carry_forward_records
                        WHERE from_visit_id = ${visitId}::uuid AND closed_at IS NULL ORDER BY id FOR UPDATE`;
  }

  /**
   * P11-C49: a hand-over is undone for one visit, because the first person had done the work before it: the planned
   * work of whoever has the visit now ends CANCELLED, the records of the hand-overs since then close, and the first
   * person's own item (weekly item and daily copy) is planned again and carries the visit. Every plan it touches gets
   * a new version with the reason. Returns the item the visit belongs to (null: it never had one).
   */
  async returnHandedOver(
    tx: Tx,
    ctx: { tenantId: string; actorUserId: string },
    v: { visitId: string; toUserId: string; planItemId: string | null },
  ): Promise<{ planItemId: string | null; cancelledItems: string[] }> {
    const touched = new Set<string>();
    // an item, the weekly item it copies and that item's other daily copies are the same work
    const sameWork = (linked: Prisma.Sql) => Prisma.sql`i.id IN (
      SELECT x.id FROM plan_items l JOIN plan_items x
          ON x.id IN (l.id, l.source_item_id) OR x.source_item_id = COALESCE(l.source_item_id, l.id) WHERE ${linked})`;
    const cancelled = await tx.$queryRaw<{ id: string; plan: string }[]>`
      UPDATE plan_items i SET state = 'CANCELLED', visit_id = NULL, version = i.version + 1, updated_at = now()
       WHERE i.deleted_at IS NULL AND i.state IN ('PLANNED', 'PENDING')
         AND ${sameWork(Prisma.sql`l.visit_id = ${v.visitId}::uuid`)}
      RETURNING i.id::text, i.plan_id::text AS plan`;
    for (const i of cancelled) touched.add(i.plan);
    await this.settleOpen(
      tx,
      ctx.tenantId,
      cancelled.map((i) => ({ itemId: i.id, userId: v.toUserId, visitId: v.visitId })),
      { reason: HANDOVER_CONFLICT, actorId: ctx.actorUserId },
    );
    // only what followed the first person's own turn: a record that brought them the visit stays
    const records = await tx.$queryRaw<{ id: string; request: string | null }[]>`
      SELECT r.id::text, r.pending_request_id::text AS request FROM carry_forward_records r
       WHERE r.from_visit_id = ${v.visitId}::uuid AND r.closed_at IS NULL AND r.decision = 'REASSIGN'
         AND r.chain_count > COALESCE((SELECT max(m.chain_count) FROM carry_forward_records m
                                        WHERE m.from_visit_id = r.from_visit_id AND m.new_user_id = ${v.toUserId}::uuid), 0)`;
    for (const r of records) if (r.request) await this.approvals.cancelCore(tx, r.request, ctx.actorUserId, null);
    await tx.carryForwardRecord.updateMany({
      where: { id: { in: records.map((r) => r.id) } },
      data: { closedAt: new Date(), pendingRequestId: null, pendingAction: Prisma.DbNull },
    });
    const own = v.planItemId
      ? await tx.$queryRaw<{ id: string; plan: string }[]>`
          UPDATE plan_items i SET state = 'PLANNED', version = i.version + 1, updated_at = now(),
                 visit_id = CASE WHEN i.id = ${v.planItemId}::uuid THEN ${v.visitId}::uuid ELSE i.visit_id END
           WHERE i.deleted_at IS NULL AND i.state = 'REASSIGNED' AND i.user_id = ${v.toUserId}::uuid
             AND ${sameWork(Prisma.sql`l.id = ${v.planItemId}::uuid`)}
          RETURNING i.id::text, i.plan_id::text AS plan`
      : [];
    for (const i of own) touched.add(i.plan);
    for (const id of [...touched].sort()) {
      const saved = await tx.plan.update({
        where: { id },
        data: { version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.store.trail(tx, ctx.actorUserId, saved, 'EXCEPTION_ACTION', HANDOVER_CONFLICT, null, {
        visitId: v.visitId,
        returnedTo: v.toUserId,
      });
    }
    return {
      planItemId: own.some((i) => i.id === v.planItemId) ? v.planItemId : null,
      cancelledItems: cancelled.map((i) => i.id),
    };
  }

  /**
   * Phase 9 (§6.2): a follow-up visit asked at a visit's completion — a FOLLOW_UP carry-forward record, placed into
   * the owner's week plan of that date (and the day plan → a visit when that day is published) or waiting as input of
   * that week's generation. Never lost; the chain keeps the visit it came from.
   */
  async followUpVisit(
    tx: Tx,
    tenantId: string,
    actorId: string,
    f: {
      visitId: string;
      planItemId: string | null;
      customerId: string;
      userId: string;
      fromDate: IsoDay;
      date: IsoDay;
      purposeCode: string | null;
      note: string | null;
    },
  ): Promise<{ recordId: string; weekItemId: string | null; dayItemId: string | null; visitId: string | null }> {
    const item = f.planItemId ? await tx.planItem.findUnique({ where: { id: f.planItemId } }) : null;
    const root = item ? (item.originItemId ?? item.id) : null;
    const c = await this.plans.systemCtx(tx, tenantId, actorId);
    const base = item ?? {
      customerId: f.customerId,
      beatId: null,
      purpose: null,
      priority: null,
      timeFrom: null,
      timeTo: null,
      expectedOutcome: null,
    };
    const placed = await this.placeFollowUp(
      tx,
      c,
      { ...base, purpose: f.purposeCode ?? base.purpose },
      root,
      'FOLLOW_UP',
      f.date,
      f.userId,
    );
    const fromPlan = item ? await tx.plan.findUnique({ where: { id: item.planId }, select: { periodId: true } }) : null;
    const prior = root ? await tx.carryForwardRecord.count({ where: { originItemId: root } }) : 0;
    const rec = await tx.carryForwardRecord.create({
      data: {
        tenantId,
        originItemId: root,
        fromItemId: item?.id ?? null,
        fromVisitId: f.visitId,
        toItemId: placed.weekItemId,
        decision: 'FOLLOW_UP',
        customerId: f.customerId,
        originalUserId: f.userId,
        originalDate: dayToDate(f.fromDate),
        originalPeriodId: fromPlan?.periodId ?? null,
        newUserId: f.userId,
        newDate: dayToDate(f.date),
        purposeCode: f.purposeCode,
        remark: f.note,
        chainCount: prior + 1,
        actorUserId: actorId,
      },
    });
    return { recordId: rec.id, ...placed };
  }

  /**
   * The person's open visit of this work is cancelled through the visit workflow `cancel` transition: the one the
   * exception names and any its item carries (the daily copy, or the weekly item itself since a hand-over).
   */
  private async cancelOpenVisit(tx: Tx, ex: ExceptionEvent, actorId: string | null, note: string) {
    if (ex.planItemId) await this.cancelOpenVisitsOf(tx, [ex.planItemId], actorId, note);
    if (!ex.visitId) return;
    const wf = await loadPublishedWorkflow(tx, 'visit');
    if (!wf) return;
    for (const t of wf.definition.transitions.filter((x) => x.action === 'cancel'))
      await tx.$executeRaw`
        UPDATE visits SET status = ${t.to}, notes = COALESCE(notes, ${note}), version = version + 1,
               updated_by = ${actorId}::uuid, updated_at = now()
         WHERE id = ${ex.visitId}::uuid AND user_id = ${ex.userId}::uuid AND status = ${t.from} AND check_in_at IS NULL`;
  }

  /** Ownership one level up the reporting line (back traversal); 409 when nobody is above. */
  async escalate(
    tx: Tx,
    tenantId: string,
    ex: ExceptionEvent,
    actorId: string | null,
    reason: string,
    remark: string | null,
    auto = false,
  ): Promise<ExceptionEvent> {
    const chain = await this.store.managersOf(tx, ex.userId, 10);
    const idx = ex.ownerUserId ? chain.indexOf(ex.ownerUserId) : -1;
    const next = chain[idx + 1];
    if (!next) {
      if (auto) return ex;
      throw new AppError('CONFLICT', 'There is nobody above to escalate to', { reason: 'NO_HIGHER_MANAGER' });
    }
    const saved = await tx.exceptionEvent.update({
      where: { id: ex.id },
      data: {
        ownerUserId: next,
        escalationLevel: { increment: 1 },
        ...(auto ? {} : { status: 'OPEN' }),
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    await this.logAction(tx, saved, 'ESCALATE', { from: ex.ownerUserId, to: next, auto }, { reason, remark }, actorId);
    await this.notify(tx, tenantId, 'exception.escalated', [next], { exceptionId: ex.id, userId: ex.userId, reason });
    for (const l of this.escalations) await l(tx, saved, ex.ownerUserId, next, reason);
    return saved;
  }

  private async logAction(
    tx: Tx,
    ex: ExceptionEvent,
    action: string,
    params: Record<string, unknown>,
    t: { reason?: string | null; remark?: string | null },
    actorId: string | null,
  ) {
    await tx.exceptionAction.create({
      data: {
        tenantId: ex.tenantId,
        exceptionId: ex.id,
        action,
        params: params as Prisma.InputJsonValue,
        reason: t.reason ?? null,
        remark: t.remark ?? null,
        actorUserId: actorId,
      },
    });
    await this.audit.record(tx, {
      tenantId: ex.tenantId,
      actorUserId: actorId,
      action: `exception.${action.toLowerCase()}`,
      entity: 'exception_event',
      entityId: ex.id,
      after: { ...params, reason: t.reason ?? null, status: ex.status },
    });
    await this.outbox.enqueue(tx, {
      tenantId: ex.tenantId,
      aggregateType: 'exception_event',
      aggregateId: ex.id,
      eventType: `exception.${action.toLowerCase()}`,
      payload: { exceptionId: ex.id, status: ex.status, ownerUserId: ex.ownerUserId },
    });
  }

  /**
   * The person who would get the work, checked again when the move is approved: still active, and still in the range of
   * who asked for it. Otherwise the approval is refused and nothing changes: the request stays open, to be rejected.
   */
  private async assertCanTake(tx: Tx, req: ApprovalRequest, userId: string): Promise<void> {
    const refuse = (why: 'INACTIVE' | 'OUT_OF_SCOPE') =>
      new AppError('CONFLICT', 'This person cannot take over the work any more. Reject the request and choose again.', {
        reason: 'RECEIVER_NOT_AVAILABLE',
        userId,
        why,
      });
    // an exit that is being saved right now is waited for
    const [u] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM users WHERE id = ${userId}::uuid FOR SHARE`;
    if (u?.status !== 'ACTIVE') throw refuse('INACTIVE');
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: req.tenantId } });
    const { scopes } = await this.authz.resolve(tx, tenant, req.requesterUserId);
    // who asked and may not move work any more: only the person counts, the decision is the approver's
    if (!scopes.has(PERM.exceptionAction)) return;
    const seen = RequestContext.run({ ...(RequestContext.get() ?? { requestId: 'approval' }), scopes }, () =>
      this.store.scope.visible({ userId: req.requesterUserId }, PERM.exceptionAction),
    );
    if (!(await this.store.scope.isVisible(tx, seen, userId))) throw refuse('OUT_OF_SCOPE');
  }

  private async approvalDecided(
    tx: Tx,
    req: ApprovalRequest,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const ex = await tx.exceptionEvent.findFirst({ where: { id: req.recordId, approvalRequestId: req.id } });
    if (!ex) {
      // Phase 9 (§9): a direct reassignment of a waiting carry-forward record
      const { record: rec, begun } = await this.lockWaiting(tx, req.recordId);
      if (!rec || rec.pendingRequestId !== req.id) return;
      const p = (rec.pendingAction ?? {}) as {
        userId?: string;
        date?: string;
        reason?: string;
        remark?: string | null;
      };
      await tx.carryForwardRecord.update({
        where: { id: rec.id },
        data: { pendingRequestId: null, pendingAction: Prisma.DbNull },
      });
      if (outcome !== 'APPROVED' || !p.userId || !p.date) return;
      if (!begun && !rec.closedAt && !rec.toItemId) await this.assertCanTake(tx, req, p.userId);
      if (begun || rec.closedAt || rec.toItemId)
        // approved after the visit began, or the work was planned or done another way: nothing moves, the audit says why
        await this.audit.record(tx, {
          tenantId: rec.tenantId,
          actorUserId: actor,
          action: 'planning.waiting_work_kept',
          entity: 'carry_forward_record',
          entityId: rec.id,
          after: { approval: outcome, requested: p, visitId: rec.fromVisitId },
          reason: 'WORK_NOT_CURRENT',
        });
      else await this.chainWaiting(tx, rec, p.userId, p.date, p.reason ?? comment ?? '', p.remark ?? null, actor);
      return;
    }
    const p = (ex.pendingAction ?? {}) as {
      action?: string;
      date?: string;
      userId?: string;
      reason?: string | null;
      remark?: string | null;
    };
    if (outcome !== 'APPROVED' || !p.date || !p.userId) {
      const saved = await tx.exceptionEvent.update({
        where: { id: ex.id },
        data: {
          pendingAction: Prisma.DbNull,
          approvalRequestId: null,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.logAction(tx, saved, 'APPROVAL_REJECTED', { outcome }, { reason: comment }, actor);
      return;
    }
    const c = await this.plans.systemCtx(tx, ex.tenantId, actor ?? req.requesterUserId);
    const date = p.date < c.today ? c.today : p.date;
    const late = async () => {
      // approved after the work was moved, done or cancelled another way: nothing moves, the history says why
      const saved = await tx.exceptionEvent.update({
        where: { id: ex.id },
        data: {
          ...(ex.status === 'OPEN' ? { status: 'CLOSED', actionedAt: new Date() } : {}),
          pendingAction: Prisma.DbNull,
          approvalRequestId: null,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.logAction(
        tx,
        saved,
        'CLOSE',
        { approval: outcome, requested: p },
        { reason: 'WORK_NOT_CURRENT', remark: comment },
        actor,
      );
    };
    if (ex.status !== 'OPEN') return late();
    if (p.userId !== ex.userId && (await this.workOf(tx, [ex.id])).get(ex.id)?.current)
      await this.assertCanTake(tx, req, p.userId);
    // the approved move is the one requested (a reassignment stays a reassignment)
    const move: MoveAction = p.action === 'REASSIGN' || p.action === 'RESCHEDULE' ? p.action : 'CARRY_FORWARD';
    const moved = await this.applyMove(
      tx,
      c,
      { ...ex, approvalRequestId: null },
      move,
      date,
      p.userId,
      p.reason ?? null,
      p.remark ?? comment ?? null,
    );
    if (!moved) await late();
  }

  // ───────────────────────────── origin chain (PlanItem.origin), next-week inputs ─────────────────────────────

  async origins(tx: Tx, items: PlanItem[]): Promise<Map<string, unknown>> {
    const roots = [...new Set(items.map((i) => i.originItemId).filter((x): x is string => !!x))];
    const out = new Map<string, unknown>();
    if (!roots.length) return out;
    const recs = await tx.carryForwardRecord.findMany({
      where: { originItemId: { in: roots } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const rootItems = await tx.planItem.findMany({
      where: { id: { in: roots } },
      select: { id: true, date: true, userId: true, planId: true },
    });
    const users = await tx.user.findMany({
      where: { id: { in: rootItems.map((r) => r.userId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const un = new Map(users.map((u) => [u.id, u.name]));
    const ri = new Map(rootItems.map((r) => [r.id, r]));
    const byRoot = new Map<string, CarryForwardRecord[]>();
    for (const r of recs) if (r.originItemId) byRoot.set(r.originItemId, [...(byRoot.get(r.originItemId) ?? []), r]);
    for (const i of items) {
      if (!i.originItemId) continue;
      const root = ri.get(i.originItemId);
      if (!root) continue;
      const chain = byRoot.get(i.originItemId) ?? [];
      out.set(i.id, {
        itemId: root.id,
        date: root.date ? dateToDay(root.date) : null,
        userId: root.userId,
        userName: root.userId ? (un.get(root.userId) ?? null) : null,
        planId: root.planId,
        reasonCode: chain.length ? chain[chain.length - 1]!.reasonCode : null,
        carryForwardCount: chain.filter((r) => r.decision === 'CARRY_FORWARD').length,
        moves: chain.map((r) => ({
          action: r.decision,
          fromDate: dateToDay(r.originalDate),
          toDate: dateToDay(r.newDate),
          fromUserId: r.originalUserId,
          toUserId: r.newUserId,
          reasonCode: r.reasonCode,
          remark: reasonOf(r.remark).text,
          ...reasonOf(r.remark).system,
          at: r.createdAt.toISOString(),
        })),
      });
    }
    return out;
  }

  /** Moved work waiting for a week without a plan → candidates of that week's generation (ranked first). */
  private async pendingInputs(tx: Tx, owner: string, from: IsoDay, to: IsoDay): Promise<Candidate[]> {
    const found = await tx.carryForwardRecord.findMany({
      // no lower bound (review H1): work due before `from` (a week generated mid-week, a closure after the week began)
      // is placed on the first working day ≥ `from`, never lost
      where: { toItemId: null, closedAt: null, newUserId: owner, newDate: { lte: dayToDate(to) } },
      orderBy: [{ newDate: 'asc' }, { createdAt: 'asc' }],
    });
    const recs = await this.notBegun(tx, found);
    const items = await tx.planItem.findMany({
      where: { id: { in: recs.map((r) => r.fromItemId).filter((x): x is string => !!x) } },
      select: { id: true, purpose: true, priority: true, timeFrom: true, timeTo: true },
    });
    const im = new Map(items.map((i) => [i.id, i]));
    return recs
      .filter((r) => r.customerId)
      .map((r, n) => ({
        customerId: r.customerId!,
        date: dateToDay(r.newDate),
        rank: 0,
        sequence: n,
        source: MOVE_SOURCE[r.decision as MoveAction] ?? (r.decision === 'FOLLOW_UP' ? 'FOLLOW_UP' : 'CARRY_FORWARD'),
        beatId: null,
        originItemId: r.originItemId,
        recordId: r.id,
        purpose: (r.fromItemId ? im.get(r.fromItemId)?.purpose : null) ?? r.purposeCode ?? null,
        priority: (r.fromItemId ? im.get(r.fromItemId)?.priority : null) ?? null,
        timeFrom: (r.fromItemId ? im.get(r.fromItemId)?.timeFrom : null) ?? null,
        timeTo: (r.fromItemId ? im.get(r.fromItemId)?.timeTo : null) ?? null,
      }));
  }

  /**
   * Waiting work whose visit has begun (the person checked in before a weekly plan existed) or is being changed right
   * now is not planned: it ends with that visit. The visits and the records stay locked until the plan is saved, so a
   * check-in, a completion or a reassignment comes before or after it, never in between.
   */
  private async notBegun(tx: Tx, recs: CarryForwardRecord[]): Promise<CarryForwardRecord[]> {
    if (!recs.length) return recs;
    const named = recs.filter((r) => r.fromVisitId && r.decision !== 'FOLLOW_UP').map((r) => r.fromVisitId!);
    const visits = new Map(
      named.length
        ? (
            await tx.$queryRaw<{ id: string; status: string }[]>`
              SELECT id::text, status FROM visits WHERE id = ANY(${named}::uuid[]) ORDER BY id FOR UPDATE SKIP LOCKED`
          ).map((v) => [v.id, v.status])
        : [],
    );
    const wf = await loadPublishedWorkflow(tx, 'visit');
    const running = new Set(
      (wf?.definition.states ?? []).filter((s) => s.category === 'IN_PROGRESS').map((s) => s.code),
    );
    // a record can have been closed or given to somebody else since it was read; one that is being changed right now
    // waits for the next round. Locked until the plan is saved, so nobody reassigns work that gets its item here
    const still = new Set(
      (
        await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM carry_forward_records
           WHERE id = ANY(${recs.map((r) => r.id)}::uuid[]) AND to_item_id IS NULL AND closed_at IS NULL
           ORDER BY id FOR UPDATE SKIP LOCKED`
      ).map((r) => r.id),
    );
    return recs.filter((r) => {
      if (!still.has(r.id)) return false;
      if (!r.fromVisitId || r.decision === 'FOLLOW_UP') return true;
      const status = visits.get(r.fromVisitId);
      return status !== undefined && !running.has(status);
    });
  }

  /** After generation: waiting records point at the items generated for them (by record id — the date may differ). */
  private async linkInputs(tx: Tx, _planId: string, links: { recordId: string; itemId: string }[]): Promise<void> {
    if (!links.length) return;
    await tx.$executeRaw`
      UPDATE carry_forward_records r SET to_item_id = x.item_id
        FROM unnest(${links.map((l) => l.recordId)}::uuid[], ${links.map((l) => l.itemId)}::uuid[]) AS x(rec_id, item_id)
       WHERE r.id = x.rec_id AND r.to_item_id IS NULL AND r.closed_at IS NULL`;
    // P11-C48: work handed over while the person had no weekly plan is still the same open visit: it joins the item (on
    // the day the plan put it), so publishing that day finds it instead of making a second one
    const visits = await tx.$queryRaw<{ v: string; i: string }[]>`
      SELECT v.id::text AS v, i.id::text AS i
        FROM unnest(${links.map((l) => l.recordId)}::uuid[], ${links.map((l) => l.itemId)}::uuid[]) AS x(rec_id, item_id)
        JOIN carry_forward_records r ON r.id = x.rec_id AND r.to_item_id = x.item_id
        JOIN plan_items i ON i.id = x.item_id
        JOIN visits v ON v.id = r.from_visit_id AND v.user_id = i.user_id AND v.deleted_at IS NULL
                     AND v.status = ANY(${await this.store.openVisitStates(tx)}::text[])`;
    if (!visits.length) return;
    const vs = visits.map((x) => x.v);
    const is = visits.map((x) => x.i);
    await tx.$executeRaw`UPDATE plan_items SET visit_id = NULL, updated_at = now() WHERE visit_id = ANY(${vs}::uuid[])`;
    await tx.$executeRaw`
      UPDATE plan_items i SET visit_id = x.v, updated_at = now()
        FROM unnest(${vs}::uuid[], ${is}::uuid[]) AS x(v, i) WHERE i.id = x.i`;
    await tx.$executeRaw`
      UPDATE visits v SET plan_item_id = i.id, planned_date = i.date, version = v.version + 1, updated_at = now()
        FROM unnest(${vs}::uuid[], ${is}::uuid[]) AS x(v, i) JOIN plan_items i ON i.id = x.i WHERE v.id = x.v`;
  }
}
