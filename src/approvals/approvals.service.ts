import { Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { UserLifecycleHooks } from '../common/lifecycle/user-lifecycle.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { todayIn } from '../common/dates.js';
import type {
  ApprovalActionRequest,
  ApprovalBulkRequest,
  ApprovalInboxQuery,
  DelegationCreateRequest,
  DelegationRevokeRequest,
} from '../contracts/approvals.js';
import { asDefinition } from '../entities/entity-studio.service.js';
import {
  type ApprovalAction,
  type ApprovalRequest,
  type ApprovalStep,
  type ApprovalStepApprover,
  Prisma,
} from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { WorkflowRuntimeService, type ApprovalContext } from '../workflows/workflow-runtime.service.js';
import { ApprovalRoutingService, type Resolved, type ScopeTarget } from './approval-routing.service.js';
import { ApprovalRulesService, parseRule, type RuleDef } from './approval-rules.service.js';

type In<T extends z.ZodType> = z.output<T>;
type Authz = Pick<EffectiveAuthz, 'permissions'>;
type Decision = 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED';
const HOUR = 3_600_000;
const encodeCursor = (d: Date, id: string) => Buffer.from(JSON.stringify([d.toISOString(), id])).toString('base64url');
function decodeCursor(c: string): { d: Date; id: string } {
  try {
    const [d, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as [string, string];
    const at = new Date(d);
    if (Number.isNaN(at.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('bad');
    return { d: at, id };
  } catch {
    throw new AppError('VALIDATION_FAILED', 'Invalid cursor', [{ path: 'cursor', message: 'invalid' }]);
  }
}
const parseReason = (s: string) => {
  try {
    return JSON.parse(s) as { code: string; params: Record<string, unknown> };
  } catch {
    return { code: s, params: {} };
  }
};
const forbidden = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError('FORBIDDEN', message, { reason, ...extra });
const notFound = () => new AppError('NOT_FOUND', 'Request not found');
const targetOf = (r: ApprovalRequest): ScopeTarget => ({
  ownerUserId: r.ownerUserId ?? r.requesterUserId,
  nodeId: r.nodeId,
  nodeTreeKey: r.nodeTreeKey,
});

/**
 * Approval requests (PHASE6_CONTRACT §5, §11.6): created by the workflow runtime when a rule matches a transition;
 * the approvers of a step are resolved when it starts (ApprovalRoutingService). Decisions are online, idempotent on
 * operationId and checked against the request `version` (bumped only when the step moves on or the request is
 * decided). The outcome drives the workflow: APPROVED → transition target; REJECTED → the transition's rejectTo
 * (default: stays); RETURNED / CANCELLED → stays (the requester may edit and resubmit).
 */
@Injectable()
export class ApprovalsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly rules: ApprovalRulesService,
    private readonly routing: ApprovalRoutingService,
    private readonly workflow: WorkflowRuntimeService,
    @Optional() private readonly lifecycle?: UserLifecycleHooks,
  ) {}

  onModuleInit(): void {
    this.workflow.setApprovalHook({
      wouldApply: async (tx, ctx) => !!(await this.match(tx, { ...ctx, comment: null })),
      request: (tx, ctx) => this.createRequest(tx, ctx),
    });
    // Deactivation / exit / transfer of a person: their pending steps are re-routed in the same transaction.
    this.lifecycle?.on((tx, e) => this.rerouteForUser(tx, e.userId, e.change));
  }

  private match(tx: Tx, ctx: ApprovalContext) {
    return this.rules
      .evaluate(tx, {
        entityKey: ctx.entityKey,
        action: ctx.transition.action,
        boundRule: ctx.transition.approvalRule ?? null,
        data: (ctx.record.data ?? {}) as Record<string, unknown>,
        state: ctx.record.stateKey,
        requesterUserId: ctx.auth.userId,
      })
      .then((r) => r.matched);
  }

  // ───────────────────────────── creation / step start ─────────────────────────────

  private async createRequest(tx: Tx, ctx: ApprovalContext): Promise<{ requestId: string } | null> {
    const m = await this.match(tx, ctx);
    if (!m) return null;
    const node = await this.routing.primaryNode(tx, ctx.auth.userId, m.def.treeKey);
    const target = await this.rules.target(
      tx,
      ctx.entityKey,
      ctx.record.ownerUserId ?? ctx.auth.userId,
      ctx.record.nodeId,
    );
    // Nobody may decide (no Org Admin with the approval permission in scope): refuse instead of a request stuck forever.
    const first = await this.routing.resolveStep(tx, m.def, m.def.steps[0]!, ctx.auth.userId, node, target);
    if (!first.length) {
      throw new AppError('CONFLICT', 'Nobody can approve this request. Ask your administrator.', {
        reason: 'NO_APPROVER',
        ruleKey: m.rule.key,
      });
    }
    const req = await tx.approvalRequest.create({
      data: {
        tenantId: ctx.auth.tenantId,
        ruleKey: m.rule.key,
        ruleVersion: m.version ?? 0,
        entityKey: ctx.entityKey,
        recordId: ctx.record.id,
        recordVersion: ctx.record.version + 1,
        title: ctx.record.title,
        workflowKey: ctx.workflowKey,
        workflowVersion: ctx.workflowVersion,
        action: ctx.transition.action,
        fromState: ctx.record.stateKey,
        toState: ctx.transition.to,
        requesterUserId: ctx.auth.userId,
        requesterNodeId: node?.id ?? null,
        ownerUserId: target.ownerUserId,
        nodeId: target.nodeId,
        nodeTreeKey: target.nodeTreeKey,
        stepCount: m.def.steps.length,
        comment: ctx.comment,
      },
    });
    for (const [i, s] of m.def.steps.entries()) {
      await tx.approvalStep.create({
        data: { tenantId: ctx.auth.tenantId, requestId: req.id, stepIndex: i, mode: s.mode },
      });
    }
    await this.log(tx, req, 'SUBMIT', ctx.auth.userId, ctx.comment, null, { action: ctx.transition.action });
    await this.startStep(tx, req, m.def, 0, first);
    await this.audit.record(tx, {
      tenantId: req.tenantId,
      actorUserId: ctx.auth.userId,
      action: 'approval.requested',
      entity: 'approval_request',
      entityId: req.id,
      after: { ruleKey: req.ruleKey, ruleVersion: req.ruleVersion, recordId: req.recordId, action: req.action },
    });
    await this.outbox.enqueue(tx, {
      tenantId: req.tenantId,
      aggregateType: 'approval_request',
      aggregateId: req.id,
      eventType: 'approval.requested',
      payload: { requestId: req.id, entityKey: req.entityKey, recordId: req.recordId, ruleKey: req.ruleKey },
    });
    return { requestId: req.id };
  }

  async ruleDef(tx: Tx, req: ApprovalRequest): Promise<RuleDef> {
    const v = await tx.approvalRuleVersion.findFirst({ where: { ruleKey: req.ruleKey, version: req.ruleVersion } });
    const def = parseRule(v?.definition);
    if (!def) throw new AppError('INTERNAL_ERROR', 'Approval rule version missing', { ruleKey: req.ruleKey });
    return def;
  }

  /** Adds approver rows (+ their active delegates when the rule allows); returns the user ids added. */
  private async addApprovers(tx: Tx, req: ApprovalRequest, def: RuleDef, step: ApprovalStep, people: Resolved[]) {
    const exclude = def.selfApproval === 'FORBIDDEN' ? [req.requesterUserId] : [];
    const existing = await tx.approvalStepApprover.findMany({ where: { stepId: step.id, status: 'PENDING' } });
    const have = new Set(existing.map((e) => `${e.userId}/${e.delegatedFromUserId ?? ''}`));
    const delegates = def.delegationAllowed
      ? await this.routing.delegatesOf(
          tx,
          people.map((p) => p.userId),
          req.entityKey,
          exclude,
          targetOf(req),
        )
      : [];
    const added: string[] = [];
    for (const p of [...people, ...delegates]) {
      const k = `${p.userId}/${p.delegatedFromUserId ?? ''}`;
      if (have.has(k) || exclude.includes(p.userId)) continue;
      have.add(k);
      await tx.approvalStepApprover.create({
        data: {
          tenantId: req.tenantId,
          requestId: req.id,
          stepId: step.id,
          userId: p.userId,
          nodeId: p.nodeId,
          via: p.via,
          delegatedFromUserId: p.delegatedFromUserId ?? null,
          reason: JSON.stringify(p.reason),
        },
      });
      added.push(p.userId);
    }
    return added;
  }

  private async startStep(tx: Tx, req: ApprovalRequest, def: RuleDef, index: number, resolved?: Resolved[]) {
    const s = def.steps[index]!;
    const step = await tx.approvalStep.findFirstOrThrow({ where: { requestId: req.id, stepIndex: index } });
    const now = new Date();
    const started = await tx.approvalStep.update({
      where: { id: step.id },
      data: {
        status: 'PENDING',
        startedAt: now,
        dueAt: s.slaHours ? new Date(now.getTime() + s.slaHours * HOUR) : null,
      },
    });
    const people =
      resolved ??
      (await this.routing.resolveStep(
        tx,
        def,
        s,
        req.requesterUserId,
        await this.routing.primaryNode(tx, req.requesterUserId, def.treeKey),
        targetOf(req),
      ));
    await this.addApprovers(tx, req, def, started, people);
  }

  // ───────────────────────────── decisions ─────────────────────────────

  async act(auth: AuthContext, authz: Authz, id: string, input: In<typeof ApprovalActionRequest>) {
    try {
      return await this.prisma.withTenant(auth.tenantId, (tx) => this.actIn(tx, auth, authz, id, input));
    } catch (e) {
      // Two deliveries of one operationId at the same moment: the second one answers as a replay.
      if (isUniqueViolation(e)) {
        return this.prisma.withTenant(auth.tenantId, (tx) => this.actIn(tx, auth, authz, id, input));
      }
      throw e;
    }
  }

  private result(r: ApprovalRequest, action: string, replayed = false) {
    return {
      requestId: r.id,
      action: action as In<typeof ApprovalActionRequest>['action'],
      status: r.status,
      stepIndex: r.currentStep,
      replayed,
      version: r.version,
    };
  }

  private async actIn(tx: Tx, auth: AuthContext, authz: Authz, id: string, input: In<typeof ApprovalActionRequest>) {
    // Serialize every decision on one request (ANY steps: the first approver wins, the next one gets ALREADY_DECIDED).
    await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${id}::uuid FOR UPDATE`;
    const prior = await tx.approvalAction.findFirst({ where: { operationId: input.operationId } });
    if (prior) {
      if (prior.requestId !== id || prior.actorUserId !== auth.userId) {
        throw new AppError('CONFLICT', 'This operation id was already used', { reason: 'OPERATION_ID_REUSED' });
      }
      return this.result(await tx.approvalRequest.findUniqueOrThrow({ where: { id } }), prior.action, true);
    }
    const req = await tx.approvalRequest.findFirst({ where: { id } });
    if (!req) throw notFound();
    const isRequester = req.requesterUserId === auth.userId;
    const participant = isRequester || (await this.isParticipant(tx, req.id, auth.userId));
    if (!participant && !authz.permissions.has(PERM.approvalRuleManage)) throw notFound();
    if (req.status !== 'PENDING') {
      throw new AppError('CONFLICT', 'This request was already decided', {
        reason: 'ALREADY_DECIDED',
        status: req.status,
        currentVersion: req.version,
      });
    }
    if (req.version !== input.version) {
      throw new AppError('CONFLICT', 'The request moved on since you opened it. Reload and try again.', {
        reason: 'REQUEST_CHANGED',
        currentVersion: req.version,
      });
    }
    const def = await this.ruleDef(tx, req);
    if (['REJECT', 'RETURN', 'DELEGATE', 'COMMENT'].includes(input.action) && !input.comment) {
      throw new AppError('VALIDATION_FAILED', 'Add a reason', [{ path: 'comment', code: 'REQUIRED' }]);
    }
    if (input.action === 'CANCEL') {
      if (!isRequester) throw forbidden('NOT_REQUESTER', 'Only the requester can cancel');
      await this.log(tx, req, 'CANCEL', auth.userId, input.comment ?? null, input.operationId, {});
      return this.result(await this.finish(tx, req, 'CANCELLED', auth.userId, input.comment ?? null), input.action);
    }
    if (input.action === 'COMMENT') {
      if (!participant) throw forbidden('NOT_APPROVER', 'You are not part of this request');
      await this.log(tx, req, 'COMMENT', auth.userId, input.comment ?? null, input.operationId, {});
      await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: new Date() } });
      return this.result(req, input.action);
    }
    // APPROVE / REJECT / RETURN / DELEGATE: an approver of the current step, still allowed to decide.
    if (isRequester && def.selfApproval === 'FORBIDDEN') {
      throw forbidden('SELF_APPROVAL_FORBIDDEN', 'You cannot decide your own request');
    }
    if (!authz.permissions.has(PERM.approvalAct)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.approvalAct });
    }
    const step = await tx.approvalStep.findFirst({ where: { requestId: req.id, stepIndex: req.currentStep } });
    const rows =
      step && step.status === 'PENDING'
        ? await tx.approvalStepApprover.findMany({ where: { stepId: step.id, userId: auth.userId, status: 'PENDING' } })
        : [];
    if (!step || !rows.length) throw forbidden('NOT_APPROVER', 'You are not an approver of this step');
    if (!(await this.routing.canDecide(tx, auth.userId, targetOf(req)))) {
      throw forbidden('NOT_APPROVER', 'This record is outside your data scope', { scope: 'OUT_OF_SCOPE' });
    }
    const onBehalf = rows.find((r) => r.delegatedFromUserId)?.delegatedFromUserId ?? null;
    if (input.action === 'DELEGATE') {
      if (!def.delegationAllowed) {
        throw new AppError('CONFLICT', 'This rule does not allow delegation', { reason: 'DELEGATION_NOT_ALLOWED' });
      }
      const to = input.delegateToUserId;
      if (!to)
        throw new AppError('VALIDATION_FAILED', 'Choose the person', [{ path: 'delegateToUserId', code: 'REQUIRED' }]);
      if (
        to === auth.userId ||
        (to === req.requesterUserId && def.selfApproval === 'FORBIDDEN') ||
        !(await this.routing.canDecide(tx, to, targetOf(req)))
      ) {
        throw new AppError('VALIDATION_FAILED', 'This person cannot approve this request', [
          { path: 'delegateToUserId', code: 'NOT_ELIGIBLE' },
        ]);
      }
      const principal = rows[0]!.delegatedFromUserId ?? auth.userId;
      await this.addApprovers(tx, req, { ...def, delegationAllowed: false }, step, [
        {
          userId: to,
          nodeId: null,
          via: 'DELEGATED',
          delegatedFromUserId: principal,
          reason: { code: 'DELEGATED', params: { fromUserId: auth.userId } },
        },
      ]);
      await this.log(
        tx,
        req,
        'DELEGATE',
        auth.userId,
        input.comment ?? null,
        input.operationId,
        { toUserId: to },
        onBehalf,
      );
      await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: new Date() } });
      return this.result(req, input.action);
    }
    const now = new Date();
    const status = input.action === 'APPROVE' ? 'APPROVED' : input.action === 'REJECT' ? 'REJECTED' : 'RETURNED';
    await tx.approvalStepApprover.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status, decidedAt: now },
    });
    await this.log(tx, req, input.action, auth.userId, input.comment ?? null, input.operationId, {}, onBehalf);
    if (input.action !== 'APPROVE') {
      await tx.approvalStep.update({ where: { id: step.id }, data: { status, decidedAt: now } });
      return this.result(await this.finish(tx, req, status, auth.userId, input.comment ?? null), input.action);
    }
    // ANY → the step is done; ALL → every principal approver (or one of their delegates) approved.
    let stepDone = step.mode === 'ANY';
    if (!stepDone) {
      const all = await tx.approvalStepApprover.findMany({
        where: { stepId: step.id, status: { notIn: ['REMOVED', 'SKIPPED'] } },
      });
      const principals = new Set(all.filter((a) => !a.delegatedFromUserId).map((a) => a.userId));
      const satisfied = new Set(
        all.filter((a) => a.status === 'APPROVED').map((a) => a.delegatedFromUserId ?? a.userId),
      );
      stepDone = [...principals].every((p) => satisfied.has(p));
    }
    if (!stepDone) {
      await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: now } });
      return this.result(req, input.action);
    }
    await tx.approvalStep.update({ where: { id: step.id }, data: { status: 'APPROVED', decidedAt: now } });
    await tx.approvalStepApprover.updateMany({
      where: { stepId: step.id, status: 'PENDING' },
      data: { status: 'SKIPPED' },
    });
    if (req.currentStep + 1 < req.stepCount) {
      const saved = await tx.approvalRequest.update({
        where: { id: req.id },
        data: { currentStep: { increment: 1 }, version: { increment: 1 }, updatedAt: now },
      });
      await this.startStep(tx, saved, def, saved.currentStep);
      await this.outbox.enqueue(tx, {
        tenantId: req.tenantId,
        aggregateType: 'approval_request',
        aggregateId: req.id,
        eventType: 'approval.step_started',
        payload: { requestId: req.id, stepIndex: saved.currentStep },
      });
      return this.result(saved, input.action);
    }
    return this.result(await this.finish(tx, req, 'APPROVED', auth.userId, input.comment ?? null), input.action);
  }

  /** Final decision: steps / approvers closed, request decided (version + 1), workflow moved, audit + outbox. */
  private async finish(tx: Tx, req: ApprovalRequest, status: Decision, actor: string | null, comment: string | null) {
    const now = new Date();
    await tx.approvalStep.updateMany({
      where: { requestId: req.id, status: { in: ['PENDING', 'WAITING'] } },
      data: { status: status === 'APPROVED' ? 'APPROVED' : 'CANCELLED' },
    });
    await tx.approvalStepApprover.updateMany({
      where: { requestId: req.id, status: 'PENDING' },
      data: { status: 'SKIPPED' },
    });
    const saved = await tx.approvalRequest.update({
      where: { id: req.id },
      data: { status, decidedAt: now, version: { increment: 1 }, updatedAt: now },
    });
    await this.workflow.resolveApproval(tx, req.tenantId, req.id, status, actor, comment);
    await this.audit.record(tx, {
      tenantId: req.tenantId,
      actorUserId: actor,
      action: `approval.${status.toLowerCase()}`,
      entity: 'approval_request',
      entityId: req.id,
      before: { status: 'PENDING' },
      after: { status, recordId: req.recordId, entityKey: req.entityKey, stepIndex: req.currentStep },
      reason: comment,
    });
    await this.outbox.enqueue(tx, {
      tenantId: req.tenantId,
      aggregateType: 'approval_request',
      aggregateId: req.id,
      eventType: 'approval.decided',
      payload: {
        requestId: req.id,
        status,
        recordId: req.recordId,
        entityKey: req.entityKey,
        requesterUserId: req.requesterUserId,
      },
    });
    return saved;
  }

  private async log(
    tx: Tx,
    req: ApprovalRequest,
    action: string,
    actor: string | null,
    comment: string | null,
    operationId: string | null,
    details: Record<string, unknown>,
    onBehalfOf: string | null = null,
  ) {
    await tx.approvalAction.create({
      data: {
        tenantId: req.tenantId,
        requestId: req.id,
        stepIndex: req.currentStep,
        action,
        actorUserId: actor,
        onBehalfOfUserId: onBehalfOf,
        comment,
        details: details as Prisma.InputJsonValue,
        operationId,
      },
    });
  }

  private async isParticipant(tx: Tx, requestId: string, userId: string) {
    return !!(await tx.approvalStepApprover.findFirst({ where: { requestId, userId }, select: { id: true } }));
  }

  /** Bulk decisions: one transaction per item, per-item results (never all-or-nothing). */
  async bulk(auth: AuthContext, authz: Authz, input: In<typeof ApprovalBulkRequest>) {
    if (input.action === 'REJECT' && !input.comment) {
      throw new AppError('VALIDATION_FAILED', 'Add a reason', [{ path: 'comment', code: 'REQUIRED' }]);
    }
    const results = [];
    for (const item of input.items) {
      try {
        const r = await this.act(auth, authz, item.requestId, {
          action: input.action,
          operationId: item.operationId,
          version: item.version,
          comment: input.comment,
        });
        results.push({ requestId: item.requestId, ok: true, status: r.status, error: null });
      } catch (e) {
        const err = e instanceof AppError ? e : null;
        const details = (err?.details ?? {}) as { reason?: string };
        results.push({
          requestId: item.requestId,
          ok: false,
          status: null,
          error: {
            code: err?.code ?? 'INTERNAL_ERROR',
            reason: typeof details.reason === 'string' ? details.reason : null,
            message: err?.message ?? 'Unexpected error',
          },
        });
      }
    }
    return { results };
  }

  // ───────────────────────────── inbox / detail ─────────────────────────────

  private async names(tx: Tx, ids: (string | null | undefined)[]) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    if (!list.length) return new Map<string, string>();
    const users = await tx.user.findMany({ where: { id: { in: list } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private item(
    r: ApprovalRequest,
    step: ApprovalStep | undefined,
    mine: ApprovalStepApprover | undefined,
    names: Map<string, string>,
    now: Date,
  ) {
    const ref = (id: string | null | undefined) => (id ? { id, name: names.get(id) ?? '' } : null);
    return {
      id: r.id,
      title: r.title,
      entityKey: r.entityKey,
      recordId: r.recordId,
      action: r.action,
      fromState: r.fromState,
      toState: r.toState,
      status: r.status,
      requester: ref(r.requesterUserId)!,
      ruleKey: r.ruleKey,
      step: {
        index: r.currentStep,
        count: r.stepCount,
        mode: (step?.mode ?? 'ANY') as 'ANY' | 'ALL',
        dueAt: step?.dueAt?.toISOString() ?? null,
        overdue: r.status === 'PENDING' && !!step?.dueAt && step.dueAt < now,
      },
      mine: mine ? { via: mine.via, delegatedFrom: ref(mine.delegatedFromUserId) } : null,
      version: r.version,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  /** Inbox (keyset on created_at desc, id desc). `requested` = own requests (any user); the other boxes need approval.inbox.view. */
  async inbox(auth: AuthContext, authz: Authz, q: In<typeof ApprovalInboxQuery>) {
    if (q.box !== 'requested' && !authz.permissions.has(PERM.approvalInbox)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: PERM.approvalInbox });
    }
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const me = auth.userId;
      const conds: Prisma.Sql[] = [];
      if (q.box === 'mine' || q.box === 'delegated') {
        conds.push(Prisma.sql`r.status = 'PENDING' AND EXISTS (SELECT 1 FROM approval_step_approvers a JOIN approval_steps s ON s.id = a.step_id
          WHERE a.request_id = r.id AND a.user_id = ${me}::uuid AND a.status = 'PENDING'
            AND s.step_index = r.current_step AND s.status = 'PENDING'
            ${q.box === 'delegated' ? Prisma.sql`AND a.delegated_from_user_id IS NOT NULL` : Prisma.empty})`);
      } else if (q.box === 'requested') {
        conds.push(Prisma.sql`r.requester_user_id = ${me}::uuid`);
      } else {
        conds.push(Prisma.sql`EXISTS (SELECT 1 FROM approval_actions x WHERE x.request_id = r.id AND x.actor_user_id = ${me}::uuid
          AND x.action IN ('APPROVE', 'REJECT', 'RETURN'))`);
      }
      if (q.entityKey) conds.push(Prisma.sql`r.entity_key = ${q.entityKey}`);
      if (q.status) conds.push(Prisma.sql`r.status = ${q.status}::"ApprovalRequestStatus"`);
      if (q.overdue !== undefined) {
        const od = Prisma.sql`EXISTS (SELECT 1 FROM approval_steps s2 WHERE s2.request_id = r.id AND s2.step_index = r.current_step
          AND s2.status = 'PENDING' AND s2.due_at < now())`;
        conds.push(q.overdue ? od : Prisma.sql`NOT ${od}`);
      }
      if (q.cursor) {
        const c = decodeCursor(q.cursor);
        conds.push(Prisma.sql`(r.created_at, r.id) < (${c.d}, ${c.id}::uuid)`);
      }
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id FROM approval_requests r WHERE ${Prisma.join(conds, ' AND ')}
         ORDER BY r.created_at DESC, r.id DESC LIMIT ${q.limit + 1}`;
      const page = ids.slice(0, q.limit).map((x) => x.id);
      const [reqs, steps, mine] = await Promise.all([
        tx.approvalRequest.findMany({ where: { id: { in: page } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
        tx.approvalStep.findMany({ where: { requestId: { in: page } } }),
        tx.approvalStepApprover.findMany({ where: { requestId: { in: page }, userId: me, status: 'PENDING' } }),
      ]);
      const names = await this.names(tx, [
        ...reqs.map((r) => r.requesterUserId),
        ...mine.map((m) => m.delegatedFromUserId),
      ]);
      const now = new Date();
      const data = reqs.map((r) => {
        const step = steps.find((s) => s.requestId === r.id && s.stepIndex === r.currentStep);
        const m = mine.find((x) => x.requestId === r.id && x.stepId === step?.id);
        return this.item(r, step, m, names, now);
      });
      const last = reqs.at(-1);
      return {
        data,
        nextCursor: ids.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
        hasMore: ids.length > q.limit,
      };
    });
  }

  /** Request detail: participants (requester, any approver ever) or rule managers; others → 404. */
  async detail(auth: AuthContext, authz: Authz, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const r = await tx.approvalRequest.findFirst({ where: { id } });
      if (!r) throw notFound();
      const participant = r.requesterUserId === auth.userId || (await this.isParticipant(tx, id, auth.userId));
      if (!participant && !authz.permissions.has(PERM.approvalRuleManage)) throw notFound();
      const [steps, approvers, actions, record] = await Promise.all([
        tx.approvalStep.findMany({ where: { requestId: id }, orderBy: { stepIndex: 'asc' } }),
        tx.approvalStepApprover.findMany({ where: { requestId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
        tx.approvalAction.findMany({ where: { requestId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
        tx.entityRecord.findFirst({ where: { id: r.recordId } }),
      ]);
      const ev = record
        ? await tx.dynamicEntityVersion.findFirst({ where: { entityKey: r.entityKey, version: record.entityVersion } })
        : null;
      const names = await this.names(tx, [
        r.requesterUserId,
        ...approvers.flatMap((a) => [a.userId, a.delegatedFromUserId]),
        ...actions.flatMap((a) => [a.actorUserId, a.onBehalfOfUserId]),
      ]);
      const ref = (u: string | null) => (u ? { id: u, name: names.get(u) ?? '' } : null);
      const now = new Date();
      const cur = steps.find((s) => s.stepIndex === r.currentStep);
      const mineNow = approvers.find((a) => a.stepId === cur?.id && a.userId === auth.userId && a.status === 'PENDING');
      const def = await this.ruleDef(tx, r);
      const pending = r.status === 'PENDING';
      const selfBlocked = r.requesterUserId === auth.userId && def.selfApproval === 'FORBIDDEN';
      const canDecide =
        pending &&
        !!mineNow &&
        !selfBlocked &&
        authz.permissions.has(PERM.approvalAct) &&
        (await this.routing.canDecide(tx, auth.userId, targetOf(r)));
      const formVersion = record?.entityVersion ?? 0;
      return {
        ...this.item(r, cur, mineNow, names, now),
        ruleVersion: r.ruleVersion,
        comment: r.comment,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        record: {
          id: r.recordId,
          entityKey: r.entityKey,
          title: record?.title ?? r.title,
          data: (record?.data ?? {}) as Record<string, unknown>,
          stateKey: record?.stateKey ?? null,
          version: record?.version ?? 0,
          formKey: r.entityKey,
          formVersion,
        },
        form: { key: r.entityKey, version: formVersion, schema: ev ? asDefinition(ev.definition).schema : null },
        workflow: { key: r.workflowKey, version: r.workflowVersion },
        steps: steps.map((s) => ({
          index: s.stepIndex,
          mode: s.mode as 'ANY' | 'ALL',
          status: s.status,
          startedAt: s.startedAt?.toISOString() ?? null,
          dueAt: s.dueAt?.toISOString() ?? null,
          escalationLevel: s.escalationLevel,
          approvers: approvers
            .filter((a) => a.stepId === s.id)
            .map((a) => ({
              userId: a.userId,
              name: names.get(a.userId) ?? '',
              status: a.status,
              via: a.via,
              delegatedFrom: ref(a.delegatedFromUserId),
              reason: parseReason(a.reason),
              decidedAt: a.decidedAt?.toISOString() ?? null,
            })),
        })),
        history: actions.map((a: ApprovalAction) => ({
          id: a.id,
          action: a.action,
          stepIndex: a.stepIndex,
          actor: ref(a.actorUserId),
          onBehalfOf: ref(a.onBehalfOfUserId),
          comment: a.comment,
          details: (a.details ?? {}) as Record<string, unknown>,
          createdAt: a.createdAt.toISOString(),
        })),
        can: {
          approve: canDecide,
          reject: canDecide,
          return: canDecide,
          delegate: canDecide && def.delegationAllowed,
          comment: pending && participant,
          cancel: pending && r.requesterUserId === auth.userId,
        },
      };
    });
  }

  // ───────────────────────────── delegations ─────────────────────────────

  private delegationView(
    d: {
      id: string;
      fromUserId: string;
      toUserId: string;
      startsOn: Date;
      endsOn: Date;
      entityKeys: string[];
      reason: string;
      revokedAt: Date | null;
      createdAt: Date;
    },
    names: Map<string, string>,
    today: string,
  ) {
    const s = d.startsOn.toISOString().slice(0, 10);
    const e = d.endsOn.toISOString().slice(0, 10);
    const status = d.revokedAt ? 'REVOKED' : today < s ? 'SCHEDULED' : today > e ? 'EXPIRED' : 'ACTIVE';
    return {
      id: d.id,
      from: { id: d.fromUserId, name: names.get(d.fromUserId) ?? '' },
      to: { id: d.toUserId, name: names.get(d.toUserId) ?? '' },
      startsOn: s,
      endsOn: e,
      entityKeys: d.entityKeys,
      reason: d.reason,
      status: status,
      createdAt: d.createdAt.toISOString(),
    };
  }

  private async tenantToday(tx: Tx, tenantId: string) {
    const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
    return todayIn(t?.timezone ?? 'Asia/Kolkata');
  }

  async delegations(auth: AuthContext, authz: Authz, who: 'mine' | 'all') {
    if (who === 'all' && !authz.permissions.has(PERM.approvalRuleManage)) {
      throw new AppError('FORBIDDEN', 'You do not have access to this function', {
        permission: PERM.approvalRuleManage,
      });
    }
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.approvalDelegation.findMany({
        where: who === 'all' ? {} : { OR: [{ fromUserId: auth.userId }, { toUserId: auth.userId }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 500,
      });
      const names = await this.names(
        tx,
        rows.flatMap((r) => [r.fromUserId, r.toUserId]),
      );
      const today = await this.tenantToday(tx, auth.tenantId);
      return rows.map((r) => this.delegationView(r, names, today));
    });
  }

  async createDelegation(auth: AuthContext, authz: Authz, input: In<typeof DelegationCreateRequest>) {
    const from = input.fromUserId ?? auth.userId;
    if (from !== auth.userId && !authz.permissions.has(PERM.approvalRuleManage)) {
      throw new AppError('FORBIDDEN', 'Only rule managers delegate for someone else', {
        permission: PERM.approvalRuleManage,
      });
    }
    if (input.endsOn < input.startsOn) {
      throw new AppError('VALIDATION_FAILED', 'The end is before the start', [
        { path: 'endsOn', code: 'BEFORE_START' },
      ]);
    }
    if (input.toUserId === from) {
      throw new AppError('VALIDATION_FAILED', 'Choose someone else', [{ path: 'toUserId', code: 'SELF' }]);
    }
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`delegation:${from}`}))`;
      const users = await tx.user.findMany({
        where: { id: { in: [from, input.toUserId] } },
        select: { id: true, status: true },
      });
      if (!users.some((u) => u.id === from)) {
        throw new AppError('VALIDATION_FAILED', 'Unknown person', [{ path: 'fromUserId', code: 'NOT_FOUND' }]);
      }
      const to = users.find((u) => u.id === input.toUserId);
      if (!to || to.status !== 'ACTIVE') {
        throw new AppError('VALIDATION_FAILED', 'This person cannot approve', [
          { path: 'toUserId', code: 'NOT_ELIGIBLE' },
        ]);
      }
      const today = await this.tenantToday(tx, auth.tenantId);
      if (input.endsOn < today) {
        throw new AppError('VALIDATION_FAILED', 'The period is over', [{ path: 'endsOn', code: 'IN_PAST' }]);
      }
      const overlap = await tx.approvalDelegation.findFirst({
        where: {
          fromUserId: from,
          revokedAt: null,
          startsOn: { lte: new Date(`${input.endsOn}T00:00:00Z`) },
          endsOn: { gte: new Date(`${input.startsOn}T00:00:00Z`) },
        },
      });
      if (overlap) {
        throw new AppError('CONFLICT', 'A delegation already covers part of this period', {
          reason: 'OVERLAP',
          delegationId: overlap.id,
        });
      }
      const d = await tx.approvalDelegation.create({
        data: {
          tenantId: auth.tenantId,
          fromUserId: from,
          toUserId: input.toUserId,
          startsOn: new Date(`${input.startsOn}T00:00:00Z`),
          endsOn: new Date(`${input.endsOn}T00:00:00Z`),
          entityKeys: input.entityKeys,
          reason: input.reason,
          createdBy: auth.userId,
        },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'approval.delegation_created',
        entity: 'approval_delegation',
        entityId: d.id,
        after: {
          fromUserId: from,
          toUserId: input.toUserId,
          startsOn: input.startsOn,
          endsOn: input.endsOn,
          entityKeys: input.entityKeys,
        },
        reason: input.reason,
      });
      // Pending steps of the delegator get the delegate now (period already started); later starts: the hourly job.
      if (input.startsOn <= today) await this.applyDelegations(tx, from);
      const names = await this.names(tx, [from, input.toUserId]);
      return this.delegationView(d, names, today);
    });
  }

  /** Adds active delegates to the pending steps of `fromUserId` (rules that allow delegation). Returns rows added. */
  private async applyDelegations(tx: Tx, fromUserId: string): Promise<number> {
    const rows = await tx.approvalStepApprover.findMany({
      where: { userId: fromUserId, status: 'PENDING', delegatedFromUserId: null },
    });
    let n = 0;
    for (const a of rows) {
      const req = await tx.approvalRequest.findUniqueOrThrow({ where: { id: a.requestId } });
      const step = await tx.approvalStep.findUniqueOrThrow({ where: { id: a.stepId } });
      if (req.status !== 'PENDING' || step.status !== 'PENDING') continue;
      const def = await this.ruleDef(tx, req);
      if (!def.delegationAllowed) continue;
      const exclude = def.selfApproval === 'FORBIDDEN' ? [req.requesterUserId] : [];
      const dels = await this.routing.delegatesOf(tx, [fromUserId], req.entityKey, exclude, targetOf(req));
      n += (await this.addApprovers(tx, req, { ...def, delegationAllowed: false }, step, dels)).length;
    }
    return n;
  }

  async revokeDelegation(auth: AuthContext, authz: Authz, id: string, input: In<typeof DelegationRevokeRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const d = await tx.approvalDelegation.findFirst({ where: { id } });
      if (!d || (d.fromUserId !== auth.userId && !authz.permissions.has(PERM.approvalRuleManage))) {
        throw new AppError('NOT_FOUND', 'Delegation not found');
      }
      if (d.revokedAt) throw new AppError('CONFLICT', 'Already revoked', { reason: 'NO_CHANGE' });
      const saved = await tx.approvalDelegation.update({ where: { id }, data: { revokedAt: new Date() } });
      // Pending delegate rows that came from this delegator go away (a decision already made stays).
      await tx.approvalStepApprover.updateMany({
        where: { userId: d.toUserId, delegatedFromUserId: d.fromUserId, status: 'PENDING', via: 'DELEGATED' },
        data: { status: 'REMOVED' },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'approval.delegation_revoked',
        entity: 'approval_delegation',
        entityId: id,
        before: { revokedAt: null },
        after: { revokedAt: saved.revokedAt },
        reason: input.reason,
      });
      const names = await this.names(tx, [d.fromUserId, d.toUserId]);
      return this.delegationView(saved, names, await this.tenantToday(tx, auth.tenantId));
    });
  }

  // ───────────────────────────── SLA / re-routing (jobs) ─────────────────────────────

  /**
   * One pass over the organization in `tx` (its RLS context; hierarchy_today() = the organization's local day):
   * consume `hierarchy.nodes_removed`, re-route approvers who can no longer decide, add delegates whose period has
   * started, send due reminders and escalate steps past their SLA. Idempotent: reminder counter on the step, the SLA
   * clock restarts after an escalation, one marker row per consumed outbox event.
   */
  async maintain(tx: Tx, tenantId: string, now = new Date()) {
    const totals = { reminders: 0, escalated: 0, rerouted: 0, nodeEvents: 0, delegatesAdded: 0 };
    await this.consumeNodesRemoved(tx, tenantId, totals);
    const steps = await tx.approvalStep.findMany({ where: { status: 'PENDING' }, orderBy: { startedAt: 'asc' } });
    for (const step of steps) {
      const req = await tx.approvalRequest.findUniqueOrThrow({ where: { id: step.requestId } });
      if (req.status !== 'PENDING' || req.currentStep !== step.stepIndex) continue;
      const def = await this.ruleDef(tx, req);
      const s = def.steps[step.stepIndex];
      if (!s) continue;
      totals.rerouted += await this.reroute(tx, req, def, step, null, 'AUTO');
      if (def.delegationAllowed) {
        const principals = await tx.approvalStepApprover.findMany({
          where: { stepId: step.id, status: 'PENDING', delegatedFromUserId: null },
        });
        totals.delegatesAdded += (
          await this.addApprovers(
            tx,
            req,
            def,
            step,
            principals.map((p) => ({
              userId: p.userId,
              nodeId: p.nodeId,
              via: p.via as Resolved['via'],
              reason: parseReason(p.reason),
            })),
          )
        ).length;
      }
      if (step.startedAt && s.reminderHours.length) {
        const due = s.reminderHours.filter((h) => step.startedAt!.getTime() + h * HOUR <= now.getTime()).length;
        if (due > step.remindersSent) {
          const approvers = await tx.approvalStepApprover.findMany({ where: { stepId: step.id, status: 'PENDING' } });
          await tx.approvalStep.update({ where: { id: step.id }, data: { remindersSent: due } });
          await this.log(tx, req, 'REMIND', null, null, null, { reminder: due });
          await this.outbox.enqueue(tx, {
            tenantId,
            aggregateType: 'approval_request',
            aggregateId: req.id,
            eventType: 'approval.reminder',
            payload: {
              requestId: req.id,
              stepIndex: step.stepIndex,
              approverIds: approvers.map((a) => a.userId),
              reminder: due,
            },
          });
          totals.reminders++;
        }
      }
      const fresh = await tx.approvalStep.findUniqueOrThrow({ where: { id: step.id } });
      if (fresh.dueAt && fresh.dueAt <= now && s.escalation !== 'NONE') {
        totals.escalated += await this.escalate(tx, req, def, fresh, s, now);
      }
    }
    return totals;
  }

  private async escalate(
    tx: Tx,
    req: ApprovalRequest,
    def: RuleDef,
    step: ApprovalStep,
    s: RuleDef['steps'][number],
    now: Date,
  ): Promise<number> {
    const current = await tx.approvalStepApprover.findMany({ where: { stepId: step.id, status: 'PENDING' } });
    const exclude = [
      ...(def.selfApproval === 'FORBIDDEN' ? [req.requesterUserId] : []),
      ...current.map((c) => c.userId),
    ];
    let target: Resolved[] = [];
    if (s.escalation === 'NEXT_LEVEL') {
      const nodes = [...new Set(current.map((a) => a.nodeId).filter((x): x is string => !!x))];
      target = nodes.length ? await this.routing.nextLevel(tx, def.treeKey, nodes, exclude, targetOf(req)) : [];
    }
    if (!target.length) {
      target = (await this.routing.orgAdmins(tx, exclude, targetOf(req))).map((r) => ({
        ...r,
        via: 'ESCALATED' as const,
        reason: { code: 'ESCALATED', params: { to: 'ORG_ADMIN' } },
      }));
    }
    const added = await this.addApprovers(tx, req, def, step, target);
    // The SLA clock restarts for the wider group (one escalation per SLA period, never one per job run).
    await tx.approvalStep.update({
      where: { id: step.id },
      data: { escalationLevel: { increment: 1 }, dueAt: new Date(now.getTime() + (s.slaHours ?? 24) * HOUR) },
    });
    await tx.approvalEscalation.create({
      data: {
        tenantId: req.tenantId,
        requestId: req.id,
        stepId: step.id,
        cause: 'SLA',
        fromUserIds: current.map((c) => c.userId),
        toUserIds: added,
      },
    });
    await this.log(tx, req, 'ESCALATE', null, null, null, {
      cause: 'SLA',
      level: step.escalationLevel + 1,
      toUserIds: added,
    });
    await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: now } });
    await this.outbox.enqueue(tx, {
      tenantId: req.tenantId,
      aggregateType: 'approval_request',
      aggregateId: req.id,
      eventType: 'approval.escalated',
      payload: { requestId: req.id, stepIndex: step.stepIndex, toUserIds: added, level: step.escalationLevel + 1 },
    });
    return 1;
  }

  /**
   * Removes approvers who can no longer decide (not ACTIVE / no approval permission / record out of scope / no longer
   * on the node they were routed through / node removed) and, when no principal approver is left (or the
   * requester's node was removed), re-resolves the step from the requester's current node (parent first, then the
   * Org Admins). Returns 1 when the step changed.
   */
  private async reroute(
    tx: Tx,
    req: ApprovalRequest,
    def: RuleDef,
    step: ApprovalStep,
    removedNodes: Set<string> | null,
    cause: string,
    sourceEventId: string | null = null,
  ): Promise<number> {
    const pending = await tx.approvalStepApprover.findMany({ where: { stepId: step.id, status: 'PENDING' } });
    const target = targetOf(req);
    const gone: ApprovalStepApprover[] = [];
    const causes = new Set<string>();
    for (const a of pending) {
      if (removedNodes && a.nodeId && removedNodes.has(a.nodeId)) {
        gone.push(a);
        causes.add('NODE_REMOVED');
      } else if (!(await this.routing.canDecide(tx, a.userId, target))) {
        gone.push(a);
        causes.add('NOT_ELIGIBLE');
      } else if ((a.via === 'ROUTE' || a.via === 'REROUTED' || a.via === 'ESCALATED') && a.nodeId) {
        if (!(await this.routing.stillOnNode(tx, a.userId, a.nodeId))) {
          gone.push(a);
          causes.add('TRANSFERRED');
        }
      }
    }
    if (cause === 'AUTO') {
      cause = causes.has('NOT_ELIGIBLE') ? 'DEACTIVATED' : causes.has('TRANSFERRED') ? 'TRANSFERRED' : 'NODE_REMOVED';
    }
    const requesterMoved = !!(removedNodes && req.requesterNodeId && removedNodes.has(req.requesterNodeId));
    if (!gone.length && !requesterMoved) return 0;
    if (gone.length) {
      await tx.approvalStepApprover.updateMany({
        where: { id: { in: gone.map((g) => g.id) } },
        data: { status: 'REMOVED' },
      });
      // Delegates of a removed principal go too.
      await tx.approvalStepApprover.updateMany({
        where: { stepId: step.id, status: 'PENDING', delegatedFromUserId: { in: gone.map((g) => g.userId) } },
        data: { status: 'REMOVED' },
      });
    }
    const left = await tx.approvalStepApprover.count({
      where: { stepId: step.id, status: 'PENDING', delegatedFromUserId: null },
    });
    let added: string[] = [];
    if (!left || requesterMoved) {
      const node = await this.routing.primaryNode(tx, req.requesterUserId, def.treeKey);
      if (node?.id !== req.requesterNodeId) {
        await tx.approvalRequest.update({ where: { id: req.id }, data: { requesterNodeId: node?.id ?? null } });
      }
      const people = (
        await this.routing.resolveStep(tx, def, def.steps[step.stepIndex]!, req.requesterUserId, node, target)
      ).map((p) => ({
        ...p,
        via: 'REROUTED' as const,
        reason: { code: 'REROUTED', params: { cause, previous: p.reason } },
      }));
      added = await this.addApprovers(tx, req, def, step, people);
    }
    await tx.approvalEscalation.create({
      data: {
        tenantId: req.tenantId,
        requestId: req.id,
        stepId: step.id,
        cause,
        sourceEventId,
        fromUserIds: gone.map((g) => g.userId),
        toUserIds: added,
      },
    });
    await this.log(tx, req, 'REROUTE', null, null, null, { cause, removed: gone.map((g) => g.userId), added });
    await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: new Date() } });
    await this.outbox.enqueue(tx, {
      tenantId: req.tenantId,
      aggregateType: 'approval_request',
      aggregateId: req.id,
      eventType: 'approval.rerouted',
      payload: { requestId: req.id, stepIndex: step.stepIndex, cause, removed: gone.map((g) => g.userId), added },
    });
    return 1;
  }

  /** Phase 5 outbox `hierarchy.nodes_removed` (escalation PARENT_THEN_ORG_ADMIN): each event once (marker row). */
  private async consumeNodesRemoved(tx: Tx, tenantId: string, totals: { nodeEvents: number; rerouted: number }) {
    const events = await tx.$queryRaw<{ id: string; payload: { removedNodeIds?: string[] } }[]>`
      SELECT e.id, e.payload FROM outbox_events e
       WHERE e.event_type = 'hierarchy.nodes_removed'
         AND NOT EXISTS (SELECT 1 FROM approval_escalations x WHERE x.source_event_id = e.id AND x.request_id IS NULL)
       ORDER BY e.created_at, e.id LIMIT 100`;
    for (const e of events) {
      const removed = new Set(e.payload.removedNodeIds ?? []);
      if (removed.size) {
        const ids = [...removed];
        // Only steps touching a removed node (an approver routed through it, or the requester's node).
        const hit = await tx.$queryRaw<{ id: string }[]>`
          SELECT DISTINCT s.id FROM approval_steps s JOIN approval_requests r ON r.id = s.request_id
           WHERE s.status = 'PENDING' AND r.status = 'PENDING' AND s.step_index = r.current_step
             AND (r.requester_node_id = ANY(${ids}::uuid[])
               OR EXISTS (SELECT 1 FROM approval_step_approvers a WHERE a.step_id = s.id AND a.status = 'PENDING'
                            AND a.node_id = ANY(${ids}::uuid[])))`;
        for (const { id } of hit) {
          const step = await tx.approvalStep.findUniqueOrThrow({ where: { id } });
          const req = await tx.approvalRequest.findUniqueOrThrow({ where: { id: step.requestId } });
          totals.rerouted += await this.reroute(
            tx,
            req,
            await this.ruleDef(tx, req),
            step,
            removed,
            'NODE_REMOVED',
            e.id,
          );
        }
      }
      await tx.approvalEscalation.create({ data: { tenantId, cause: 'NODE_REMOVED', sourceEventId: e.id } });
      totals.nodeEvents++;
    }
  }

  /** Immediate re-routing for one person (deactivation / exit / transfer hooks, in the caller's transaction). */
  async rerouteForUser(tx: Tx, userId: string, cause: 'DEACTIVATED' | 'TRANSFERRED') {
    const rows = await tx.approvalStepApprover.findMany({ where: { userId, status: 'PENDING' } });
    let n = 0;
    for (const stepId of new Set(rows.map((r) => r.stepId))) {
      const step = await tx.approvalStep.findUniqueOrThrow({ where: { id: stepId } });
      if (step.status !== 'PENDING') continue;
      const req = await tx.approvalRequest.findUniqueOrThrow({ where: { id: step.requestId } });
      if (req.status !== 'PENDING') continue;
      n += await this.reroute(tx, req, await this.ruleDef(tx, req), step, null, cause);
    }
    return n;
  }
}
