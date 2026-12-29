import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, todayIn, type IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { OrgSettings } from '../contracts/org-setup.js';
import { Prisma, type Plan, type PlanningPeriod } from '../generated/prisma/client.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { permissionAllowsChannel } from '../rbac/channel.js';
import { ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import { parseWorkflow, type WorkflowSpec } from '../workflows/workflow-spec.js';
import { nowHhMm, timeLocked, type PeriodKind } from './period-math.js';

export type Authz = Pick<EffectiveAuthz, 'permissions'> & { authzVersion?: number };
export const PLAN_WORKFLOW_KEY = 'plan';
export const PLANNING_MODULE = 'beat_planning';

/** Fallbacks when a policy field row is missing (the seed is the source: prisma/seed-policy.ts planning.*). */
export const PLANNING_POLICY_FALLBACK = {
  maxVisitsPerDay: 20,
  allowDuplicateVisits: false,
  reapproveOnEdit: true,
  employeeCreatesWeeklyPlan: false,
  fieldCanProposeChanges: true,
  carryForwardEscalateAfter: 3,
  presentNoVisitCutoff: '14:00',
  weekCloseTime: '23:00',
  issueSlaHours: 24,
  // operational windows (P8-S4)
  syncPullWindowDays: 35,
  pendingLookbackDays: 7,
  closureLookbackDays: 35,
  absenceMaxDays: 31,
  replanSuggestions: 3,
  /** monthly commitments above the node's target: WARN (impact warning) or BLOCK (409 EXCEEDS_PARENT on submit / approve) */
  commitmentOverTarget: 'WARN' as string,
};
/** A positive integer policy value, or its fallback (bad / missing values never disable a window). */
export function intPolicy(pol: Record<string, unknown>, key: keyof typeof PLANNING_POLICY_FALLBACK): number {
  const n = Number(pol[key]);
  return Number.isInteger(n) && n > 0 ? n : (PLANNING_POLICY_FALLBACK[key] as number);
}
export type PlanningPolicy = typeof PLANNING_POLICY_FALLBACK & { approvalRequired: boolean };

/** Planning rules the clients show / apply as warnings (§11.9): from the effective policy, never guessed. */
export type PlanPolicyView = {
  maxVisitsPerDay: number;
  allowDuplicateVisits: boolean;
  carryForwardEscalateAfter: number;
  reapproveOnEdit: boolean;
};
/** L6: capacity is a positive integer; a bad policy value falls back to the default instead of NaN (no capacity). */
export function capacityOf(pol: { maxVisitsPerDay?: unknown }): number {
  const n = Number(pol.maxVisitsPerDay);
  return Number.isInteger(n) && n > 0 ? n : PLANNING_POLICY_FALLBACK.maxVisitsPerDay;
}
export function escalateAfterOf(pol: { carryForwardEscalateAfter?: unknown }): number {
  const n = Number(pol.carryForwardEscalateAfter);
  return Number.isInteger(n) && n >= 0 ? n : PLANNING_POLICY_FALLBACK.carryForwardEscalateAfter;
}
export function policyView(pol: PlanningPolicy): PlanPolicyView {
  return {
    maxVisitsPerDay: capacityOf(pol),
    allowDuplicateVisits: pol.allowDuplicateVisits === true,
    carryForwardEscalateAfter: escalateAfterOf(pol),
    reapproveOnEdit: pol.reapproveOnEdit !== false,
  };
}

export type PlanCtx = {
  auth: AuthContext;
  tenantId: string;
  actorId: string;
  tz: string;
  today: IsoDay;
  nowTime: string;
  settings: OrgSettings;
  /** Scope of the permission the request uses */
  visible: Visible;
};

/** Plan workflow action → owner notification template (P9-B2). */
const PLAN_OWNER_TEMPLATES: Record<string, string> = {
  publish: 'plan.published',
  approve: 'plan.approved',
  reject: 'plan.rejected',
};

export type PlanWithPeriod = Plan & { period: PlanningPeriod };

export const planNotFound = () => new AppError('NOT_FOUND', 'Plan not found');
export const versionConflict = (current: number, what = 'plan') =>
  new AppError('CONFLICT', `The ${what} was changed by someone else. Reload and try again.`, {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

/**
 * Shared plan plumbing (PHASE8_CONTRACT §2): context, visibility, workflow spec, lock state, policy of the plan owner,
 * the append-only version trail (plan_versions + audit + outbox).
 */
@Injectable()
export class PlanStore {
  private readonly specs = new Map<string, WorkflowSpec>();

  constructor(
    readonly scope: ScopeService,
    private readonly audit: AuditService,
    readonly outbox: OutboxService,
    private readonly orgSetup: OrgSetupService,
    private readonly policy: PolicyService,
    private readonly catalogue: PermissionCatalogueService,
  ) {}

  async ctx(
    tx: Tx,
    auth: AuthContext,
    perms: string | readonly string[],
    mode: 'all' | 'any' = 'any',
  ): Promise<PlanCtx> {
    const settings = await this.orgSetup.settingsOf(tx, auth.tenantId);
    return {
      auth,
      tenantId: auth.tenantId,
      actorId: auth.userId,
      tz: settings.timezone,
      today: todayIn(settings.timezone),
      nowTime: nowHhMm(settings.timezone),
      settings,
      visible: this.scope.visible(auth, perms, mode),
    };
  }

  /**
   * SQL predicate "plan `alias` is visible": created by the actor, its owner inside the scope, or its reporting-tree
   * node inside the scope (node plans).
   */
  planSql(c: Pick<PlanCtx, 'visible' | 'actorId'>, alias = 'p'): Prisma.Sql {
    const v = c.visible;
    if (seesAll(v)) return Prisma.sql`TRUE`;
    const p = Prisma.raw(alias);
    return Prisma.sql`(${p}.created_by = ${c.actorId}::uuid
      OR ${this.scope.perGrant(
        v,
        (one) => Prisma.sql`((${p}.owner_user_id IS NOT NULL AND ${this.scope.sql(one, Prisma.sql`${p}.owner_user_id`)})
          OR (${p}.node_id IS NOT NULL AND ${this.scope.nodeSql(one, REPORTING_TREE, Prisma.sql`${p}.node_id`)}))`,
      )})`;
  }

  /**
   * SEC10-2 H1: one owner's weekly / daily plan creation, own-plan submit and approval, and a weekly plan's approval run
   * one at a time (transaction advisory lock per organization + owner).
   */
  async lockOwner(tx: Tx, tenantId: string, ownerUserId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plan:owner:${tenantId}:${ownerUserId}`}, 0))`;
  }

  async load(tx: Tx, c: PlanCtx, id: string, lock = false): Promise<PlanWithPeriod> {
    // SEC10-2 L7: one lock order with the approval engine (request, then plan) — a decision and a withdraw / cancel of
    // the same plan never deadlock
    if (lock) {
      const [w] = await tx.$queryRaw<{ rid: string | null }[]>`
        SELECT approval_request_id::text AS rid FROM plans WHERE id = ${id}::uuid`;
      if (w?.rid) await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${w.rid}::uuid FOR UPDATE`;
    }
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id::text FROM plans p WHERE p.id = ${id}::uuid AND p.deleted_at IS NULL AND ${this.planSql(c)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!rows.length) throw planNotFound();
    const plan = await tx.plan.findUniqueOrThrow({ where: { id } });
    const period = await tx.planningPeriod.findUniqueOrThrow({ where: { id: plan.periodId } });
    return { ...plan, period };
  }

  /**
   * Nodes whose hierarchy level explicitly turns a responsibility off (P8-B3: `settings.planningResponsibility` /
   * `targetResponsibility` === false). An absent flag means responsible, so organizations that never set them keep
   * working unchanged.
   */
  async notResponsible(
    tx: Tx,
    nodeIds: string[],
    flag: 'planningResponsibility' | 'targetResponsibility',
  ): Promise<Set<string>> {
    if (!nodeIds.length) return new Set();
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT n.id::text FROM hierarchy_nodes n JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE n.id = ANY(${nodeIds}::uuid[]) AND l.settings ->> ${flag} = 'false'`;
    return new Set(rows.map((r) => r.id));
  }

  /** Workflow spec of a plan version (cached per tenant + version: published versions are immutable). */
  async spec(tx: Tx, tenantId: string, version?: number): Promise<{ version: number; spec: WorkflowSpec }> {
    const row = version
      ? await tx.workflowDefinition.findFirst({ where: { key: PLAN_WORKFLOW_KEY, version } })
      : await tx.workflowDefinition.findFirst({
          where: { key: PLAN_WORKFLOW_KEY, isPublished: true },
          orderBy: { version: 'desc' },
        });
    if (!row) throw new AppError('CONFLICT', 'The plan workflow is not published', { reason: 'WORKFLOW_MISSING' });
    const key = `${tenantId}:${row.version}`;
    let spec = this.specs.get(key);
    if (!spec) {
      const parsed = parseWorkflow(row.definition);
      if (!parsed) throw new AppError('INTERNAL_ERROR', 'Plan workflow is invalid', { version: row.version });
      spec = parsed;
      this.specs.set(key, spec);
    }
    return { version: row.version, spec };
  }

  /** Codes of the OPEN-category states of the published visit workflow. */
  async openVisitStates(tx: Tx): Promise<string[]> {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    return (wf?.definition.states ?? []).filter((s) => s.category === 'OPEN').map((s) => s.code);
  }

  /** Effective planning policy of the plan owner (organization → role → employee layers). */
  async policyOf(tx: Tx, tenantId: string, userId: string | null): Promise<PlanningPolicy> {
    if (!userId) {
      // node plans: organization layer only
      const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } });
      const org = (t?.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
      return {
        ...PLANNING_POLICY_FALLBACK,
        ...(org.planning ?? {}),
        approvalRequired: org.beat?.approvalRequired !== false,
      };
    }
    const r = await this.policy.effectiveFor(tx, tenantId, userId);
    const eff = r.effective as Record<string, Record<string, unknown>>;
    return {
      ...PLANNING_POLICY_FALLBACK,
      ...(eff.planning ?? {}),
      approvalRequired: eff.beat?.approvalRequired !== false,
    };
  }

  /**
   * Lock state: content is editable only in an OPEN state that still has a submit / publish action (draft) and before
   * the time lock (past period; daily plan from the org lock time on its day). Otherwise changes are change requests.
   */
  lockState(
    c: Pick<PlanCtx, 'today' | 'nowTime' | 'settings'>,
    plan: PlanWithPeriod,
    spec: WorkflowSpec,
  ): { editable: boolean; locked: boolean; reason: string | null; category: string } {
    const state = spec.states.find((s) => s.code === plan.status);
    const category = state?.category ?? 'OPEN';
    const draftLike =
      category === 'OPEN' &&
      spec.transitions.some((t) => t.from === plan.status && (t.action === 'submit' || t.action === 'publish'));
    const lockTime = c.settings.planning.lockTime ?? '09:00';
    const timed = timeLocked(
      plan.kind as PeriodKind,
      dateToDay(plan.period.endDate),
      dateToDay(plan.period.startDate),
      c.today,
      c.nowTime,
      lockTime,
    );
    if (category === 'DONE' || category === 'CANCELLED')
      return { editable: false, locked: true, reason: category === 'DONE' ? 'COMPLETED' : 'CANCELLED', category };
    if (timed)
      return {
        editable: false,
        locked: true,
        reason: dateToDay(plan.period.endDate) < c.today ? 'PERIOD_ENDED' : 'LOCK_TIME',
        category,
      };
    if (plan.approvalRequestId) return { editable: false, locked: true, reason: 'PENDING_APPROVAL', category };
    if (draftLike) return { editable: true, locked: false, reason: null, category };
    return { editable: false, locked: true, reason: category === 'OPEN' ? 'SUBMITTED' : 'APPROVED', category };
  }

  /** Permissions of a transition the caller holds on this request's channel. */
  async passing(auth: AuthContext, authz: Authz, perms: readonly string[]): Promise<string[]> {
    const channel = RequestContext.get()?.channel ?? 'WEB';
    const cat = await this.catalogue.load(auth.tenantId, authz.authzVersion);
    return perms.filter((p) => {
      const e = cat.byKey.get(p);
      return authz.permissions.has(p) && !!e && permissionAllowsChannel(e.channel, channel);
    });
  }

  /** Snapshot of the plan + its live items (plan_versions.snapshot). */
  async snapshot(tx: Tx, plan: Plan): Promise<Record<string, unknown>> {
    const items = await tx.planItem.findMany({
      where: { planId: plan.id, deletedAt: null },
      orderBy: [{ date: 'asc' }, { sequence: 'asc' }, { createdAt: 'asc' }],
    });
    return {
      status: plan.status,
      title: plan.title,
      notes: plan.notes,
      ownerUserId: plan.ownerUserId,
      nodeId: plan.nodeId,
      items: items.map((i) => ({
        id: i.id,
        itemType: i.itemType,
        userId: i.userId,
        customerId: i.customerId,
        beatId: i.beatId,
        date: i.date ? dateToDay(i.date) : null,
        endDate: i.endDate ? dateToDay(i.endDate) : null,
        sequence: i.sequence,
        timeFrom: i.timeFrom,
        timeTo: i.timeTo,
        purpose: i.purpose,
        priority: i.priority,
        metricCode: i.metricCode,
        value: i.value == null ? null : Number(i.value),
        title: i.title,
        source: i.source,
        state: i.state,
        originItemId: i.originItemId,
        visitId: i.visitId,
      })),
    };
  }

  /** Append-only history row + audit + outbox `plan.<event>` (the plan row is already at its new version). */
  async trail(
    tx: Tx,
    actorId: string | null,
    plan: Plan,
    action: string,
    reason: string | null,
    before: Record<string, unknown> | null = null,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const snapshot = await this.snapshot(tx, plan);
    // P11-C50: what the submission warned about stands in the plan's history
    if (extra.warnings) snapshot.warnings = extra.warnings;
    await tx.planVersion.create({
      data: {
        tenantId: plan.tenantId,
        planId: plan.id,
        version: plan.version,
        action,
        status: plan.status,
        snapshot: snapshot as Prisma.InputJsonValue,
        reason,
        actorUserId: actorId,
      },
    });
    await this.audit.record(tx, {
      tenantId: plan.tenantId,
      actorUserId: actorId,
      action: `plan.${action.toLowerCase()}`,
      entity: 'plan',
      entityId: plan.id,
      before,
      after: { status: plan.status, version: plan.version, kind: plan.kind, ...extra },
      reason,
    });
    await this.outbox.enqueue(tx, {
      tenantId: plan.tenantId,
      aggregateType: 'plan',
      aggregateId: plan.id,
      eventType: `plan.${action.toLowerCase()}`,
      payload: {
        planId: plan.id,
        kind: plan.kind,
        status: plan.status,
        version: plan.version,
        ownerUserId: plan.ownerUserId,
        nodeId: plan.nodeId,
        periodId: plan.periodId,
        ...extra,
      },
    });
    await this.notifyOwner(tx, actorId, plan, action, reason);
  }

  /**
   * I.8 producers (Phase 9 audit P9-B2): the owner hears that their plan went live (PLAN_NEW on `publish`) or was
   * approved / rejected (PLAN_APPROVED / PLAN_REJECTED) — not when they did it themself, and not when the approval
   * engine already told them as the requester (`approval.decided`).
   */
  private async notifyOwner(
    tx: Tx,
    actorId: string | null,
    plan: Plan,
    action: string,
    reason: string | null = null,
  ): Promise<void> {
    const template = PLAN_OWNER_TEMPLATES[action.toLowerCase()];
    const owner = plan.ownerUserId;
    if (!template || !owner || owner === actorId) return;
    if (
      template !== 'plan.published' &&
      (await tx.approvalRequest.findFirst({
        where: { entityKey: 'plan', recordId: plan.id, requesterUserId: owner, status: { not: 'PENDING' } },
        select: { id: true },
      }))
    )
      return;
    const period = await tx.planningPeriod.findUnique({ where: { id: plan.periodId }, select: { startDate: true } });
    await this.outbox.enqueue(tx, {
      tenantId: plan.tenantId,
      aggregateType: 'plan',
      aggregateId: plan.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: template,
        recipients: [owner],
        // simulator part 2 N6: the reason given (rejections); the link carries the day so the phone finds the plan
        data: { planId: plan.id, date: period ? dateToDay(period.startDate) : '', comment: reason ?? '' },
      },
    });
  }

  /** Optimistic version bump (+ updated fields); 409 VERSION_CONFLICT when someone else moved the plan. */
  async bump(tx: Tx, plan: Plan, expected: number, data: Prisma.PlanUncheckedUpdateManyInput = {}): Promise<Plan> {
    if (plan.version !== expected) throw versionConflict(plan.version);
    const n = await tx.plan.updateMany({
      where: { id: plan.id, version: expected },
      data: { ...data, version: { increment: 1 }, updatedAt: new Date() },
    });
    if (!n.count) {
      const cur = await tx.plan.findUniqueOrThrow({ where: { id: plan.id } });
      throw versionConflict(cur.version);
    }
    return tx.plan.findUniqueOrThrow({ where: { id: plan.id } });
  }

  /** Reporting chain of a user (nearest manager first) from users.reports_to_user_id. */
  async managersOf(tx: Tx, userId: string, max = 10): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string; depth: number }[]>`
      WITH RECURSIVE up AS (
        SELECT u.reports_to_user_id AS id, 1 AS depth FROM users u WHERE u.id = ${userId}::uuid
        UNION ALL
        SELECT u.reports_to_user_id, up.depth + 1 FROM users u JOIN up ON u.id = up.id
         WHERE up.depth < ${max} AND u.reports_to_user_id IS NOT NULL)
      SELECT id::text, depth FROM up WHERE id IS NOT NULL ORDER BY depth`;
    return rows.map((r) => r.id);
  }
}
