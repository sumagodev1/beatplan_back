import { geoKeysOf, hidePositions, PositionAccess } from '../rbac/position-access.js';
import { Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { WorkflowDefinition } from '../contracts/bootstrap.js';
import { type AuthContext, systemActor } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { ClientRequests, operationIdReused } from '../common/idempotency/client-requests.js';
import { UserLifecycleHooks } from '../common/lifecycle/user-lifecycle.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { logger } from '../common/logging/logger.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  ApprovalActionRequest,
  ApprovalBulkRequest,
  ApprovalInboxQuery,
  ApprovalSettingsUpdateRequest,
  DelegationCreateRequest,
  DelegationRevokeRequest,
} from '../contracts/approvals.js';
import { tenantToday } from '../forms-runtime/form-runtime.service.js';
import { asDefinition } from '../entities/entity-studio.service.js';
import {
  type ApprovalAction,
  type ApprovalRequest,
  type ApprovalStep,
  type ApprovalStepApprover,
  Prisma,
} from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { wordsOf } from '../masters/term-text.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { WorkflowRuntimeService, type ApprovalContext } from '../workflows/workflow-runtime.service.js';
import {
  ApprovalRoutingService,
  DEFAULT_FALLBACK_ROLE_KEYS,
  type Resolved,
  type ScopeTarget,
} from './approval-routing.service.js';
import { ApprovalRulesService, parseRule, type RuleDef } from './approval-rules.service.js';
import { APPROVALS_MODULE } from './approvals.constants.js';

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
    throw new AppError('VALIDATION_FAILED', 'Invalid cursor', [{ path: 'cursor', code: 'INVALID' }]);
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
/**
 * Approver rows that make someone a participant of a request: REMOVED (re-routed away, revoked delegation) never does
 * (M2); SKIPPED (still pending when the step / request was decided by others) does.
 */
const PARTICIPANT_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'SKIPPED'];
type Totals = {
  reminders: number;
  escalated: number;
  rerouted: number;
  nodeEvents: number;
  delegatesAdded: number;
  cancelled: number;
};
/**
 * People who may not decide a request when the rule forbids self-approval: the requester and, for core planning
 * objects (plans, plan changes, targets, carry-forward), the person the record is about (SEC8-M1).
 */
const CORE_SELF_KEYS = new Set([
  'plan',
  'plan_change',
  'target',
  'carry_forward',
  // Phase 9 (§9): every core object — the person the record is about never decides it
  'attendance_correction',
  'leave_request',
  'expense_claim',
  'task',
  'visit',
  'customer_verification',
]);
const selfIds = (r: ApprovalRequest, def: { selfApproval?: string }): string[] =>
  def.selfApproval === 'FORBIDDEN'
    ? [r.requesterUserId, ...(CORE_SELF_KEYS.has(r.entityKey) && r.ownerUserId ? [r.ownerUserId] : [])]
    : [];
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
type ReqLabels = {
  entityLabels: Record<string, string>;
  actionLabels: Record<string, string>;
  fromStateLabels: Record<string, string>;
  toStateLabels: Record<string, string>;
  ruleLabels: Record<string, string>;
};
const EMPTY_LABELS: ReqLabels = {
  entityLabels: {},
  actionLabels: {},
  fromStateLabels: {},
  toStateLabels: {},
  ruleLabels: {},
};

/**
 * Phase 8: a core object (plan, plan change, …) routed by the engine. `decided` runs in the deciding transaction
 * instead of the workflow runtime's resolveApproval (there is no entity record).
 */
export type PlanStop = {
  itemId: string;
  date: string | null;
  sequence: number | null;
  customerId: string | null;
  customerName: string | null;
  customerCode: string | null;
  city: string | null;
  areaName: string | null;
  purposeCode: string | null;
  timeFrom: string | null;
  timeTo: string | null;
};
export const PLAN_STOPS_MAX = 500;

export type CoreApprovalHandler = {
  decided(
    tx: Tx,
    req: ApprovalRequest,
    outcome: Decision,
    actorUserId: string | null,
    comment: string | null,
    /**
     * simulator round 3: `notice` = the template key of the requester's own decision notice this handler sent (leave
     * decided, claim decided / returned). approval.decided then stays silent while that notice's event is on — one
     * notification per decision.
     */
  ): Promise<void | { notice?: string | null }>;
  /**
   * Phase 9 (§8): per-item adjustments sent with an APPROVE (expense claims). Runs before the decision is logged; throw
   * an AppError to refuse. Returns what is stored with the approval action.
   */
  adjust?(
    tx: Tx,
    req: ApprovalRequest,
    adjustments: { itemId: string; approvedAmount: number; comment?: string | null }[],
    actorUserId: string,
  ): Promise<Record<string, unknown>>;
  /** Simulator part 2 N4: ordered stops of the record (plans), at most `limit` rows. */
  stops?(tx: Tx, req: ApprovalRequest, limit: number): Promise<PlanStop[]>;
  /** Display labels when the object has no dynamic entity / workflow of its own (e.g. plan change requests). */
  display?: {
    /** terminology keys (labels = the organization's terminology, else the platform default) */
    entityTerm: string;
    actionTerms: Record<string, string>;
    stateTerms: Record<string, string>;
  };
};

/**
 * A core record (task, claim, leave, correction, plan, …) handed to the approval engine (review L9): the fields the
 * engine reads, with the record's own data for rule conditions.
 */
export type CoreApprovalRecord = {
  id: string;
  version: number;
  title: string;
  stateKey: string;
  data: Record<string, unknown>;
  ownerUserId: string | null;
  nodeId: string | null;
  entityVersion?: number;
};
export type CoreApprovalContext = Omit<ApprovalContext, 'auth' | 'record'> & {
  auth: Pick<AuthContext, 'tenantId' | 'userId'>;
  record: CoreApprovalRecord;
};

/**
 * Core objects whose request title is only derived parts (person, customer, period, number): `titleParts.text` is null
 * for them. Any other title (task, dynamic record) is the person's own words.
 */
const DERIVED_TITLE = new Set([
  'leave_request',
  'attendance_correction',
  'plan',
  'plan_change',
  'visit',
  'carry_forward',
  'target',
  'customer_verification',
  'expense_claim',
]);

@Injectable()
export class ApprovalsService implements OnModuleInit {
  private readonly core = new Map<string, CoreApprovalHandler>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly rules: ApprovalRulesService,
    private readonly routing: ApprovalRoutingService,
    private readonly workflow: WorkflowRuntimeService,
    private readonly entitlements: EntitlementService,
    private readonly config: TenantConfigService,
    private readonly clientRequests: ClientRequests,
    @Optional() private readonly lifecycle?: UserLifecycleHooks,
    @Optional() private readonly positions?: PositionAccess,
  ) {}

  onModuleInit(): void {
    this.workflow.setApprovalHook({
      wouldApply: async (tx, ctx) => !!(await this.match(tx, { ...ctx, comment: null })),
      request: (tx, ctx) => this.createRequest(tx, ctx),
      watchedFields: async (tx, entityKey, transitions) =>
        (await this.moduleOn(tx)) ? this.rules.watchedFields(tx, entityKey, transitions) : new Set<string>(),
    });
    // Deactivation / exit / transfer of a person: their pending steps are re-routed in the same transaction.
    this.lifecycle?.on(async (tx, e) => {
      if (e.change === 'ROLES_CHANGED') return;
      for (const userId of e.userIds) await this.rerouteForUser(tx, userId, e.change);
    });
  }

  /**
   * Simulator part 2 N4: the ordered stops of a plan request for its participants (the plan's owner is in every
   * approver's scope — routing checks it); null for other records and for HIDDEN (rule managers outside the request).
   * Phase 11 (SEC10-4 L2): the stops are the plan as it is NOW, so once the request is decided they are shown to
   * anyone but the owner (requester included) only while the owner is still in the reader's approval scope (else null,
   * as for a rule manager); a pending request keeps the routing's guarantee.
   */
  private async stopsOf(
    tx: Tx,
    auth: AuthContext,
    r: ApprovalRequest,
    dataSource: 'LIVE' | 'SNAPSHOT' | 'HIDDEN',
  ): Promise<{ planStops: PlanStop[] | null; planStopsTruncated: boolean }> {
    const core = dataSource === 'HIDDEN' ? undefined : this.core.get(r.entityKey);
    if (!core?.stops) return { planStops: null, planStopsTruncated: false };
    // Phase 11 review of B0 (#2): only the owner skips the scope check — a requester who submitted for somebody else
    // reads the stops of a decided request only while the owner is in their approval scope, like an approver
    const owner = auth.userId === r.ownerUserId;
    if (r.status !== 'PENDING' && !owner && !(await this.routing.canDecide(tx, auth.userId, targetOf(r))))
      return { planStops: null, planStopsTruncated: false };
    const rows = await core.stops(tx, r, PLAN_STOPS_MAX + 1);
    return { planStops: rows.slice(0, PLAN_STOPS_MAX), planStopsTruncated: rows.length > PLAN_STOPS_MAX };
  }

  /** Phase 8: registers the decision handler of a core object (entity key of CORE_APPROVAL_ENTITIES). */
  registerCore(entityKey: string, handler: CoreApprovalHandler): void {
    this.core.set(entityKey, handler);
  }

  /**
   * Phase 8: raises an approval request for a core object when an ACTIVE rule matches (approvals module on); null
   * otherwise (the caller applies its own fallback: manual approval by a permission holder). Refuses with 409
   * NO_APPROVER like entity records.
   */
  requestCore(tx: Tx, ctx: CoreApprovalContext): Promise<{ requestId: string } | null> {
    // the engine reads only these fields of a record (review L9: one typed seam instead of casts in every module)
    const record = { ...ctx.record, deletedAt: null } as unknown as ApprovalContext['record'];
    return this.createRequest(tx, { ...ctx, auth: systemActor(ctx.auth.tenantId, ctx.auth.userId), record });
  }

  /** Phase 8: cancels a pending request of a core object (the object was withdrawn / cancelled / replaced). */
  /**
   * Which of these pending requests may `userId` decide NOW (APPROVE / REJECT would not answer NOT_APPROVER /
   * SELF_APPROVAL_FORBIDDEN): a PENDING approver of the current step (routed, delegated to, escalated to or fallback —
   * all are approver rows), not the requester / the person the record is about when the rule forbids self-approval,
   * holding approval.request.act (`canAct`) with the record in that grant's scope. Batch: three statements for any
   * number of requests (plan rows, §11.9.7).
   */
  async decidableRequests(
    tx: Tx,
    userId: string,
    canAct: boolean,
    requestIds: readonly string[],
  ): Promise<Set<string>> {
    const ok = new Set<string>();
    if (!canAct || !requestIds.length) return ok;
    const rows = await tx.$queryRaw<
      {
        id: string;
        requester: string;
        owner: string | null;
        node: string | null;
        tree: string | null;
        entity: string;
        self: string | null;
      }[]
    >`
      SELECT DISTINCT r.id::text, r.requester_user_id::text AS requester, r.owner_user_id::text AS owner,
             r.node_id::text AS node, r.node_tree_key AS tree, r.entity_key AS entity,
             rv.definition ->> 'selfApproval' AS self
        FROM approval_requests r
        JOIN approval_steps s ON s.request_id = r.id AND s.step_index = r.current_step AND s.status = 'PENDING'
        JOIN approval_step_approvers a ON a.step_id = s.id AND a.user_id = ${userId}::uuid AND a.status = 'PENDING'
        LEFT JOIN approval_rule_versions rv ON rv.rule_key = r.rule_key AND rv.version = r.rule_version
       WHERE r.id = ANY(${[...requestIds]}::uuid[]) AND r.status = 'PENDING'`;
    const mine = rows.filter((r) => {
      if ((r.self ?? 'FORBIDDEN') !== 'FORBIDDEN') return true;
      return r.requester !== userId && !(CORE_SELF_KEYS.has(r.entity) && r.owner === userId);
    });
    const inScope = await this.routing.decidableTargets(
      tx,
      userId,
      mine.map((r) => ({ ownerUserId: r.owner ?? r.requester, nodeId: r.node, nodeTreeKey: r.tree })),
    );
    mine.forEach((r, i) => inScope[i] && ok.add(r.id));
    return ok;
  }

  async cancelCore(tx: Tx, requestId: string, actorUserId: string | null, comment: string | null): Promise<void> {
    const req = await tx.approvalRequest.findFirst({ where: { id: requestId, status: 'PENDING' } });
    if (!req) return;
    await this.log(tx, req, 'CANCEL', actorUserId, comment, null, {});
    await this.finish(tx, req, 'CANCELLED', actorUserId, comment, true);
  }

  /** Is the approvals module enabled for the organization of `tx` (rules are inert when it is off, M6)? */
  private async moduleOn(tx: Tx): Promise<boolean> {
    const [t] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM tenants WHERE id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`;
    return !!t && (await this.entitlements.enabledModules(t.id)).includes(APPROVALS_MODULE);
  }

  private async match(tx: Tx, ctx: ApprovalContext) {
    if (!(await this.moduleOn(tx))) return null;
    return this.rules
      .evaluate(tx, {
        entityKey: ctx.entityKey,
        action: ctx.transition.action,
        boundRule: ctx.transition.approvalRule ?? null,
        data: (ctx.record.data ?? {}) as Record<string, unknown>,
        state: ctx.record.stateKey,
        requesterUserId: ctx.auth.userId,
        recordId: ctx.record.id,
      })
      .then((r) => r.matched);
  }

  // ───────────────────────────── creation / step start ─────────────────────────────

  private async createRequest(tx: Tx, ctx: ApprovalContext): Promise<{ requestId: string } | null> {
    const m = await this.match(tx, ctx);
    if (!m) return null;
    const target = await this.rules.target(
      tx,
      ctx.entityKey,
      ctx.record.ownerUserId ?? ctx.auth.userId,
      ctx.record.nodeId,
    );
    const node = await this.routing.routeNode(tx, m.def.treeKey, ctx.entityKey, ctx.auth.userId, target.ownerUserId);
    // Every step must have someone who may decide NOW (route or fallback roles): refuse instead of a request that
    // would get stuck at a later step (H6). Later changes are handled by re-routing / the stuck guard.
    const resolved: Resolved[][] = [];
    for (const [i, s] of m.def.steps.entries()) {
      const people = await this.routing.resolveStep(tx, m.def, s, ctx.auth.userId, node, target);
      if (!people.length) {
        throw new AppError('CONFLICT', 'Nobody can approve this request. Ask your administrator.', {
          reason: 'NO_APPROVER',
          ruleKey: m.rule.key,
          stepIndex: i,
        });
      }
      resolved.push(people);
    }
    const first = resolved[0]!;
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
        // What the approvers are asked about (shown once the request moved on / was decided, §11.8).
        recordSnapshot: {
          data: ctx.record.data ?? {},
          entityVersion: ctx.record.entityVersion,
          title: ctx.record.title,
        },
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
    const exclude = selfIds(req, def);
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
          delegationId: p.delegationId ?? null,
          reason: JSON.stringify(p.reason),
        },
      });
      added.push(p.userId);
    }
    return added;
  }

  /**
   * Starts step `index`. Nobody can decide it any more (people / scopes changed since submit): the request is
   * CANCELLED with the system reason NO_APPROVER (record released, audit + approval.stuck) instead of waiting
   * forever (H6). Returns false then.
   */
  private async startStep(
    tx: Tx,
    req: ApprovalRequest,
    def: RuleDef,
    index: number,
    resolved?: Resolved[],
  ): Promise<boolean> {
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
        await this.routing.routeNode(tx, def.treeKey, req.entityKey, req.requesterUserId, req.ownerUserId),
        targetOf(req),
      ));
    await this.addApprovers(tx, req, def, started, people);
    if (await this.pendingPrincipals(tx, started.id)) return true;
    await this.stuck(tx, req, index);
    return false;
  }

  private pendingPrincipals(tx: Tx, stepId: string) {
    return tx.approvalStepApprover.count({ where: { stepId, status: 'PENDING', delegatedFromUserId: null } });
  }

  /** No one can decide the current step: cancel with reason NO_APPROVER (system), audit + outbox approval.stuck. */
  private async stuck(tx: Tx, req: ApprovalRequest, stepIndex: number) {
    await this.log(tx, req, 'CANCEL', null, 'NO_APPROVER', null, { reason: 'NO_APPROVER', stepIndex });
    await this.finish(tx, req, 'CANCELLED', null, 'NO_APPROVER');
    await this.audit.record(tx, {
      tenantId: req.tenantId,
      actorUserId: null,
      action: 'approval.stuck',
      entity: 'approval_request',
      entityId: req.id,
      after: { reason: 'NO_APPROVER', stepIndex, recordId: req.recordId },
    });
    await this.outbox.enqueue(tx, {
      tenantId: req.tenantId,
      aggregateType: 'approval_request',
      aggregateId: req.id,
      eventType: 'approval.stuck',
      payload: { requestId: req.id, stepIndex, recordId: req.recordId, requesterUserId: req.requesterUserId },
    });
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
    const { action, comment = null, delegateToUserId = null, itemAdjustments = null } = input;
    const sent = {
      tenantId: auth.tenantId,
      userId: auth.userId,
      kind: 'APPROVAL_ACTION' as const,
      clientId: input.operationId,
      content: [id, action, comment, delegateToUserId, itemAdjustments],
    };
    const op = { id: input.operationId, contentHash: this.clientRequests.contentHash(sent) };
    if (prior) {
      if (
        prior.requestId !== id ||
        prior.actorUserId !== auth.userId ||
        this.clientRequests.differs(prior.contentHash, sent)
      )
        throw operationIdReused();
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
      await this.log(tx, req, 'CANCEL', auth.userId, input.comment ?? null, op, {});
      return this.result(await this.finish(tx, req, 'CANCELLED', auth.userId, input.comment ?? null), input.action);
    }
    if (input.action === 'COMMENT') {
      if (!participant) throw forbidden('NOT_APPROVER', 'You are not part of this request');
      await this.log(tx, req, 'COMMENT', auth.userId, input.comment ?? null, op, {});
      await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: new Date() } });
      return this.result(req, input.action);
    }
    // APPROVE / REJECT / RETURN / DELEGATE: an approver of the current step, still allowed to decide.
    if (selfIds(req, def).includes(auth.userId)) {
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
        selfIds(req, def).includes(to) ||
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
      await this.log(tx, req, 'DELEGATE', auth.userId, input.comment ?? null, op, { toUserId: to }, onBehalf);
      await tx.approvalRequest.update({ where: { id: req.id }, data: { updatedAt: new Date() } });
      return this.result(req, input.action);
    }
    const now = new Date();
    const status = input.action === 'APPROVE' ? 'APPROVED' : input.action === 'REJECT' ? 'REJECTED' : 'RETURNED';
    await tx.approvalStepApprover.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status, decidedAt: now },
    });
    const handler = this.core.get(req.entityKey);
    const adjusted =
      input.action === 'APPROVE' && input.itemAdjustments?.length && handler?.adjust
        ? await handler.adjust(tx, req, input.itemAdjustments, auth.userId)
        : {};
    await this.log(tx, req, input.action, auth.userId, input.comment ?? null, op, adjusted, onBehalf);
    if (input.action !== 'APPROVE') {
      await tx.approvalStep.update({ where: { id: step.id }, data: { status, decidedAt: now } });
      return this.result(await this.finish(tx, req, status, auth.userId, input.comment ?? null), input.action);
    }
    // ANY → the step is done; ALL → every principal approver (or one of their delegates) approved. An approval by
    // someone the step was ESCALATED to (SLA) acts for the overdue principals: escalated people are never extra
    // required approvers (M9).
    let stepDone = step.mode === 'ANY';
    if (!stepDone) {
      const all = await tx.approvalStepApprover.findMany({
        where: { stepId: step.id, status: { notIn: ['REMOVED', 'SKIPPED'] } },
      });
      const escalatedApproval = all.some((a) => a.via === 'ESCALATED' && a.status === 'APPROVED');
      const principals = new Set(
        all.filter((a) => !a.delegatedFromUserId && a.via !== 'ESCALATED').map((a) => a.userId),
      );
      const satisfied = new Set(
        all.filter((a) => a.status === 'APPROVED').map((a) => a.delegatedFromUserId ?? a.userId),
      );
      stepDone = escalatedApproval || [...principals].every((p) => satisfied.has(p));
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
      if (!(await this.startStep(tx, saved, def, saved.currentStep))) {
        return this.result(await tx.approvalRequest.findUniqueOrThrow({ where: { id: req.id } }), input.action);
      }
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
  private async finish(
    tx: Tx,
    req: ApprovalRequest,
    status: Decision,
    actor: string | null,
    comment: string | null,
    /** the core object itself cancelled the request: do not call its handler back */
    quiet = false,
  ) {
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
    const core = this.core.get(req.entityKey);
    let notice: string | null = null;
    if (core) {
      if (!quiet) notice = (await core.decided(tx, saved, status, actor, comment))?.notice ?? null;
    } else await this.workflow.resolveApproval(tx, req.tenantId, req.id, status, actor, comment);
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
        // simulator part 2 N3: the decider's reason goes into the requester's notification
        comment,
        // simulator round 3: the specific notice the core object sent (null = approval.decided is the notice)
        notice,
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
    op: { id: string; contentHash: string } | null,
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
        operationId: op?.id ?? null,
        contentHash: op?.contentHash ?? null,
      },
    });
  }

  /** An approver of the request who was not removed / skipped (revoked delegates and re-routed people are not). */
  private async isParticipant(tx: Tx, requestId: string, userId: string) {
    return !!(await tx.approvalStepApprover.findFirst({
      where: { requestId, userId, status: { in: PARTICIPANT_STATUSES } },
      select: { id: true },
    }));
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

  /**
   * Texts of the request types (entity keys) of these requests' organization, as the inbox names them, by the newest
   * request of each type (RPT-18, PHASE11_CONTRACT §4.2c). Only types that have requests.
   */
  async typeLabels(tx: Tx): Promise<Map<string, Record<string, string>>> {
    const newest = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT ON (entity_key) id::text FROM approval_requests ORDER BY entity_key, created_at DESC`;
    const reqs = newest.length
      ? await tx.approvalRequest.findMany({ where: { id: { in: newest.map((r) => r.id) } } })
      : [];
    const labels = await this.labels(tx, reqs);
    return new Map(reqs.map((r) => [r.entityKey, labels.get(r.id)?.entityLabels ?? {}]));
  }

  /**
   * Display labels of requests (Phase 7, carried-in GAPS): entity labels, the transition / states of the workflow
   * version the request was raised on (latest published when unknown), the rule labels. Missing → {}.
   */
  private async labels(tx: Tx, reqs: ApprovalRequest[]): Promise<Map<string, ReqLabels>> {
    const out = new Map<string, ReqLabels>();
    if (!reqs.length) return out;
    const lab = (j: unknown): Record<string, string> =>
      j && typeof j === 'object'
        ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
        : {};
    const entityKeys = [...new Set(reqs.map((r) => r.entityKey))];
    const ruleKeys = [...new Set(reqs.map((r) => r.ruleKey))];
    const wfKeys = [...new Set(reqs.map((r) => r.workflowKey).filter((x): x is string => !!x))];
    const [entities, rules, wfs] = await Promise.all([
      tx.dynamicEntity.findMany({ where: { key: { in: entityKeys } }, select: { key: true, labels: true } }),
      tx.approvalRule.findMany({ where: { key: { in: ruleKeys } }, select: { key: true, labels: true } }),
      wfKeys.length
        ? tx.workflowDefinition.findMany({
            where: { key: { in: wfKeys } },
            select: { key: true, version: true, isPublished: true, definition: true, labels: true },
          })
        : Promise.resolve([]),
    ]);
    const entityOf = new Map(entities.map((e) => [e.key, lab(e.labels)]));
    const ruleOf = new Map(rules.map((e) => [e.key, lab(e.labels)]));
    const defOf = (key: string | null, version: number | null) => {
      if (!key) return null;
      const all = wfs.filter((w) => w.key === key);
      const hit =
        (version != null ? all.find((w) => w.version === version) : undefined) ??
        all.filter((w) => w.isPublished).sort((a, b) => b.version - a.version)[0];
      const parsed = hit ? WorkflowDefinition.safeParse(hit.definition) : null;
      return parsed?.success ? parsed.data : null;
    };
    // core objects without an entity / workflow of their own name their parts by terminology keys (P8-S5)
    // every request's entity key too: the fallback name of a record type without entity / workflow labels (a visit)
    const termKeys = new Set<string>(entityKeys);
    for (const r of reqs) {
      const d = this.core.get(r.entityKey)?.display;
      if (!d) continue;
      termKeys.add(d.entityTerm);
      for (const k of [
        d.actionTerms[r.action],
        r.fromState && d.stateTerms[r.fromState],
        r.toState && d.stateTerms[r.toState],
      ])
        if (k) termKeys.add(k);
    }
    const terms = new Map<string, Record<string, string>>();
    if (termKeys.size) {
      const keys = [...termKeys];
      const [defs, own] = await Promise.all([
        tx.terminologyTerm.findMany({ where: { key: { in: keys } }, select: { key: true, labels: true } }),
        tx.tenantTerminology.findMany({
          where: { key: { in: keys }, deletedAt: null },
          select: { key: true, labels: true },
        }),
      ]);
      for (const d of defs) terms.set(d.key, lab(d.labels));
      for (const o of own) terms.set(o.key, wordsOf(lab(o.labels), terms.get(o.key)));
    }
    const term = (k: string | null | undefined) => (k ? (terms.get(k) ?? {}) : {});
    for (const r of reqs) {
      const own = this.core.get(r.entityKey)?.display;
      if (own) {
        out.set(r.id, {
          entityLabels: term(own.entityTerm),
          actionLabels: term(own.actionTerms[r.action]),
          fromStateLabels: term(r.fromState ? own.stateTerms[r.fromState] : null),
          toStateLabels: term(r.toState ? own.stateTerms[r.toState] : null),
          ruleLabels: ruleOf.get(r.ruleKey) ?? {},
        });
        continue;
      }
      const def = defOf(r.workflowKey, r.workflowVersion);
      const state = (code: string | null) => lab(code ? def?.states.find((x) => x.code === code)?.labels : null);
      // the transition asked for; a core object whose request starts after the transition (a submitted plan, B5)
      // is named by the action's own labels
      const tr =
        def?.transitions.find((t) => t.action === r.action && (!r.fromState || t.from === r.fromState)) ??
        def?.transitions.find((t) => t.action === r.action) ??
        null;
      out.set(r.id, {
        // core objects with a workflow of the same key (plan): the workflow's labels name the object
        entityLabels: (() => {
          const own =
            entityOf.get(r.entityKey) ??
            (r.workflowKey === r.entityKey
              ? lab(wfs.find((w) => w.key === r.workflowKey && w.version === r.workflowVersion)?.labels)
              : {});
          return Object.keys(own).length ? own : term(r.entityKey);
        })(),
        actionLabels: lab(tr?.labels),
        fromStateLabels: state(r.fromState),
        toStateLabels: state(r.toState),
        ruleLabels: ruleOf.get(r.ruleKey) ?? {},
      });
    }
    return out;
  }

  private item(
    r: ApprovalRequest,
    step: ApprovalStep | undefined,
    mine: ApprovalStepApprover | undefined,
    names: Map<string, string>,
    now: Date,
    labels: ReqLabels = EMPTY_LABELS,
  ) {
    const ref = (id: string | null | undefined) => (id ? { id, name: names.get(id) ?? '' } : null);
    const snap = (r.recordSnapshot ?? {}) as { data?: Record<string, unknown> };
    const d = snap.data ?? {};
    const str = (...k: string[]) => k.map((x) => d[x]).find((v): v is string => typeof v === 'string' && !!v) ?? null;
    const start = str('periodStart', 'periodFrom', 'fromDate', 'date', 'fromDay');
    const end = str('periodEnd', 'periodTo', 'toDate', 'date', 'toDay') ?? start;
    const value = typeof d.totalAmount === 'number' ? d.totalAmount : null;
    return {
      period: start
        ? { start, end: end!, label: str('periodLabel') ?? (start === end ? start : `${start} – ${end}`) }
        : null,
      amount: value !== null && typeof d.currency === 'string' ? { value, currency: d.currency } : null,
      subject: ref(r.ownerUserId ?? r.requesterUserId),
      facts: {
        leaveTypeCode: r.entityKey === 'leave_request' ? str('typeCode') : null,
        from: str('fromDate', 'periodFrom', 'periodStart'),
        to: str('toDate', 'periodTo', 'periodEnd'),
        date: str('date'),
        days: typeof d.days === 'number' ? d.days : null,
        kindCode: r.entityKey === 'attendance_correction' ? str('kind') : null,
        reasonCode: str('reasonCode'),
        categoryCode: str('categoryCode'),
        purposeCode: str('purposeCode'),
        dueAt: str('dueAt'),
        number: str('number'),
      },
      // simulator part 2: the parts of `title`, for a localized title on the client
      titleParts: {
        personName: ref(r.ownerUserId ?? r.requesterUserId)?.name || str('ownerName', 'userName'),
        customerName: str('customerName') ?? (r.entityKey === 'customer_verification' ? str('name') : null),
        number: str('number'),
        periodKind: !start
          ? null
          : ((['DAY', 'WEEK', 'MONTH'] as const).find((k) => k === str('kind', 'planKind', 'periodKind')) ?? 'RANGE'),
        text: DERIVED_TITLE.has(r.entityKey) ? null : r.title || null,
      },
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
      ...labels,
    };
  }

  /** Inbox (keyset on created_at desc, id desc). `requested` = own requests (any user); the other boxes need approval.inbox.view. */
  /** GET /approvals/inbox/count (§11.10.3): one aggregate over the same predicate as box=mine. */
  async inboxCount(auth: AuthContext): Promise<{ mine: number; delegated: number; overdue: number }> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ mine: number; delegated: number; overdue: number }[]>`
        SELECT count(*)::int AS mine,
               count(*) FILTER (WHERE x.delegated)::int AS delegated,
               count(*) FILTER (WHERE x.overdue)::int AS overdue
          FROM (
            SELECT bool_or(a.delegated_from_user_id IS NOT NULL) AS delegated,
                   bool_or(s.due_at IS NOT NULL AND s.due_at < now()) AS overdue
              FROM approval_requests r
              JOIN approval_steps s ON s.request_id = r.id AND s.step_index = r.current_step AND s.status = 'PENDING'
              JOIN approval_step_approvers a ON a.step_id = s.id AND a.request_id = r.id
             WHERE r.status = 'PENDING' AND a.user_id = ${auth.userId}::uuid AND a.status = 'PENDING'
             GROUP BY r.id
          ) x`;
      return rows[0] ?? { mine: 0, delegated: 0, overdue: 0 };
    });
  }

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
        ...reqs.map((r) => r.ownerUserId),
        ...mine.map((m) => m.delegatedFromUserId),
      ]);
      const now = new Date();
      const labels = await this.labels(tx, reqs);
      const data = reqs.map((r) => {
        const step = steps.find((s) => s.requestId === r.id && s.stepIndex === r.currentStep);
        const m = mine.find((x) => x.requestId === r.id && x.stepId === step?.id);
        return this.item(r, step, m, names, now, labels.get(r.id));
      });
      const last = reqs.at(-1);
      return {
        data,
        nextCursor: ids.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
        hasMore: ids.length > q.limit,
      };
    });
  }

  /**
   * Request detail (M2 / M11, §11.8): the requester and approvers who were not removed / skipped are participants;
   * rule managers (approval.rule.manage) see the request without the record data; others → 404. Record data: LIVE for
   * the requester and the current pending approvers while pending, else the submit-time SNAPSHOT.
   */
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
      const snap = (r.recordSnapshot ?? null) as { data?: unknown; entityVersion?: number; title?: string } | null;
      const curStep = steps.find((s) => s.stepIndex === r.currentStep);
      const pendingApprover = approvers.some(
        (a) => a.stepId === curStep?.id && a.userId === auth.userId && a.status === 'PENDING',
      );
      const dataSource: 'LIVE' | 'SNAPSHOT' | 'HIDDEN' = !participant
        ? 'HIDDEN'
        : record && r.status === 'PENDING' && (r.requesterUserId === auth.userId || pendingApprover)
          ? 'LIVE'
          : 'SNAPSHOT';
      const shownVersion =
        dataSource === 'LIVE' ? (record?.entityVersion ?? 0) : (snap?.entityVersion ?? record?.entityVersion ?? 0);
      const shownData =
        dataSource === 'LIVE'
          ? ((record?.data ?? {}) as Record<string, unknown>)
          : dataSource === 'SNAPSHOT'
            ? ((snap?.data ?? {}) as Record<string, unknown>)
            : {};
      // §4.2d: places in the record of somebody the caller may not follow are left out (null), also for an approver
      const owner = r.ownerUserId ?? r.requesterUserId;
      const ev =
        dataSource === 'HIDDEN'
          ? null
          : await tx.dynamicEntityVersion.findFirst({ where: { entityKey: r.entityKey, version: shownVersion } });
      const followed = !this.positions || (await this.positions.view(tx, auth, [owner])).exact(owner);
      // the form of the record says which values are places, whatever else they hold
      const geoKeys = geoKeysOf(ev ? asDefinition(ev.definition).schema : null);
      const cutRecord = followed ? { value: shownData, hidden: false } : hidePositions(shownData, { geoKeys });
      const shownRecordData = cutRecord.value;
      // an exact place of somebody else was shown: the location access log, like form answers (P11-B179)
      if (followed && this.positions && owner !== auth.userId && hidePositions(shownData, { geoKeys }).hidden)
        await this.positions.logShown(tx, auth, 'FORM_ANSWER', [owner]);
      const names = await this.names(tx, [
        r.requesterUserId,
        r.ownerUserId,
        ...approvers.flatMap((a) => [a.userId, a.delegatedFromUserId]),
        ...actions.flatMap((a) => [a.actorUserId, a.onBehalfOfUserId]),
      ]);
      const ref = (u: string | null) => (u ? { id: u, name: names.get(u) ?? '' } : null);
      const now = new Date();
      const cur = steps.find((s) => s.stepIndex === r.currentStep);
      const mineNow = approvers.find((a) => a.stepId === cur?.id && a.userId === auth.userId && a.status === 'PENDING');
      const def = await this.ruleDef(tx, r);
      const pending = r.status === 'PENDING';
      const selfBlocked = selfIds(r, def).includes(auth.userId);
      const canDecide =
        pending &&
        !!mineNow &&
        !selfBlocked &&
        authz.permissions.has(PERM.approvalAct) &&
        (await this.routing.canDecide(tx, auth.userId, targetOf(r)));
      const formVersion = shownVersion;
      return {
        ...this.item(r, cur, mineNow, names, now, (await this.labels(tx, [r])).get(r.id)),
        // rule managers outside the request see metadata only (no amount from the record data)
        ...(dataSource === 'HIDDEN' ? { amount: null } : {}),
        ruleVersion: r.ruleVersion,
        comment: r.comment,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        record: {
          id: r.recordId,
          entityKey: r.entityKey,
          title: dataSource === 'LIVE' ? (record?.title ?? r.title) : (snap?.title ?? r.title),
          dataSource,
          data: shownRecordData,
          ...(cutRecord.hidden ? { positionsHidden: true as const } : {}),
          stateKey: record?.stateKey ?? null,
          version: record?.version ?? 0,
          formKey: r.entityKey,
          formVersion,
        },
        form: { key: r.entityKey, version: formVersion, schema: ev ? asDefinition(ev.definition).schema : null },
        workflow: { key: r.workflowKey, version: r.workflowVersion },
        ...(await this.stopsOf(tx, auth, r, dataSource)),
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

  private tenantToday(tx: Tx, tenantId: string) {
    return tenantToday(tx, tenantId);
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
      const exclude = selfIds(req, def);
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
      // Pending delegate rows added BY THIS delegation go away (a decision already made stays; a one-request
      // DELEGATE action of the approver is not touched, L4 / M10).
      await tx.approvalStepApprover.updateMany({
        where: { delegationId: d.id, status: 'PENDING' },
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

  // ───────────────────────────── settings ─────────────────────────────

  private settingsView(row: { fallbackRoleKeys: string[]; version: number; updatedAt: Date } | null) {
    return {
      fallbackRoleKeys: row?.fallbackRoleKeys ?? [...DEFAULT_FALLBACK_ROLE_KEYS],
      version: row?.version ?? 1,
      updatedAt: row?.updatedAt.toISOString() ?? null,
    };
  }

  /** Approval settings of the organization (fallback / escalation approver roles, M13). */
  async settings(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => this.settingsView(await tx.approvalSetting.findFirst()));
  }

  async updateSettings(auth: AuthContext, input: In<typeof ApprovalSettingsUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`approval-settings:${auth.tenantId}`}))`;
      const cur = await tx.approvalSetting.findFirst();
      if ((cur?.version ?? 1) !== input.version) {
        throw new AppError('CONFLICT', 'The settings were changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: cur?.version ?? 1,
        });
      }
      const keys = [...new Set(input.fallbackRoleKeys)];
      const roles = await tx.role.findMany({ where: { key: { in: keys }, deletedAt: null }, select: { key: true } });
      const missing = keys.filter((k) => !roles.some((r) => r.key === k));
      if (missing.length) {
        throw new AppError(
          'VALIDATION_FAILED',
          'Unknown role',
          missing.map((k) => ({ path: 'fallbackRoleKeys', code: 'ROLE_NOT_FOUND', params: { role: k } })),
        );
      }
      const saved = await tx.approvalSetting.upsert({
        where: { tenantId: auth.tenantId },
        create: { tenantId: auth.tenantId, fallbackRoleKeys: keys, version: 2, updatedBy: auth.userId },
        update: { fallbackRoleKeys: keys, version: { increment: 1 }, updatedBy: auth.userId, updatedAt: new Date() },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'approval.settings_changed',
        entity: 'approval_settings',
        entityId: auth.tenantId,
        before: { fallbackRoleKeys: cur?.fallbackRoleKeys ?? DEFAULT_FALLBACK_ROLE_KEYS },
        after: { fallbackRoleKeys: keys },
        reason: input.reason,
      });
      await this.config.bump(tx, auth.tenantId, {
        changeType: 'approval.settings_changed',
        reason: input.reason,
        actor: { type: 'TENANT_USER', id: auth.userId },
      });
      return this.settingsView(saved);
    });
  }

  // ───────────────────────────── SLA / re-routing (jobs) ─────────────────────────────

  /**
   * One maintenance pass over an organization (H7). The job holds the organization's advisory lock (two runs never
   * overlap); every unit of work runs in its own short transaction with the request row locked FOR UPDATE and
   * re-checked (a decision racing the job waits, then the job sees the new state); reminder / escalation counters are
   * claimed with conditional UPDATEs, so a repeated or concurrent pass never sends a reminder twice nor escalates twice
   * in one SLA period. Module off (M6): with an active subscription whose plan no longer has approvals, pending
   * requests are cancelled (reason MODULE_DISABLED, audited); with an expired subscription nothing happens.
   */
  async maintainTenant(tenantId: string, now = new Date()): Promise<Totals> {
    const totals: Totals = { reminders: 0, escalated: 0, rerouted: 0, nodeEvents: 0, delegatesAdded: 0, cancelled: 0 };
    if (!(await this.prisma.withTenant(tenantId, (tx) => this.moduleOn(tx)))) {
      totals.cancelled += await this.cancelForModuleOff(tenantId);
      return totals;
    }
    await this.consumeNodesRemoved(tenantId, totals);
    const steps = await this.prisma.withTenant(tenantId, (tx) =>
      tx.approvalStep.findMany({
        where: { status: 'PENDING' },
        orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
        select: { id: true, requestId: true },
      }),
    );
    for (const st of steps) {
      try {
        const t = await this.prisma.withTenant(tenantId, (tx) => this.maintainStep(tx, st.requestId, st.id, now));
        for (const k of Object.keys(t) as (keyof Totals)[]) totals[k] += t[k];
      } catch (err) {
        logger.error({ err, tenantId, requestId: st.requestId }, 'approvals maintenance failed for a request');
      }
    }
    return totals;
  }

  private async lockRequest(tx: Tx, id: string): Promise<ApprovalRequest | null> {
    await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.approvalRequest.findFirst({ where: { id } });
  }

  /**
   * Cancels the PENDING requests of records that another module closed (security SEC2-M2: visits cancelled because
   * their customer was deactivated) — logged, decided CANCELLED, audited and published like any decision. Runs in the
   * caller's tenant transaction. Returns how many requests were cancelled.
   */
  async cancelForRecords(
    tx: Tx,
    entityKey: string,
    recordIds: string[],
    actorUserId: string | null,
    cause: string,
    comment: string | null,
  ): Promise<number> {
    if (!recordIds.length) return 0;
    const pending = await tx.approvalRequest.findMany({
      where: { entityKey, recordId: { in: recordIds }, status: 'PENDING' },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    let n = 0;
    for (const { id } of pending) {
      const req = await this.lockRequest(tx, id);
      if (!req || req.status !== 'PENDING') continue;
      await this.log(tx, req, 'CANCEL', actorUserId, comment, null, { reason: cause });
      await this.finish(tx, req, 'CANCELLED', actorUserId, comment);
      n++;
    }
    return n;
  }

  private async cancelForModuleOff(tenantId: string): Promise<number> {
    const snap = await this.entitlements.snapshot(tenantId);
    if (!snap.subscriptionActive) return 0;
    const ids = await this.prisma.withTenant(tenantId, (tx) =>
      tx.approvalRequest.findMany({ where: { status: 'PENDING' }, select: { id: true } }),
    );
    let n = 0;
    for (const { id } of ids) {
      n += await this.prisma.withTenant(tenantId, async (tx) => {
        const req = await this.lockRequest(tx, id);
        if (!req || req.status !== 'PENDING') return 0;
        await this.log(tx, req, 'CANCEL', null, 'MODULE_DISABLED', null, { reason: 'MODULE_DISABLED' });
        await this.finish(tx, req, 'CANCELLED', null, 'MODULE_DISABLED');
        return 1;
      });
    }
    return n;
  }

  /** One pending step: re-route, delegates whose period started, due reminder, SLA escalation (request locked). */
  private async maintainStep(tx: Tx, requestId: string, stepId: string, now: Date): Promise<Totals> {
    const out: Totals = { reminders: 0, escalated: 0, rerouted: 0, nodeEvents: 0, delegatesAdded: 0, cancelled: 0 };
    const req = await this.lockRequest(tx, requestId);
    const step = await tx.approvalStep.findFirst({ where: { id: stepId } });
    if (!req || !step || req.status !== 'PENDING' || step.status !== 'PENDING' || req.currentStep !== step.stepIndex) {
      return out;
    }
    const def = await this.ruleDef(tx, req);
    const s = def.steps[step.stepIndex];
    if (!s) return out;
    out.rerouted += await this.reroute(tx, req, def, step, null, 'AUTO');
    if ((await tx.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status !== 'PENDING') {
      out.cancelled++;
      return out;
    }
    if (def.delegationAllowed) {
      const principals = await tx.approvalStepApprover.findMany({
        where: { stepId: step.id, status: 'PENDING', delegatedFromUserId: null },
      });
      out.delegatesAdded += (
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
      // Claim: only the pass that moves the counter sends the reminder.
      const claimed =
        due > 0
          ? await tx.$executeRaw`UPDATE approval_steps SET reminders_sent = ${due}
               WHERE id = ${step.id}::uuid AND status = 'PENDING' AND reminders_sent < ${due}`
          : 0;
      if (claimed) {
        const approvers = await tx.approvalStepApprover.findMany({ where: { stepId: step.id, status: 'PENDING' } });
        await this.log(tx, req, 'REMIND', null, null, null, { reminder: due });
        await this.outbox.enqueue(tx, {
          tenantId: req.tenantId,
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
        out.reminders++;
      }
    }
    const fresh = await tx.approvalStep.findUniqueOrThrow({ where: { id: step.id } });
    if (fresh.dueAt && fresh.dueAt <= now && s.escalation !== 'NONE') {
      out.escalated += await this.escalate(tx, req, def, fresh, s, now);
    }
    return out;
  }

  private async escalate(
    tx: Tx,
    req: ApprovalRequest,
    def: RuleDef,
    step: ApprovalStep,
    s: RuleDef['steps'][number],
    now: Date,
  ): Promise<number> {
    // Claim the escalation of this SLA period (the clock restarts for the wider group: never one per job run).
    const claimed = await tx.$executeRaw`UPDATE approval_steps
         SET escalation_level = escalation_level + 1, due_at = ${new Date(now.getTime() + (s.slaHours ?? 24) * HOUR)}
       WHERE id = ${step.id}::uuid AND status = 'PENDING' AND escalation_level = ${step.escalationLevel}
         AND due_at <= ${now}`;
    if (!claimed) return 0;
    const current = await tx.approvalStepApprover.findMany({ where: { stepId: step.id, status: 'PENDING' } });
    const exclude = [...selfIds(req, def), ...current.map((c) => c.userId)];
    let target: Resolved[] = [];
    if (s.escalation === 'NEXT_LEVEL') {
      const nodes = [...new Set(current.map((a) => a.nodeId).filter((x): x is string => !!x))];
      target = nodes.length ? await this.routing.nextLevel(tx, def.treeKey, nodes, exclude, targetOf(req)) : [];
    }
    if (!target.length) {
      target = (await this.routing.orgAdmins(tx, exclude, targetOf(req))).map((r) => ({
        ...r,
        via: 'ESCALATED' as const,
        reason: { code: 'ESCALATED', params: { to: 'FALLBACK' } },
      }));
    }
    const added = await this.addApprovers(tx, req, def, step, target);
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
    // Nothing changed AND someone can still decide: nothing to do. A step left without a principal (e.g. an earlier
    // pass found nobody) is re-resolved every time (H6).
    if (!gone.length && !requesterMoved && (await this.pendingPrincipals(tx, step.id))) return 0;
    if (!gone.length && cause === 'AUTO') cause = 'NO_APPROVER';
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
      const node = await this.routing.routeNode(tx, def.treeKey, req.entityKey, req.requesterUserId, req.ownerUserId);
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
    const stuck = !(await this.pendingPrincipals(tx, step.id));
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
    // Still nobody who may decide (no fallback approver in scope either): cancel instead of waiting forever.
    if (stuck) await this.stuck(tx, req, step.stepIndex);
    return 1;
  }

  /**
   * Phase 5 outbox `hierarchy.nodes_removed` (escalation PARENT_THEN_ORG_ADMIN): each event once — its marker row is
   * claimed first (partial unique index, ON CONFLICT DO NOTHING), then the touched steps are re-routed in the same
   * short transaction. Reads only this organization's events (partial index, L7).
   */
  private async consumeNodesRemoved(tenantId: string, totals: Totals) {
    const events = await this.prisma.withTenant(
      tenantId,
      (tx) =>
        tx.$queryRaw<{ id: string; payload: { removedNodeIds?: string[] } }[]>`
        SELECT e.id, e.payload FROM outbox_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.event_type = 'hierarchy.nodes_removed'
           AND NOT EXISTS (SELECT 1 FROM approval_escalations x
                            WHERE x.tenant_id = e.tenant_id AND x.source_event_id = e.id AND x.request_id IS NULL)
         ORDER BY e.created_at, e.id LIMIT 100`,
    );
    for (const e of events) {
      const rerouted = await this.prisma.withTenant(tenantId, async (tx) => {
        const claimed = await tx.$executeRaw`
          INSERT INTO approval_escalations (id, tenant_id, cause, source_event_id)
          VALUES (gen_random_uuid(), ${tenantId}::uuid, 'NODE_REMOVED', ${e.id}::uuid)
          ON CONFLICT (tenant_id, source_event_id) WHERE request_id IS NULL DO NOTHING`;
        if (!claimed) return -1;
        const removed = new Set(e.payload.removedNodeIds ?? []);
        if (!removed.size) return 0;
        const ids = [...removed];
        // Only steps touching a removed node (an approver routed through it, or the requester's node).
        const hit = await tx.$queryRaw<{ id: string; requestId: string }[]>`
          SELECT DISTINCT s.id, s.request_id AS "requestId" FROM approval_steps s JOIN approval_requests r ON r.id = s.request_id
           WHERE s.status = 'PENDING' AND r.status = 'PENDING' AND s.step_index = r.current_step
             AND (r.requester_node_id = ANY(${ids}::uuid[])
               OR EXISTS (SELECT 1 FROM approval_step_approvers a WHERE a.step_id = s.id AND a.status = 'PENDING'
                            AND a.node_id = ANY(${ids}::uuid[])))`;
        let n = 0;
        for (const h of hit) {
          const req = await this.lockRequest(tx, h.requestId);
          const step = await tx.approvalStep.findFirst({ where: { id: h.id } });
          if (!req || !step || req.status !== 'PENDING' || step.status !== 'PENDING') continue;
          n += await this.reroute(tx, req, await this.ruleDef(tx, req), step, removed, 'NODE_REMOVED', e.id);
        }
        return n;
      });
      if (rerouted < 0) continue;
      totals.rerouted += rerouted;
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
      const req = await this.lockRequest(tx, step.requestId);
      if (!req || req.status !== 'PENDING') continue;
      n += await this.reroute(tx, req, await this.ruleDef(tx, req), step, null, cause);
    }
    return n;
  }
}
