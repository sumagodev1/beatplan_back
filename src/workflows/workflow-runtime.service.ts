import { SlaTimersService } from './sla-timers.service.js';
import { FilesService } from '../files/files.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { ClientRequests, operationIdReused } from '../common/idempotency/client-requests.js';
import { logger } from '../common/logging/logger.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { WorkflowSideEffect } from '../contracts/bootstrap.js';
import type { TransitionRequest } from '../contracts/workflows.js';
import { EntityRecordsService } from '../entities/entity-records.service.js';
import { entityPermissionKey } from '../entities/entity-permissions.js';
import { applyLogic } from '../form-engine/index.js';
import { exprContext, tenantToday } from '../forms-runtime/form-runtime.service.js';
import { FormsService } from '../forms/forms.service.js';
import type { EntityRecord, Prisma, WorkflowTransitionLog } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { hidePositions, PositionAccess } from '../rbac/position-access.js';
import { permissionAllowsChannel } from '../rbac/channel.js';
import {
  initialStateOf,
  orderedEffects,
  parseWorkflow,
  transitionOf,
  transitionsFrom,
  type WorkflowSpec,
} from './workflow-spec.js';

type In<T extends z.ZodType> = z.output<T>;
type Transition = WorkflowSpec['transitions'][number];
type Authz = Pick<EffectiveAuthz, 'permissions'> & { authzVersion?: number };

/** Context handed to the approval engine when a transition is attempted. */
export type ApprovalContext = {
  auth: AuthContext;
  entityKey: string;
  record: EntityRecord;
  workflowKey: string;
  workflowVersion: number;
  transition: Transition;
  comment: string | null;
};
/** Registered by the approval engine (§5): a matching rule turns the transition into an approval request. */
export type WorkflowApprovalHook = {
  wouldApply(tx: Tx, ctx: Omit<ApprovalContext, 'comment'>): Promise<boolean>;
  request(tx: Tx, ctx: ApprovalContext): Promise<{ requestId: string } | null>;
  /**
   * Record fields the conditions of the ACTIVE approval rules triggered by these transitions read ('*' = every field:
   * a rule without a condition approves the whole record). Empty when the approvals module is off.
   */
  watchedFields(tx: Tx, entityKey: string, transitions: readonly Transition[]): Promise<Set<string>>;
};

const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});

/**
 * Workflow runtime (PHASE6_CONTRACT §4, §11.8): transitions of entity records. Checks (in order): record visible
 * (entity.<key>.view + scope) and locked FOR UPDATE, operationId replay (after the lock: a concurrent duplicate waits
 * and replays), version, pending approval, transition from the current state, permission (transition any-of, else
 * entity.<key>.update) with its channel AND the record inside the scope of view ∩ that permission, guard, evidence,
 * form evidence; then either an approval request (record waits) or the move + history + side effects to the outbox.
 * Moving also maintains the record's locked fields (fields approval rules relied on).
 */
@Injectable()
export class WorkflowRuntimeService implements OnModuleInit {
  private approvals: WorkflowApprovalHook | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly records: EntityRecordsService,
    private readonly forms: FormsService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly clientRequests: ClientRequests,
    @Optional() private readonly files?: FilesService,
    @Optional() private readonly sla?: SlaTimersService,
    @Optional() private readonly positions?: PositionAccess,
  ) {}

  onModuleInit(): void {
    this.records.setWorkflowHook({
      initialState: (tx, key) => this.initialState(tx, key),
      stateCategory: async (tx, key, version, state) =>
        (await this.spec(tx, key, version)).states.find((x) => x.code === state)?.category ?? null,
    });
  }

  setApprovalHook(hook: WorkflowApprovalHook): void {
    this.approvals = hook;
  }

  /** Current published version of a workflow + its initial state (new records start there). */
  async initialState(tx: Tx, key: string): Promise<{ version: number; state: string } | null> {
    const row = await tx.workflowDefinition.findFirst({ where: { key, isPublished: true } });
    const spec = row ? parseWorkflow(row.definition) : null;
    return row && spec ? { version: row.version, state: initialStateOf(spec) } : null;
  }

  async spec(tx: Tx, key: string, version: number): Promise<WorkflowSpec> {
    const row = await tx.workflowDefinition.findFirst({ where: { key, version } });
    const spec = row ? parseWorkflow(row.definition) : null;
    if (!spec) throw new AppError('NOT_FOUND', 'Workflow version not found', { key, version });
    return spec;
  }

  /** Permissions of the transition the caller holds on this channel (none = entity.<key>.update). */
  private async passing(auth: AuthContext, authz: Authz, entityKey: string, t: Transition): Promise<string[]> {
    if (!t.permissions?.length) {
      return (await this.records.can(auth, authz, entityKey, 'update'))
        ? [entityPermissionKey(entityKey, 'update')]
        : [];
    }
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const cat = await this.catalogue.load(auth.tenantId, authz.authzVersion);
    return t.permissions.filter((p) => {
      const e = cat.byKey.get(p);
      return authz.permissions.has(p) && !!e && permissionAllowsChannel(e.channel, channel);
    });
  }

  /**
   * May the caller run `t` on `r`: a passing permission whose scope (intersected with the view scope) covers the
   * record (H4 — scope per permission used, never the view scope alone). 'NO_PERMISSION' / 'OUT_OF_SCOPE' / null.
   */
  private async denial(
    tx: Tx,
    auth: AuthContext,
    authz: Authz,
    entityKey: string,
    r: EntityRecord,
    t: Transition,
  ): Promise<'NO_PERMISSION' | 'OUT_OF_SCOPE' | null> {
    const perms = await this.passing(auth, authz, entityKey, t);
    if (!perms.length) return 'NO_PERMISSION';
    const view = entityPermissionKey(entityKey, 'view');
    for (const p of perms) if (await this.records.inScopeOf(tx, auth, entityKey, r.id, [view, p])) return null;
    return 'OUT_OF_SCOPE';
  }

  /**
   * Guard data (§11.1): `{ record, state, actor: { id }, today, $ctx }` — $ctx from the one builder (exprContext).
   * `today` = the organization's day, computed once per request by the caller.
   */
  private guardPasses(auth: AuthContext, r: EntityRecord, t: Transition, today: string): boolean {
    if (t.guard === undefined) return true;
    try {
      const v = applyLogic(
        t.guard,
        {
          record: r.data,
          state: r.stateKey,
          actor: { id: auth.userId },
          today,
          $ctx: exprContext({ userId: auth.userId, state: r.stateKey, entityKey: r.entityKey, recordId: r.id }),
        },
        { today },
      );
      return !!v && !(Array.isArray(v) && v.length === 0);
    } catch {
      return false;
    }
  }

  private async names(tx: Tx, ids: (string | null)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    if (!list.length) return new Map<string, string>();
    const users = await tx.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  /** `evidence`: the evidence as this caller may see it (`view`); left out: as stored (the caller's own step) */
  logView(l: WorkflowTransitionLog, names: Map<string, string>, evidence?: Record<string, unknown>) {
    return {
      id: l.id,
      action: l.action,
      fromState: l.fromState,
      toState: l.toState,
      outcome: l.outcome as 'APPLIED',
      actorUserId: l.actorUserId,
      actorName: l.actorUserId ? (names.get(l.actorUserId) ?? null) : null,
      comment: l.comment,
      evidence: evidence ?? ((l.evidence ?? {}) as Record<string, unknown>),
      submissionId: l.submissionId,
      approvalRequestId: l.approvalRequestId,
      workflowVersion: l.workflowVersion,
      createdAt: l.createdAt.toISOString(),
    };
  }

  /** GET …/records/:id/workflow — state, transitions the caller may run now, history. */
  async view(auth: AuthContext, authz: Authz, entityKey: string, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const r = await this.records.assertRecordVisible(tx, auth, authz, entityKey, id);
      const history = await tx.workflowTransitionLog.findMany({
        where: { recordId: r.id },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
      const names = await this.names(
        tx,
        history.map((h) => h.actorUserId),
      );
      // §4.2d (P11-B192): the place in the evidence of a step is its actor's. Exact for the actor and whoever follows
      // them with gps.timeline.view, null for others (`positionsHidden`); an exact place of somebody else is logged
      const pos = this.positions
        ? await this.positions.view(
            tx,
            auth,
            history.map((h) => h.actorUserId),
          )
        : null;
      const exactOthers = new Set<string>();
      let positionsHidden = false;
      const shown = history.map((h) => {
        const stored = (h.evidence ?? {}) as Record<string, unknown>;
        if (!pos) return this.logView(h, names);
        const cut = hidePositions(stored);
        if (!cut.hidden) return this.logView(h, names);
        if (h.actorUserId && pos.exact(h.actorUserId)) {
          if (h.actorUserId !== auth.userId) exactOthers.add(h.actorUserId);
          return this.logView(h, names);
        }
        positionsHidden = true;
        return this.logView(h, names, cut.value);
      });
      if (exactOthers.size && this.positions) await this.positions.logShown(tx, auth, 'FORM_ANSWER', exactOthers);
      const hidden = positionsHidden ? { positionsHidden: true as const } : {};
      if (!r.workflowKey || !r.workflowVersion) {
        return {
          workflowKey: null,
          workflowVersion: null,
          state: null,
          pendingApprovalRequestId: r.pendingApprovalRequestId,
          available: [],
          history: shown,
          ...hidden,
        };
      }
      const spec = await this.spec(tx, r.workflowKey, r.workflowVersion);
      const st = spec.states.find((s) => s.code === r.stateKey);
      const available = [];
      if (!r.pendingApprovalRequestId) {
        const today = await tenantToday(tx, auth.tenantId);
        for (const t of transitionsFrom(spec, r.stateKey)) {
          if (!this.guardPasses(auth, r, t, today) || (await this.denial(tx, auth, authz, entityKey, r, t))) continue;
          const needsApproval = this.approvals
            ? await this.approvals.wouldApply(tx, {
                auth,
                entityKey,
                record: r,
                workflowKey: r.workflowKey,
                workflowVersion: r.workflowVersion,
                transition: t,
              })
            : false;
          available.push({
            action: t.action,
            to: t.to,
            labels: labels(t.labels),
            evidence: (t.evidence ?? {}) as Record<string, unknown>,
            reasonRequired: !!t.reasonRequired,
            needsApproval,
          });
        }
      }
      return {
        workflowKey: r.workflowKey,
        workflowVersion: r.workflowVersion,
        state: st ? { code: st.code, labels: labels(st.labels), category: st.category, color: st.color ?? null } : null,
        pendingApprovalRequestId: r.pendingApprovalRequestId,
        available,
        history: shown,
        ...hidden,
      };
    });
  }

  /** POST …/records/:id/transitions — idempotent on operationId (a concurrent duplicate replays, L1 / M8). */
  async transition(
    auth: AuthContext,
    authz: Authz,
    entityKey: string,
    id: string,
    input: In<typeof TransitionRequest>,
  ) {
    try {
      return await this.prisma.withTenant(auth.tenantId, (tx) =>
        this.transitionIn(tx, auth, authz, entityKey, id, input),
      );
    } catch (e) {
      // Two deliveries of one operationId that both passed the lookup: the loser retries and answers as a replay.
      if (isUniqueViolation(e)) {
        return this.prisma.withTenant(auth.tenantId, (tx) => this.transitionIn(tx, auth, authz, entityKey, id, input));
      }
      throw e;
    }
  }

  /** Transition inside an open tenant transaction (records API; phone sync entity_record ACTION — Phase 10). */
  async transitionIn(
    tx: Tx,
    auth: AuthContext,
    authz: Authz,
    entityKey: string,
    id: string,
    input: In<typeof TransitionRequest>,
  ) {
    {
      // Lock the record first, then look for the operation (a duplicate waits here and then replays).
      const r = await this.records.assertRecordVisible(tx, auth, authz, entityKey, id, true);
      const prior = await tx.workflowTransitionLog.findFirst({ where: { operationId: input.operationId } });
      const { transition, comment = null, evidence: proof = null, formValues = null } = input;
      const sent = {
        tenantId: auth.tenantId,
        userId: auth.userId,
        kind: 'RECORD_STEP' as const,
        clientId: input.operationId,
        content: [id, transition, comment, proof, formValues],
      };
      if (prior) {
        if (
          prior.recordId !== id ||
          prior.actorUserId !== auth.userId ||
          this.clientRequests.differs(prior.contentHash, sent)
        )
          throw operationIdReused();
        const names = await this.names(tx, [prior.actorUserId]);
        return {
          outcome: prior.outcome as 'APPLIED',
          replayed: true,
          log: this.logView(prior, names),
          record: this.records.view(r),
        };
      }
      if (!r.workflowKey || !r.workflowVersion) {
        throw new AppError('INVALID_TRANSITION', 'This record has no workflow', { reason: 'NO_WORKFLOW' });
      }
      if (r.version !== input.version) {
        throw new AppError('CONFLICT', 'The record was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: r.version,
        });
      }
      if (r.pendingApprovalRequestId) {
        throw new AppError('CONFLICT', 'The record is waiting for approval', {
          reason: 'PENDING_APPROVAL',
          approvalRequestId: r.pendingApprovalRequestId,
        });
      }
      const spec = await this.spec(tx, r.workflowKey, r.workflowVersion);
      const t = transitionOf(spec, r.stateKey, input.transition);
      if (!t) {
        throw new AppError('INVALID_TRANSITION', 'This action is not possible from the current state', {
          reason: 'NOT_FROM_STATE',
          state: r.stateKey,
          action: input.transition,
          available: transitionsFrom(spec, r.stateKey).map((x) => x.action),
        });
      }
      const denied = await this.denial(tx, auth, authz, entityKey, r, t);
      if (denied) {
        throw new AppError('FORBIDDEN', 'You may not run this action', {
          permission: t.permissions?.length ? t.permissions : entityPermissionKey(entityKey, 'update'),
          ...(denied === 'OUT_OF_SCOPE' ? { reason: 'OUT_OF_SCOPE' } : {}),
        });
      }
      if (!this.guardPasses(auth, r, t, await tenantToday(tx, auth.tenantId))) {
        throw new AppError('INVALID_TRANSITION', 'The conditions for this action are not met', {
          reason: 'GUARD_FAILED',
          action: t.action,
        });
      }
      const ev = t.evidence ?? {};
      const missing: string[] = [];
      if (ev.photo && !input.evidence?.photos?.length) missing.push('photo');
      if (ev.gps && !input.evidence?.gps) missing.push('gps');
      if (ev.signature && !input.evidence?.signature) missing.push('signature');
      if ((ev.comment || t.reasonRequired) && !input.comment) missing.push('comment');
      if (ev.form && !input.formValues) missing.push('form');
      if (missing.length) {
        throw new AppError('EVIDENCE_REQUIRED', 'Add the required evidence', { missing, form: ev.form ?? null });
      }
      // Phase 9 (§1): evidence photos / signature are real file references — of this organization, owned by the actor
      // (or already on this record), not rejected / quarantined; unknown ids become PENDING_UPLOAD references.
      if (this.files) {
        const parent = { type: 'entity_record' as const, id: r.id };
        if (input.evidence?.photos?.length)
          await this.files.reference(
            tx,
            auth.tenantId,
            auth.userId,
            input.evidence.photos,
            'ENTITY_ATTACHMENT',
            parent,
          );
        if (input.evidence?.signature)
          await this.files.reference(
            tx,
            auth.tenantId,
            auth.userId,
            [input.evidence.signature],
            'ENTITY_ATTACHMENT',
            parent,
          );
      }
      let submissionId: string | null = null;
      if (ev.form && input.formValues) {
        const s = await this.forms.submitIn(
          tx,
          auth,
          authz,
          ev.form,
          { operationId: randomUUID(), values: input.formValues },
          { entityKey, recordId: r.id },
        );
        submissionId = s.id;
      }
      const evidence = (input.evidence ?? {}) as Prisma.InputJsonValue;
      const base = {
        tenantId: auth.tenantId,
        entityKey,
        recordId: r.id,
        workflowKey: r.workflowKey,
        workflowVersion: r.workflowVersion,
        action: t.action,
        fromState: r.stateKey,
        actorUserId: auth.userId,
        comment: input.comment ?? null,
        evidence,
        submissionId,
        operationId: input.operationId,
        contentHash: this.clientRequests.contentHash(sent),
      };
      // Approval rules (§5): the record keeps its state and waits.
      const approval = this.approvals
        ? await this.approvals.request(tx, {
            auth,
            entityKey,
            record: r,
            workflowKey: r.workflowKey,
            workflowVersion: r.workflowVersion,
            transition: t,
            comment: input.comment ?? null,
          })
        : null;
      if (approval) {
        const saved = await tx.entityRecord.update({
          where: { id: r.id },
          data: {
            pendingApprovalRequestId: approval.requestId,
            version: { increment: 1 },
            updatedBy: auth.userId,
            updatedAt: new Date(),
          },
        });
        const log = await tx.workflowTransitionLog.create({
          data: { ...base, toState: t.to, outcome: 'PENDING_APPROVAL', approvalRequestId: approval.requestId },
        });
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'entity_record',
          aggregateId: r.id,
          eventType: 'workflow.approval_requested',
          payload: { entityKey, recordId: r.id, action: t.action, approvalRequestId: approval.requestId },
        });
        const names = await this.names(tx, [auth.userId]);
        return {
          outcome: 'PENDING_APPROVAL' as const,
          replayed: false,
          log: this.logView(log, names),
          record: this.records.view(saved),
        };
      }
      const saved = await this.move(tx, auth.tenantId, r, t, t.to, auth.userId, true, spec);
      const log = await tx.workflowTransitionLog.create({ data: { ...base, toState: t.to, outcome: 'APPLIED' } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'entity.record.transitioned',
        entity: 'entity_record',
        entityId: r.id,
        before: { state: r.stateKey },
        after: { state: t.to, action: t.action },
        reason: input.comment,
      });
      const names = await this.names(tx, [auth.userId]);
      return {
        outcome: 'APPLIED' as const,
        replayed: false,
        log: this.logView(log, names),
        record: this.records.view(saved),
      };
    }
  }

  /**
   * Moves the record, maintains its locked fields and queues the transition's side effects (outbox; consumers:
   * notifications Phase 9, tasks, webhooks Phase 12). Locked fields (§11.8): `applied` adds the fields the approval
   * rules triggered by `t` read; entering `to` releases the fields read by rules on the transitions out of `to`
   * (leaving that state re-checks them).
   */
  private async move(
    tx: Tx,
    tenantId: string,
    r: EntityRecord,
    t: Transition,
    to: string,
    actor: string | null,
    applied: boolean,
    spec: WorkflowSpec,
  ) {
    let locked = new Set(r.lockedFields);
    if (this.approvals) {
      if (applied) for (const f of await this.approvals.watchedFields(tx, r.entityKey, [t])) locked.add(f);
      const release = await this.approvals.watchedFields(tx, r.entityKey, transitionsFrom(spec, to));
      locked = release.has('*') ? new Set() : new Set([...locked].filter((f) => !release.has(f)));
    }
    const saved = await tx.entityRecord.update({
      where: { id: r.id },
      data: {
        stateKey: to,
        pendingApprovalRequestId: null,
        lockedFields: [...locked].sort(),
        version: { increment: 1 },
        updatedBy: actor,
        updatedAt: new Date(),
      },
    });
    // §9: SLA timers of the state(s) the record left stop here
    if (to !== r.stateKey) await this.sla?.stopFor(tx, r.id, to);
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'entity_record',
      aggregateId: r.id,
      eventType: 'entity.record.transitioned',
      payload: {
        entityKey: r.entityKey,
        recordId: r.id,
        action: t.action,
        from: r.stateKey,
        to,
        ownerUserId: r.ownerUserId,
      },
    });
    // Entry / exit actions (S01-528, §11.9) run whenever the state really changes; transition effects when applied.
    const effects = orderedEffects(spec, r.stateKey, to, t, applied);
    for (const fx of effects) {
      // Re-validated at the point of use (M3): a stored definition can never smuggle a free-form config.
      const e = WorkflowSideEffect.safeParse(fx.raw);
      if (!e.success || e.data.type === 'webhook') {
        logger.warn(
          { tenantId, recordId: r.id, action: t.action, trigger: fx.trigger },
          'workflow side effect skipped (invalid / unavailable)',
        );
        continue;
      }
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'entity_record',
        aggregateId: r.id,
        eventType: `workflow.${e.data.type}`,
        payload: {
          entityKey: r.entityKey,
          recordId: r.id,
          action: t.action,
          from: r.stateKey,
          to,
          trigger: fx.trigger,
          state: fx.state,
          actorUserId: actor,
          ownerUserId: r.ownerUserId,
          config: e.data.config,
        },
      });
    }
    return saved;
  }

  /**
   * Outcome of an approval request (called by the approval engine in its transaction): APPROVED → the transition's
   * target (+ its side effects); REJECTED → rejectTo (default: stays); RETURNED / CANCELLED → stays (the requester
   * may edit and resubmit). Clears the pending flag and writes history.
   */
  async resolveApproval(
    tx: Tx,
    tenantId: string,
    requestId: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actorUserId: string | null,
    comment: string | null,
  ): Promise<void> {
    const r = await tx.entityRecord.findFirst({ where: { pendingApprovalRequestId: requestId } });
    if (!r || !r.workflowKey || !r.workflowVersion) return;
    const pending = await tx.workflowTransitionLog.findFirst({
      where: { recordId: r.id, approvalRequestId: requestId, outcome: 'PENDING_APPROVAL' },
    });
    const spec = await this.spec(tx, r.workflowKey, r.workflowVersion);
    const t = pending ? transitionOf(spec, pending.fromState, pending.action) : null;
    let to = r.stateKey;
    if (t && outcome === 'APPROVED') to = t.to;
    if (t && outcome === 'REJECTED' && t.rejectTo) to = t.rejectTo;
    if (t && (to !== r.stateKey || outcome === 'APPROVED'))
      await this.move(tx, tenantId, r, t, to!, actorUserId, outcome === 'APPROVED', spec);
    else {
      await tx.entityRecord.update({
        where: { id: r.id },
        data: {
          pendingApprovalRequestId: null,
          version: { increment: 1 },
          updatedBy: actorUserId,
          updatedAt: new Date(),
        },
      });
    }
    await tx.workflowTransitionLog.create({
      data: {
        tenantId,
        entityKey: r.entityKey,
        recordId: r.id,
        workflowKey: r.workflowKey,
        workflowVersion: r.workflowVersion,
        action: pending?.action ?? 'approval',
        fromState: r.stateKey,
        toState: to,
        outcome,
        actorUserId,
        comment,
        approvalRequestId: requestId,
      },
    });
  }
}
