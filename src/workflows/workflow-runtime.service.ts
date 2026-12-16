import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { TransitionRequest } from '../contracts/workflows.js';
import { EntityRecordsService } from '../entities/entity-records.service.js';
import { applyLogic } from '../form-engine/index.js';
import { dayIn } from '../forms-runtime/form-runtime.service.js';
import { FormsService } from '../forms/forms.service.js';
import type { EntityRecord, Prisma, WorkflowTransitionLog } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { permissionAllowsChannel } from '../rbac/channel.js';
import { initialStateOf, parseWorkflow, transitionOf, transitionsFrom, type WorkflowSpec } from './workflow-spec.js';

type In<T extends z.ZodType> = z.output<T>;
type Transition = WorkflowSpec['transitions'][number];
type Authz = Pick<EffectiveAuthz, 'permissions'>;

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
};

const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});

/**
 * Workflow runtime (PHASE6_CONTRACT §4): transitions of entity records. Checks (in order): record visible
 * (entity.<key>.view + scope), operationId replay, version, pending approval, transition from the current state,
 * permission (transition any-of, else entity.<key>.update) with its channel, guard, evidence, form evidence; then
 * either an approval request (record waits) or the move + history + side effects to the outbox.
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
  ) {}

  onModuleInit(): void {
    this.records.setWorkflowHook({ initialState: (tx, key) => this.initialState(tx, key) });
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

  private async allowed(auth: AuthContext, authz: Authz, entityKey: string, t: Transition): Promise<boolean> {
    if (!t.permissions?.length) return this.records.can(auth, authz, entityKey, 'update');
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const cat = await this.catalogue.load(auth.tenantId);
    return t.permissions.some((p) => {
      const e = cat.byKey.get(p);
      return authz.permissions.has(p) && !!e && permissionAllowsChannel(e.channel, channel);
    });
  }

  private async guardPasses(tx: Tx, auth: AuthContext, r: EntityRecord, t: Transition): Promise<boolean> {
    if (t.guard === undefined) return true;
    const tz = (await tx.tenant.findUnique({ where: { id: auth.tenantId }, select: { timezone: true } }))?.timezone;
    const today = dayIn(tz ?? 'Asia/Kolkata');
    try {
      const v = applyLogic(
        t.guard,
        { record: r.data, state: r.stateKey, actor: { id: auth.userId }, today },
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

  logView(l: WorkflowTransitionLog, names: Map<string, string>) {
    return {
      id: l.id,
      action: l.action,
      fromState: l.fromState,
      toState: l.toState,
      outcome: l.outcome as 'APPLIED',
      actorUserId: l.actorUserId,
      actorName: l.actorUserId ? (names.get(l.actorUserId) ?? null) : null,
      comment: l.comment,
      evidence: (l.evidence ?? {}) as Record<string, unknown>,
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
      if (!r.workflowKey || !r.workflowVersion) {
        return {
          workflowKey: null,
          workflowVersion: null,
          state: null,
          pendingApprovalRequestId: r.pendingApprovalRequestId,
          available: [],
          history: history.map((h) => this.logView(h, names)),
        };
      }
      const spec = await this.spec(tx, r.workflowKey, r.workflowVersion);
      const st = spec.states.find((s) => s.code === r.stateKey);
      const available = [];
      if (!r.pendingApprovalRequestId) {
        for (const t of transitionsFrom(spec, r.stateKey)) {
          if (!(await this.allowed(auth, authz, entityKey, t)) || !(await this.guardPasses(tx, auth, r, t))) continue;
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
        history: history.map((h) => this.logView(h, names)),
      };
    });
  }

  /** POST …/records/:id/transitions — idempotent on operationId. */
  async transition(
    auth: AuthContext,
    authz: Authz,
    entityKey: string,
    id: string,
    input: In<typeof TransitionRequest>,
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const prior = await tx.workflowTransitionLog.findFirst({ where: { operationId: input.operationId } });
      if (prior) {
        if (prior.recordId !== id || prior.actorUserId !== auth.userId) {
          throw new AppError('CONFLICT', 'This operation id was already used', { reason: 'OPERATION_ID_REUSED' });
        }
        const r = await this.records.assertRecordVisible(tx, auth, authz, entityKey, id);
        const names = await this.names(tx, [prior.actorUserId]);
        return {
          outcome: prior.outcome as 'APPLIED',
          replayed: true,
          log: this.logView(prior, names),
          record: this.records.view(r),
        };
      }
      const r = await this.records.assertRecordVisible(tx, auth, authz, entityKey, id, true);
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
      if (!(await this.allowed(auth, authz, entityKey, t))) {
        throw new AppError('FORBIDDEN', 'You may not run this action', {
          permission: t.permissions?.length ? t.permissions : `entity.${entityKey}.update`,
        });
      }
      if (!(await this.guardPasses(tx, auth, r, t))) {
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
      const saved = await this.move(tx, auth.tenantId, r, t, t.to, auth.userId);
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
    });
  }

  /** Moves the record and queues the transition's side effects (outbox; consumers: notifications Phase 9, tasks, webhooks Phase 12). */
  private async move(
    tx: Tx,
    tenantId: string,
    r: EntityRecord,
    t: Transition,
    to: string,
    actor: string | null,
    applyEffects = true,
  ) {
    const saved = await tx.entityRecord.update({
      where: { id: r.id },
      data: {
        stateKey: to,
        pendingApprovalRequestId: null,
        version: { increment: 1 },
        updatedBy: actor,
        updatedAt: new Date(),
      },
    });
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
    if (applyEffects) {
      for (const e of t.sideEffects ?? []) {
        await this.outbox.enqueue(tx, {
          tenantId,
          aggregateType: 'entity_record',
          aggregateId: r.id,
          eventType: `workflow.${e.type}`,
          payload: {
            entityKey: r.entityKey,
            recordId: r.id,
            action: t.action,
            from: r.stateKey,
            to,
            actorUserId: actor,
            ownerUserId: r.ownerUserId,
            config: e.config,
          },
        });
      }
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
    if (t && to !== r.stateKey) await this.move(tx, tenantId, r, t, to!, actorUserId, outcome === 'APPROVED');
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
