import { seesOwnOnly, visibleAs } from '../rbac/scope.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { applyLogic } from '../form-engine/index.js';
import type { z } from 'zod';
import { type AuthContext, systemActor } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, type IsoDay } from '../common/dates.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import type {
  WorkPlanCreateRequest,
  PlanItemInput,
  PlanItemPatch,
  PlanItemsAddRequest,
  PlanItemsRemoveRequest,
  PlanEditRequest,
  PlanItemsUpdateRequest,
  PlansQuery,
  PlanSequenceRequest,
  PlanTransitionRequest,
  WorkPlanUpdateRequest,
  PlanLoadWarning,
} from '../contracts/planning.js';
import { ApprovalsService, type PlanStop } from '../approvals/approvals.service.js';
import { customerActiveSql, onUsersBeatSql } from '../beats/beat-records.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import {
  Prisma,
  type ApprovalRequest,
  type Plan,
  type PlanItem,
  type PlanVersion,
} from '../generated/prisma/client.js';
import { REPORTING_TREE, validOn } from '../hierarchy/hierarchy-sql.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { PullChange } from '../contracts/sync.js';
import { PERM } from '../rbac/permission-keys.js';
import { PullProviders } from '../sync/visit-events.js';
import {
  itemShapeIssues,
  loadIssues,
  periodBounds,
  periodLabel,
  planDisplayTitle,
  timeLocked,
  type DayLoad,
  type PeriodKind,
} from './period-math.js';
import { PeriodsService, periodView } from './periods.service.js';
import { masterIssues } from './planning-masters.js';
import {
  type Authz,
  capacityOf,
  intPolicy,
  type PlanPolicyView,
  policyView,
  PLAN_WORKFLOW_KEY,
  planNotFound,
  type PlanCtx,
  PlanStore,
  type PlanWithPeriod,
  versionConflict,
} from './plan-store.js';

type In<T extends z.ZodType> = z.output<T>;
type ItemIn = In<typeof PlanItemInput>;
type ItemPatch = In<typeof PlanItemPatch>;
type Spec = Awaited<ReturnType<PlanStore['spec']>>['spec'];

const lab = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};
const day = (d: Date | null) => (d ? dateToDay(d) : null);
const itemHasVisit = (itemIds: string[], message = 'These items have a visit; act on the visit instead') =>
  new AppError('CONFLICT', message, { reason: 'ITEM_HAS_VISIT', itemIds });
/** Work handed over to somebody else stays in the first person's plan as history: nobody changes or removes it. */
export const workHandedOver = (itemIds: string[]) =>
  new AppError('CONFLICT', 'This work was handed over to someone else and can no longer be changed here', {
    reason: 'WORK_NOT_CURRENT',
    itemIds,
  });
const ITEM_KINDS_BY_PLAN: Record<PeriodKind, readonly string[]> = {
  MONTH: ['COMMITMENT', 'ACTIVITY'],
  WEEK: ['VISIT', 'ACTIVITY'],
  DAY: ['VISIT', 'ACTIVITY'],
};
/** Item states that still count as planned work (capacity, duplicates, commitments). */
export const LIVE_ITEM_STATES = ['PLANNED', 'EXECUTED', 'MISSED', 'PENDING'];
/** A visit put into a weekly plan; `from` = the planned visit it continues, when that one ended with the move. */
export type PlacedVisit = {
  planId: string;
  date: IsoDay;
  customerId: string | null;
  from?: { planId: string; date: IsoDay };
};
/** Commitments of a VISIT-counting target type on approved / running monthly plans (`mp`, item `i`, period `pp`) */
const VISIT_COMMITMENTS = Prisma.sql`
        FROM plans mp JOIN planning_periods pp ON pp.id = mp.period_id
        JOIN plan_items i ON i.plan_id = mp.id AND i.deleted_at IS NULL AND i.item_type = 'COMMITMENT'
                          AND i.state <> 'CANCELLED'
        JOIN master_values mv ON mv.code = i.metric_code AND mv.deleted_at IS NULL
        JOIN master_lists ml ON ml.id = mv.list_id AND ml.key = 'target_type' AND ml.deleted_at IS NULL
        JOIN workflow_definitions wd ON wd.key = 'plan' AND wd.version = mp.workflow_version
       WHERE mp.kind = 'MONTH' AND mp.deleted_at IS NULL AND mp.node_id IS NOT NULL
         AND mv.metadata ->> 'kpiKey' = 'completed_visits'
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(wd.definition -> 'states') s
                      WHERE s ->> 'code' = mp.status AND s ->> 'category' = 'IN_PROGRESS')`;
/** Weekly plans (`p`) that count for a commitment: waiting for a decision (an `approve` action), approved, running, done */
const COUNTS_FOR_COMMITMENT = Prisma.sql`(p.live AND EXISTS (
                  SELECT 1 FROM workflow_definitions wd WHERE wd.key = 'plan' AND wd.version = p.workflow_version
                     AND (EXISTS (SELECT 1 FROM jsonb_array_elements(wd.definition -> 'states') s
                                   WHERE s ->> 'code' = p.status AND s ->> 'category' IN ('IN_PROGRESS', 'DONE'))
                          OR EXISTS (SELECT 1 FROM jsonb_array_elements(wd.definition -> 'transitions') t
                                      WHERE t ->> 'from' = p.status AND t ->> 'action' = 'approve'))))`;
/** Plans sync window (days after a period ended that the phone still receives it; §11.7). */

/** Origin (carry-forward / reassign history) provider: registered by the exceptions module (PHASE8 §5). */
export type OriginProvider = (tx: Tx, items: PlanItem[]) => Promise<Map<string, unknown>>;
/** Runs after a plan entered a state (daily publish → visits, week start, …). */
export type PlanStateListener = (tx: Tx, c: PlanCtx | null, plan: PlanWithPeriod, action: string) => Promise<void>;
/** Fills a newly created plan (weekly generation, module 2). */
export type PlanGenerator = (
  tx: Tx,
  c: PlanCtx,
  plan: PlanWithPeriod,
  opts?: { inputsOnly?: boolean },
) => Promise<number>;

/**
 * Plans (PHASE8_CONTRACT §2 / §11.1): monthly node plans (commitments + activities), weekly and daily employee plans.
 * Status = the published `plan` workflow; approvals through the approval engine (rule on entity `plan`, action
 * `submit`): APPROVED → `approve`, REJECTED / RETURNED → `reject`, CANCELLED → `withdraw`. Without a matching rule
 * (or with the approvals module off) a holder of plan.record.approve in scope approves; when the owner's policy
 * `beat.approvalRequired` is false a submit approves at once. Every change: optimistic version, plan_versions
 * snapshot, audit, outbox.
 */
/**
 * Phase 10 (§11.9.1): the owner's own steps on a daily plan they made (plan.own.create stands in for the workflow's
 * permission). Approve / reject / publish of the same plan always keep the workflow's permission and routing.
 */
export const OWN_PLAN_ACTIONS: readonly string[] = ['submit', 'withdraw'];

/** SEC10-2 L5: `plans.origin` of a plan its owner made through the own-plan route (POST /mobile/plans/day). */
export const PLAN_ORIGIN_OWN = 'OWN';

/** An own plan (§11.9.7): made by its owner through the own-plan route — never a plan made / generated on the web. */
export const isOwnPlanRow = (p: { origin: string | null; ownerUserId: string | null }) =>
  p.origin === PLAN_ORIGIN_OWN && !!p.ownerUserId;

/** Phase 10 (§11.9.1): my own plan (own-plan route, owner = me). */
export const isOwnMade = (p: { origin: string | null; ownerUserId: string | null }, userId: string) =>
  isOwnPlanRow(p) && p.ownerUserId === userId;

/** The system as actor (jobs, approval outcomes): recorded as null, never as a made-up user id (SEC10-2 L4). */
export const NIL_ACTOR = '00000000-0000-0000-0000-000000000000';
const actorOrNull = (id: string): string | null => (id === NIL_ACTOR ? null : id);

/**
 * Own-plan rules re-checked when the owner submits (SEC10-2 H1 / M4), set by OwnDayPlansService: throws the refusal
 * (week covers, not a working day, customers no longer mine / inactive).
 */
export type OwnSubmitCheck = (tx: Tx, c: PlanCtx, plan: PlanWithPeriod) => Promise<void>;

@Injectable()
export class PlansService implements OnModuleInit {
  private origin: OriginProvider | null = null;
  private readonly listeners: PlanStateListener[] = [];
  private generator: PlanGenerator | null = null;
  private ownSubmitCheck: OwnSubmitCheck | null = null;

  constructor(
    private readonly prisma: PrismaService,
    readonly store: PlanStore,
    private readonly periods: PeriodsService,
    private readonly approvals: ApprovalsService,
    private readonly customFields: CustomFieldsService,
    private readonly pullProviders: PullProviders,
  ) {}

  onModuleInit(): void {
    this.pullProviders.provide('plans', async (tx, auth, pos, take) =>
      (await this.pullOwn(tx, auth, pos, take)).map((r) => ({ entity: 'plan', ...r })),
    );
    this.approvals.registerCore('plan', {
      decided: (tx, req, outcome, actor, comment) => this.approvalDecided(tx, req, outcome, actor, comment),
      stops: (tx, req, limit) => this.stopsOf(tx, req.recordId, limit),
    });
  }

  setOriginProvider(p: OriginProvider): void {
    this.origin = p;
  }
  onState(l: PlanStateListener): void {
    this.listeners.push(l);
  }
  setGenerator(g: PlanGenerator): void {
    this.generator = g;
  }
  setOwnSubmitCheck(f: OwnSubmitCheck): void {
    this.ownSubmitCheck = f;
  }
  /** Tells the state listeners (daily publish → visits, …) that `action` ran on the plan. */
  async notify(tx: Tx, c: PlanCtx | null, plan: PlanWithPeriod, action: string): Promise<void> {
    for (const l of this.listeners) await l(tx, c, plan, action);
  }

  // ───────────────────────────── reads ─────────────────────────────

  async list(auth: AuthContext, q: In<typeof PlansQuery>, authz?: Authz) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planView);
      const conds: Prisma.Sql[] = [Prisma.sql`p.deleted_at IS NULL`, this.store.planSql(c)];
      if (q.kind) conds.push(Prisma.sql`p.kind = ${q.kind}`);
      if (q.periodId) conds.push(Prisma.sql`p.period_id = ${q.periodId}::uuid`);
      if (q.status) conds.push(Prisma.sql`p.status = ${q.status}`);
      if (q.ownerUserId) conds.push(Prisma.sql`p.owner_user_id = ${q.ownerUserId}::uuid`);
      if (q.nodeId) conds.push(Prisma.sql`p.node_id = ${q.nodeId}::uuid`);
      if (q.from) conds.push(Prisma.sql`pp.end_date >= ${q.from}::date`);
      if (q.to) conds.push(Prisma.sql`pp.start_date <= ${q.to}::date`);
      if (q.q) {
        const like = `%${q.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        conds.push(Prisma.sql`(p.title ILIKE ${like} OR EXISTS (SELECT 1 FROM users u WHERE u.id = p.owner_user_id
          AND u.full_name ILIKE ${like}))`);
      }
      const where = Prisma.join(conds, ' AND ');
      const [count] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM plans p JOIN planning_periods pp ON pp.id = p.period_id WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id WHERE ${where}
         ORDER BY pp.start_date DESC, p.kind, p.created_at DESC, p.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const plans = await this.withPeriods(
        tx,
        ids.map((r) => r.id),
      );
      return { items: await this.rows(tx, c, plans, authz), total: Number(count?.n ?? 0) };
    });
  }

  async detail(auth: AuthContext, authz: Authz, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planView);
      return this.detailOf(tx, c, authz, await this.store.load(tx, c, id));
    });
  }

  async withPeriods(tx: Tx, ids: string[]): Promise<PlanWithPeriod[]> {
    if (!ids.length) return [];
    const plans = await tx.plan.findMany({ where: { id: { in: ids } } });
    const periods = await tx.planningPeriod.findMany({
      where: { id: { in: [...new Set(plans.map((p) => p.periodId))] } },
    });
    const per = new Map(periods.map((p) => [p.id, p]));
    const byId = new Map(plans.map((p) => [p.id, { ...p, period: per.get(p.periodId)! }]));
    return ids.map((i) => byId.get(i)!).filter(Boolean);
  }

  async rows(tx: Tx, c: PlanCtx, plans: PlanWithPeriod[], authz?: Authz) {
    if (!plans.length) return [];
    const ids = plans.map((p) => p.id);
    const decide = authz ? await this.decideFlags(tx, c, authz, plans) : null;
    const [counts, users, nodes] = await Promise.all([
      tx.$queryRaw<{ plan_id: string; n: number; v: number }[]>`
        SELECT plan_id::text, count(*)::int AS n, count(*) FILTER (WHERE item_type = 'VISIT')::int AS v
          FROM plan_items WHERE plan_id = ANY(${ids}::uuid[]) AND deleted_at IS NULL GROUP BY plan_id`,
      tx.user.findMany({
        where: { id: { in: plans.map((p) => p.ownerUserId).filter((x): x is string => !!x) } },
        select: { id: true, name: true },
      }),
      tx.hierarchyNode.findMany({
        where: { id: { in: plans.map((p) => p.nodeId).filter((x): x is string => !!x) } },
        select: { id: true, name: true },
      }),
    ]);
    const count = new Map(counts.map((r) => [r.plan_id, r]));
    const uname = new Map(users.map((u) => [u.id, u.name]));
    const nname = new Map(nodes.map((n) => [n.id, n.name]));
    const out = [];
    for (const p of plans) {
      const { spec } = await this.store.spec(tx, c.tenantId, p.workflowVersion);
      const st = spec.states.find((s) => s.code === p.status);
      const lock = this.store.lockState(c, p, spec);
      out.push({
        id: p.id,
        kind: p.kind as PeriodKind,
        periodId: p.periodId,
        periodStart: dateToDay(p.period.startDate),
        periodEnd: dateToDay(p.period.endDate),
        nodeId: p.nodeId,
        nodeName: p.nodeId ? (nname.get(p.nodeId) ?? null) : null,
        ownerUserId: p.ownerUserId,
        ownerName: p.ownerUserId ? (uname.get(p.ownerUserId) ?? null) : null,
        parentPlanId: p.parentPlanId,
        title: p.title,
        status: p.status,
        statusLabels: lab(st?.labels),
        statusCategory: st?.category ?? 'OPEN',
        workflowVersion: p.workflowVersion,
        locked: lock.locked,
        lockedReason: lock.reason,
        itemCount: count.get(p.id)?.n ?? 0,
        visitCount: count.get(p.id)?.v ?? 0,
        submittedAt: p.submittedAt?.toISOString() ?? null,
        approvedAt: p.approvedAt?.toISOString() ?? null,
        publishedAt: p.publishedAt?.toISOString() ?? null,
        approvalRequestId: p.approvalRequestId,
        pendingApproval: !!p.approvalRequestId,
        version: p.version,
        createdAt: p.createdAt.toISOString(),
        updatedAt: p.updatedAt.toISOString(),
        // Phase 10 (§11.9.1): a plan I made for myself (owner = creator = me)
        ownPlan: isOwnMade(p, c.actorId),
        // §11.9.7: false where it is not computed (sync pull = my own plans, which I never decide)
        canDecide: decide ? decide.has(p.id) : false,
        origin: p.origin,
      });
    }
    return out;
  }

  /**
   * §11.9.7: the plans the caller may approve / reject now — batched (no query per row): one approvals read for plans
   * waiting in the inbox, one scope read per distinct approve-permission set for the others.
   */
  private async decideFlags(tx: Tx, c: PlanCtx, authz: Authz, plans: PlanWithPeriod[]): Promise<Set<string>> {
    const me = c.auth.userId;
    const out = new Set<string>();
    const waiting = plans.filter((p) => p.approvalRequestId);
    if (waiting.length) {
      const canAct = (await this.store.passing(c.auth, authz, [PERM.approvalAct])).length > 0;
      const ok = await this.approvals.decidableRequests(
        tx,
        me,
        canAct,
        waiting.map((p) => p.approvalRequestId!),
      );
      for (const p of waiting) if (ok.has(p.approvalRequestId!)) out.add(p.id);
    }
    const byPerms = new Map<string, { perms: string[]; ids: string[] }>();
    for (const p of plans) {
      if (p.approvalRequestId || p.submittedBy === me || (await this.isOwnPlan(null, c, p))) continue;
      const { spec } = await this.store.spec(tx, c.tenantId, p.workflowVersion);
      const t = spec.transitions.find((x) => x.from === p.status && x.action === 'approve');
      if (!t || this.skipsApproval(p, t.action) || !this.guardPasses(t, p, c.today)) continue;
      const perms = t.permissions?.length ? await this.store.passing(c.auth, authz, t.permissions) : null;
      if (perms && !perms.length) continue;
      const key = perms ? perms.join(',') : '';
      const g = byPerms.get(key) ?? { perms: perms ?? [], ids: [] };
      g.ids.push(p.id);
      byPerms.set(key, g);
    }
    for (const g of byPerms.values()) {
      const visible = g.perms.length ? this.store.scope.visible(c.auth, g.perms, 'any') : c.visible;
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT p.id::text FROM plans p WHERE p.id = ANY(${g.ids}::uuid[])
           AND ${this.store.planSql({ visible, actorId: c.actorId })}`;
      for (const r of rows) out.add(r.id);
    }
    return out;
  }

  /**
   * Simulator part 2 N4: the live visit stops of a plan in order (day, sequence) — customer, area (city + territory
   * node), purpose, time — for the approval detail. One query, at most `limit` rows.
   */
  async stopsOf(tx: Tx, planId: string, limit: number): Promise<PlanStop[]> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        date: Date | null;
        sequence: number | null;
        customer_id: string | null;
        name: string | null;
        code: string | null;
        city: string | null;
        area: string | null;
        purpose: string | null;
        time_from: string | null;
        time_to: string | null;
      }[]
    >`SELECT i.id::text, i.date, i.sequence, i.customer_id::text, c.name, c.code, c.city, n.name AS area, i.purpose,
             i.time_from, i.time_to
        FROM plan_items i
        LEFT JOIN customers c ON c.id = i.customer_id
        LEFT JOIN hierarchy_nodes n ON n.id = c.territory_node_id AND n.deleted_at IS NULL
       WHERE i.plan_id = ${planId}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
         AND i.state = ANY(${LIVE_ITEM_STATES}::text[])
       ORDER BY i.date NULLS FIRST, i.sequence NULLS LAST, i.time_from NULLS LAST, i.created_at, i.id
       LIMIT ${limit}`;
    return rows.map((r) => ({
      itemId: r.id,
      date: day(r.date),
      sequence: r.sequence,
      customerId: r.customer_id,
      customerName: r.name,
      customerCode: r.code,
      city: r.city,
      areaName: r.area,
      purposeCode: r.purpose,
      timeFrom: r.time_from,
      timeTo: r.time_to,
    }));
  }

  /** Item rows of plans (live only) mapped to the PlanItem contract. */
  async itemViews(tx: Tx, planIds: string[], where: Prisma.Sql = Prisma.empty) {
    if (!planIds.length) return [];
    const rows = await tx.$queryRaw<
      (PlanItem & {
        user_name: string | null;
        customer_code: string | null;
        customer_name: string | null;
        customer_lat: number | null;
        customer_lng: number | null;
        beat_code: string | null;
        visit_status: string | null;
      })[]
    >`SELECT i.id, i.plan_id AS "planId", i.item_type AS "itemType", i.user_id AS "userId", i.customer_id AS "customerId",
             i.beat_id AS "beatId", i.date, i.end_date AS "endDate", i.sequence, i.time_from AS "timeFrom",
             i.time_to AS "timeTo", i.purpose, i.priority, i.expected_outcome AS "expectedOutcome",
             i.task_ref AS "taskRef", i.target_ref AS "targetRef", i.metric_code AS "metricCode", i.value, i.title,
             i.source, i.origin_item_id AS "originItemId", i.origin_issue_id AS "originIssueId",
             i.source_item_id AS "sourceItemId", i.state,
             i.visit_id AS "visitId", i.version, i.tenant_id AS "tenantId", i.created_at AS "createdAt",
             u.full_name AS user_name, cu.code AS customer_code, cu.name AS customer_name, cu.lat AS customer_lat,
             cu.lng AS customer_lng, b.code AS beat_code, v.status AS visit_status
        FROM plan_items i
        LEFT JOIN users u ON u.id = i.user_id
        LEFT JOIN customers cu ON cu.id = i.customer_id
        LEFT JOIN beats b ON b.id = i.beat_id
        -- P11-C49: how the visit goes on belongs to whoever has it now, not to the plan it was handed over from
        LEFT JOIN visits v ON v.id = i.visit_id AND v.user_id = i.user_id
       WHERE i.plan_id = ANY(${planIds}::uuid[]) AND i.deleted_at IS NULL ${where}
       ORDER BY i.item_type <> 'COMMITMENT', i.item_type = 'VISIT', i.date NULLS FIRST, i.sequence NULLS LAST, i.created_at, i.id`;
    const origins = this.origin ? await this.origin(tx, rows) : new Map<string, unknown>();
    return rows.map((i) => ({
      id: i.id,
      planId: i.planId,
      itemType: i.itemType as 'VISIT' | 'COMMITMENT' | 'ACTIVITY',
      userId: i.userId,
      userName: i.user_name,
      customerId: i.customerId,
      customerCode: i.customer_code,
      customerName: i.customer_name,
      customerLat: i.customer_lat == null ? null : Number(i.customer_lat),
      customerLng: i.customer_lng == null ? null : Number(i.customer_lng),
      beatId: i.beatId,
      beatCode: i.beat_code,
      date: day(i.date),
      endDate: day(i.endDate),
      sequence: i.sequence,
      timeFrom: i.timeFrom,
      timeTo: i.timeTo,
      purposeCode: i.purpose,
      priorityCode: i.priority,
      expectedOutcome: i.expectedOutcome,
      taskRef: i.taskRef,
      targetRef: i.targetRef,
      metricCode: i.metricCode,
      value: i.value == null ? null : Number(i.value),
      title: i.title,
      source: i.source as never,
      originItemId: i.originItemId,
      originIssueId: i.originIssueId ?? null,
      sourceItemId: i.sourceItemId,
      state: i.state as never,
      visitId: i.visitId,
      visitStatus: i.visit_status,
      origin: (origins.get(i.id) ?? null) as never,
      version: i.version,
    }));
  }

  async detailOf(tx: Tx, c: PlanCtx, authz: Authz | null, plan: PlanWithPeriod) {
    const [row] = await this.rows(tx, c, [plan], authz ?? undefined);
    const { spec } = await this.store.spec(tx, c.tenantId, plan.workflowVersion);
    const lock = this.store.lockState(c, plan, spec);
    const items = await this.itemViews(tx, [plan.id]);
    const versions = await this.versionEntries(tx, plan.id);
    const changes = await this.changeRows(tx, { planId: plan.id });
    const policy = (await this.policyViews(tx, c.tenantId, [plan])).get(plan.id)!;
    return {
      ...row!,
      notes: plan.notes,
      customData: (plan.customData ?? {}) as Record<string, unknown>,
      items,
      actions: authz ? await this.actionsFor(c, authz, plan, spec) : [],
      editable: lock.editable,
      policy,
      changeRequests: changes,
      versions,
    };
  }

  /** Workflow actions from the current state the caller holds a permission for (approve / reject only without a request). */
  private async actionsFor(c: PlanCtx, authz: Authz, plan: Plan, spec: Spec) {
    const out = [];
    // Phase 10 (§11.9.6): my own daily plan — submit / withdraw on plan.own.create (submit not after today's lock time)
    const ownDay =
      plan.kind === 'DAY' &&
      isOwnMade(plan, c.auth.userId) &&
      (await this.store.passing(c.auth, authz, [PERM.planOwnCreate])).length > 0;
    for (const t of spec.transitions.filter((x) => x.from === plan.status)) {
      if (plan.approvalRequestId && (t.action === 'approve' || t.action === 'reject')) continue;
      if (this.skipsApproval(plan, t.action) || !this.guardPasses(t, plan, c.today)) continue;
      if ((t.action === 'approve' || t.action === 'reject') && (await this.isOwnPlan(null, c, plan))) continue;
      const own = ownDay && OWN_PLAN_ACTIONS.includes(t.action);
      if (own && t.action === 'submit' && this.timeLockedNow(c, plan)) continue;
      if (!own && t.permissions?.length && !(await this.store.passing(c.auth, authz, t.permissions)).length) continue;
      out.push({ action: t.action, to: t.to, labels: lab(t.labels), reasonRequired: !!t.reasonRequired });
    }
    return out;
  }

  async versionEntries(tx: Tx, planId: string) {
    const rows = await tx.planVersion.findMany({ where: { planId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))] } },
      select: { id: true, name: true },
    });
    const name = new Map(users.map((u) => [u.id, u.name]));
    return rows.map((r) => this.versionEntry(r, name));
  }

  versionEntry(r: PlanVersion, name: Map<string, string>) {
    return {
      version: r.version,
      action: r.action,
      status: r.status,
      reason: r.reason,
      actorUserId: r.actorUserId,
      actorName: r.actorUserId ? (name.get(r.actorUserId) ?? null) : null,
      at: r.createdAt.toISOString(),
      itemCount: Array.isArray((r.snapshot as { items?: unknown[] })?.items)
        ? (r.snapshot as { items: unknown[] }).items.length
        : 0,
      warnings: (r.snapshot as { warnings?: PlanLoadWarning[] } | null)?.warnings ?? [],
    };
  }

  /**
   * Effective planning rules of each plan's owner (organization layer for node plans) — the web never guesses
   * capacity / duplicates / escalation (§11.9 `PlanPolicyView`).
   */
  async policyViews(tx: Tx, tenantId: string, plans: Pick<Plan, 'id' | 'ownerUserId'>[]) {
    const byOwner = new Map<string, Awaited<ReturnType<PlanStore['policyOf']>>>();
    const out = new Map<string, PlanPolicyView>();
    for (const p of plans) {
      const k = p.ownerUserId ?? '';
      let pol = byOwner.get(k);
      if (!pol) {
        pol = await this.store.policyOf(tx, tenantId, p.ownerUserId);
        byOwner.set(k, pol);
      }
      out.set(p.id, policyView(pol));
    }
    return out;
  }

  async versions(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planView);
      await this.store.load(tx, c, id);
      return this.versionEntries(tx, id);
    });
  }

  async version(auth: AuthContext, id: string, version: number) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planView);
      await this.store.load(tx, c, id);
      const all = await this.versionEntries(tx, id);
      const hit = all.find((v) => v.version === version);
      const row = await tx.planVersion.findFirst({ where: { planId: id, version }, orderBy: { createdAt: 'desc' } });
      if (!hit || !row) throw new AppError('NOT_FOUND', 'Plan version not found');
      return { ...hit, snapshot: (row.snapshot ?? {}) as Record<string, unknown> };
    });
  }

  /** Change requests (rows) of a plan / the caller's scope — implemented in PlanChangesService (registered). */
  changeRows: (tx: Tx, f: { planId?: string; planIds?: string[] }) => Promise<unknown[]> = () => Promise.resolve([]);

  /**
   * GET /mobile/plans — the caller's weekly and daily plan covering `date` (default today), items with history.
   * Phase 10 (§11.9.6): `actions` are the caller's (with `authz`), so the phone knows e.g. whether it may withdraw.
   */
  async mine(auth: AuthContext, date?: IsoDay, authz: Authz | null = null) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = {
        ...(await this.store.ctx(tx, auth, PERM.planView)),
        visible: visibleAs('OWN', auth.userId),
      };
      const d = date ?? c.today;
      const [week, dayPlan] = await Promise.all([
        this.planOf(tx, auth.userId, 'WEEK', d),
        this.planOf(tx, auth.userId, 'DAY', d),
      ]);
      return {
        date: d,
        week: week ? await this.detailOf(tx, c, authz, week) : null,
        day: dayPlan ? await this.detailOf(tx, c, authz, dayPlan) : null,
        closedWeek: week ? null : await this.closedOf(tx, auth.userId, 'WEEK', d),
        closedDay: dayPlan ? null : await this.closedOf(tx, auth.userId, 'DAY', d),
      };
    });
  }

  // ───────────────────────────── create / edit ─────────────────────────────

  async create(auth: AuthContext, authz: Authz, input: In<typeof WorkPlanCreateRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planCreate);
        const plan = await this.createIn(tx, c, input);
        return this.detailOf(tx, c, authz, plan);
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * Planning horizon (P8-B2, S01-233 / S05-105 / A2.2): a plan's period must start no later than today +
   * `org_settings.planning.daysAhead` (MONTH plans by the month's first day) → 400 BEYOND_HORIZON.
   */
  assertWithinHorizon(c: PlanCtx, period: { startDate: Date }, path = 'date'): void {
    const daysAhead = Number(c.settings.planning.daysAhead ?? 7);
    const last = addDays(c.today, daysAhead);
    if (dateToDay(period.startDate) > last)
      throw invalid('This period is beyond the planning horizon', [
        { path, code: 'BEYOND_HORIZON', params: { daysAhead, lastStartDate: last } },
      ]);
  }

  /** Creates a plan (+ items / generation) inside a transaction. */
  async createIn(
    tx: Tx,
    c: PlanCtx,
    input: In<typeof WorkPlanCreateRequest>,
    opts: { source?: string; skipOwnerPolicy?: boolean; origin?: string } = {},
  ): Promise<PlanWithPeriod> {
    const kind = input.kind;
    const issues: FieldIssue[] = [];
    if (kind === 'MONTH' && !input.nodeId && !input.ownerUserId) issues.push({ path: 'nodeId', code: 'REQUIRED' });
    if (kind !== 'MONTH' && !input.ownerUserId) issues.push({ path: 'ownerUserId', code: 'REQUIRED' });
    if (input.nodeId && input.ownerUserId) issues.push({ path: 'nodeId', code: 'EITHER_NODE_OR_OWNER' });
    if (!input.periodId && !input.date) issues.push({ path: 'date', code: 'REQUIRED' });
    if (issues.length) throw invalid('Invalid plan', issues);
    // Period
    let period;
    if (input.periodId) {
      period = await tx.planningPeriod.findFirst({ where: { id: input.periodId } });
      if (!period) throw invalid('Unknown period', [{ path: 'periodId', code: 'NOT_FOUND' }]);
      if (period.kind !== kind) throw invalid('Period kind differs', [{ path: 'periodId', code: 'KIND_MISMATCH' }]);
    } else {
      period = await this.periods.ensure(tx, c.tenantId, kind, input.date!, c.settings.weekStart);
    }
    if (period.status === 'CLOSED')
      throw new AppError('CONFLICT', 'This period is closed', { reason: 'PERIOD_CLOSED' });
    if (dateToDay(period.endDate) < c.today)
      throw invalid('The period has ended', [{ path: input.periodId ? 'periodId' : 'date', code: 'PAST_PERIOD' }]);
    this.assertWithinHorizon(c, period, input.periodId ? 'periodId' : 'date');
    // Owner / node in scope
    if (input.ownerUserId) {
      const u = await tx.user.findFirst({ where: { id: input.ownerUserId }, select: { id: true } });
      if (!u) throw new AppError('NOT_FOUND', 'Employee not found');
      await this.store.scope.assertVisible(tx, c.visible, input.ownerUserId, 'Employee');
      if (!opts.skipOwnerPolicy && input.ownerUserId === c.actorId && seesOwnOnly(c.visible) && kind === 'WEEK') {
        const pol = await this.store.policyOf(tx, c.tenantId, c.actorId);
        if (!pol.employeeCreatesWeeklyPlan)
          throw new AppError('FORBIDDEN', 'Your organization lets managers create weekly plans', {
            reason: 'POLICY_EMPLOYEE_PLAN_OFF',
            policy: 'planning.employeeCreatesWeeklyPlan',
          });
      }
    }
    if (input.nodeId) {
      const n = await tx.hierarchyNode.findFirst({
        where: { id: input.nodeId, deletedAt: null },
        select: { treeKey: true },
      });
      if (!n || n.treeKey !== REPORTING_TREE) throw new AppError('NOT_FOUND', 'Node not found');
      await this.store.scope.assertNodeVisible(tx, c.visible, REPORTING_TREE, input.nodeId);
      // P8-B3: node plans (monthly commitments) only on levels with planning responsibility
      if ((await this.store.notResponsible(tx, [input.nodeId], 'planningResponsibility')).size)
        throw invalid('Plans are not made at this level', [
          { path: 'nodeId', code: 'LEVEL_NOT_RESPONSIBLE', params: { responsibility: 'planningResponsibility' } },
        ]);
    }
    // One live plan per (period, owner | node): serialized by an advisory lock. SEC10-2 H1: weekly and daily plans of
    // one owner are also created one at a time (own daily plan vs a weekly plan covering its day)
    const who = input.ownerUserId ?? input.nodeId!;
    if (input.ownerUserId && kind !== 'MONTH') await this.store.lockOwner(tx, c.tenantId, input.ownerUserId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`plan:${c.tenantId}:${period.id}:${who}`}))`;
    const { version, spec } = await this.store.spec(tx, c.tenantId);
    const cancelled = spec.states.filter((s) => s.category === 'CANCELLED').map((s) => s.code);
    const dup = await tx.plan.findFirst({
      where: {
        periodId: period.id,
        deletedAt: null,
        status: { notIn: cancelled },
        ...(input.ownerUserId ? { ownerUserId: input.ownerUserId, nodeId: null } : { nodeId: input.nodeId }),
      },
      select: { id: true },
    });
    if (dup)
      throw new AppError('DUPLICATE', 'A plan for this period exists', { existingId: dup.id, reason: 'PLAN_EXISTS' });
    // Daily plans hang under the owner's weekly plan of that week
    let parentPlanId: string | null = null;
    if (kind === 'DAY' && input.ownerUserId) {
      const w = await tx.$queryRaw<{ id: string }[]>`
        SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
         WHERE p.owner_user_id = ${input.ownerUserId}::uuid AND p.kind = 'WEEK' AND p.deleted_at IS NULL
           AND NOT (p.status = ANY(${cancelled}::text[]))
           AND pp.start_date <= ${dateToDay(period.startDate)}::date AND pp.end_date >= ${dateToDay(period.startDate)}::date
         ORDER BY p.created_at DESC LIMIT 1`;
      parentPlanId = w[0]?.id ?? null;
    }
    const customData = await this.customFields.prepare(tx, c.tenantId, 'plan', input.customData, {});
    const initial = (spec.states.find((s) => s.initial) ?? spec.states[0]!).code;
    const created = await tx.plan.create({
      data: {
        tenantId: c.tenantId,
        periodId: period.id,
        kind,
        nodeId: input.nodeId ?? null,
        ownerUserId: input.ownerUserId ?? null,
        parentPlanId,
        title: input.title ?? '',
        status: initial,
        workflowVersion: version,
        notes: input.notes ?? null,
        customData: customData as Prisma.InputJsonValue,
        origin: opts.origin ?? null,
        createdBy: c.actorId,
        updatedBy: c.actorId,
      },
    });
    let plan: PlanWithPeriod = { ...created, period };
    if (input.items?.length) await this.addItemsIn(tx, c, plan, input.items, opts.source ?? 'MANUAL');
    let generated = 0;
    if (input.generate && this.generator) generated = await this.generator(tx, c, plan);
    // moved work waiting for this owner's week (reassigned / carried while no plan existed) joins a new weekly plan at
    // once, also when it is not generated — it must never stay invisible (live test: lost reassignment)
    else if (plan.kind === 'WEEK' && plan.ownerUserId && this.generator)
      generated = await this.generator(tx, c, plan, { inputsOnly: true });
    plan = { ...(await tx.plan.findUniqueOrThrow({ where: { id: plan.id } })), period };
    await this.store.trail(tx, c.actorId, plan, 'CREATED', null, null, {
      items: input.items?.length ?? 0,
      generated,
    });
    return plan;
  }

  async update(auth: AuthContext, authz: Authz, id: string, input: In<typeof WorkPlanUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planEdit);
      const plan = await this.store.load(tx, c, id, true);
      if (plan.version !== input.version) throw versionConflict(plan.version);
      await this.assertEditable(tx, c, plan);
      const data: Prisma.PlanUncheckedUpdateManyInput = { updatedBy: c.actorId };
      if (input.title !== undefined) data.title = input.title;
      if (input.notes !== undefined) data.notes = input.notes;
      if (input.customData !== undefined)
        data.customData = (await this.customFields.prepare(
          tx,
          c.tenantId,
          'plan',
          input.customData,
          (plan.customData ?? {}) as Record<string, unknown>,
        )) as Prisma.InputJsonValue;
      const saved = await this.store.bump(tx, plan, input.version, data);
      await this.store.trail(tx, c.actorId, saved, 'EDITED', input.reason ?? null, {
        title: plan.title,
        notes: plan.notes,
      });
      return this.detailOf(tx, c, authz, { ...saved, period: plan.period });
    });
  }

  private timeLockedNow(c: PlanCtx, plan: { kind: string; period?: { startDate: Date; endDate: Date } }): boolean {
    if (!plan.period) return false;
    try {
      this.assertNotTimeLocked(c, plan as { kind: string; period: { startDate: Date; endDate: Date } });
      return false;
    } catch {
      return true;
    }
  }

  /** Phase 10 (§11.9.1): today's daily plan after the organization's lock time → 409 PLAN_LOCKED / LOCK_TIME. */
  assertNotTimeLocked(c: PlanCtx, plan: { kind: string; period: { startDate: Date; endDate: Date } }): void {
    const lockTime = c.settings.planning.lockTime ?? '09:00';
    if (
      timeLocked(
        plan.kind as PeriodKind,
        dateToDay(plan.period.endDate),
        dateToDay(plan.period.startDate),
        c.today,
        c.nowTime,
        lockTime,
      )
    )
      throw new AppError('CONFLICT', 'Today’s plan is locked. Add an unplanned visit instead.', {
        reason: 'PLAN_LOCKED',
        lockedReason: 'LOCK_TIME',
        lockTime,
      });
  }

  async assertEditable(tx: Tx, c: PlanCtx, plan: PlanWithPeriod): Promise<void> {
    const { spec } = await this.store.spec(tx, c.tenantId, plan.workflowVersion);
    const lock = this.store.lockState(c, plan, spec);
    if (!lock.editable)
      throw new AppError('CONFLICT', 'This plan is locked. Send a change request instead.', {
        reason: 'PLAN_LOCKED',
        lockedReason: lock.reason,
      });
  }

  async addItems(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanItemsAddRequest>) {
    return this.itemsChange(auth, authz, id, input.version, 'ITEMS_ADDED', input.reason, (tx, c, plan) =>
      this.addItemsIn(tx, c, plan, input.items, 'MANUAL'),
    );
  }

  async updateItems(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanItemsUpdateRequest>) {
    return this.itemsChange(auth, authz, id, input.version, 'ITEMS_UPDATED', input.reason, (tx, c, plan) =>
      this.updateItemsIn(tx, c, plan, input.items),
    );
  }

  async removeItems(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanItemsRemoveRequest>) {
    return this.itemsChange(auth, authz, id, input.version, 'ITEMS_REMOVED', input.reason, (tx, c, plan) =>
      this.removeItemsIn(tx, c, plan, input.itemIds),
    );
  }

  async sequence(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanSequenceRequest>) {
    return this.itemsChange(auth, authz, id, input.version, 'SEQUENCED', null, (tx, c, plan) =>
      this.sequenceIn(tx, plan, input.date, input.itemIds),
    );
  }

  /** States of the published plan workflow (every version in use adds its own codes), for list filters (§11.9). */
  async states(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planView);
      const { version, spec } = await this.store.spec(tx, c.tenantId);
      const out = new Map<
        string,
        {
          code: string;
          labels: Record<string, string>;
          category: string;
          initial: boolean;
          terminal: boolean;
          version: number;
        }
      >();
      for (const st of spec.states)
        out.set(st.code, {
          code: st.code,
          labels: st.labels ?? {},
          category: st.category,
          initial: !!st.initial,
          terminal: !!st.terminal,
          version,
        });
      // states of older versions still used by live plans (filters must reach them too)
      const older = await tx.$queryRaw<{ v: number }[]>`
        SELECT DISTINCT workflow_version AS v FROM plans WHERE deleted_at IS NULL AND workflow_version <> ${version}`;
      for (const { v } of older) {
        const { spec: os } = await this.store.spec(tx, c.tenantId, v);
        for (const st of os.states)
          if (!out.has(st.code))
            out.set(st.code, {
              code: st.code,
              labels: st.labels ?? {},
              category: st.category,
              initial: !!st.initial,
              terminal: !!st.terminal,
              version: v,
            });
      }
      return [...out.values()];
    });
  }

  /** One transactional edit (§11.9): all changes or none, one version bump, one history entry with the reason. */
  async edit(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanEditRequest>) {
    return this.itemsChange(auth, authz, id, input.version, 'EDITED_ITEMS', input.reason, (tx, c, plan) =>
      this.editIn(tx, c, plan, input),
    );
  }

  /**
   * Phase 10 (§11.9.1): POST /mobile/plans/:id/edit — my own daily plan that I made, while it is editable (draft-like,
   * not waiting for approval, not past today's lock time). Authority: plan.own.create; scope: me.
   */
  async editMine(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanEditRequest>) {
    return this.itemsChange(
      auth,
      authz,
      id,
      input.version,
      'EDITED_ITEMS',
      input.reason,
      // added items are on the plan's day unless they say so (the phone sends customers only)
      (tx, c, plan) =>
        this.editIn(tx, c, plan, {
          ...input,
          add: input.add.map((a) => ({ ...a, date: a.date ?? dateToDay(plan.period.startDate) })),
        }),
      { perms: [PERM.planOwnCreate], own: true },
    );
  }

  private async editIn(tx: Tx, c: PlanCtx, plan: PlanWithPeriod, input: In<typeof PlanEditRequest>) {
    {
      const before = await this.loadOf(tx, plan);
      if (input.remove.length) await this.removeItemsIn(tx, c, plan, input.remove);
      if (input.update.length) await this.updateItemsIn(tx, c, plan, input.update, before);
      const added = input.add.length ? await this.addItemsIn(tx, c, plan, input.add, 'MANUAL', { before }) : [];
      for (const [n, sq] of input.sequences.entries()) {
        const ids = sq.itemIds.map((x) => {
          if (!x.startsWith('add:')) return x;
          const a = added[Number(x.slice(4))];
          if (!a) throw invalid('Unknown added item', [{ path: `sequences.${n}.itemIds`, code: 'NOT_FOUND' }]);
          return a.id;
        });
        await this.sequenceIn(tx, plan, sq.date, ids);
      }
    }
  }

  private async itemsChange(
    auth: AuthContext,
    authz: Authz,
    id: string,
    version: number,
    action: string,
    reason: string | null | undefined,
    fn: (tx: Tx, c: PlanCtx, plan: PlanWithPeriod) => Promise<unknown>,
    opts: { perms?: readonly string[]; own?: boolean } = {},
  ) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, opts.perms ?? PERM.planEdit);
        const plan = await this.store.load(tx, c, id, true);
        if (opts.own && !(plan.kind === 'DAY' && isOwnMade(plan, auth.userId))) throw planNotFound();
        if (plan.version !== version) throw versionConflict(plan.version);
        await this.assertEditable(tx, c, plan);
        await fn(tx, c, plan);
        const saved = await this.store.bump(tx, plan, version, { updatedBy: c.actorId });
        await this.store.trail(tx, c.actorId, saved, action, reason ?? null);
        return this.detailOf(tx, c, authz, { ...saved, period: plan.period });
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * Validates items against the plan (shape, period, masters, customers active + reachable for the owner) and the
   * resulting load (capacity per day, duplicates) against `before`, the load before the edit. Throws 400 with item
   * paths.
   */
  async checkItems(
    tx: Tx,
    c: PlanCtx,
    plan: PlanWithPeriod,
    items: { input: ItemIn & { id?: string }; path: string }[],
    opts: { skipLoad?: boolean; before?: readonly DayLoad[] } = {},
  ): Promise<void> {
    const kind = plan.kind as PeriodKind;
    const start = dateToDay(plan.period.startDate);
    const end = dateToDay(plan.period.endDate);
    const issues: FieldIssue[] = [];
    issues.push(
      ...itemShapeIssues(
        items.map((i) => i.input),
        { kind, start, end },
        (n) => items[n]!.path,
      ),
    );
    items.forEach((i) => {
      if (!ITEM_KINDS_BY_PLAN[kind].includes(i.input.itemType))
        issues.push({ path: `${i.path}.itemType`, code: 'NOT_ALLOWED', params: { planKind: kind } });
    });
    issues.push(
      ...(await masterIssues(
        tx,
        items.flatMap((i) => [
          { list: 'visit_purpose', code: i.input.purposeCode, path: `${i.path}.purposeCode` },
          { list: 'priority', code: i.input.priorityCode, path: `${i.path}.priorityCode` },
          { list: 'target_type', code: i.input.metricCode, path: `${i.path}.metricCode` },
        ]),
      )),
    );
    // Customers: live, active status, and reachable for the owner (assigned, on their beat that day, or in the
    // actor's customer scope)
    const owner = plan.ownerUserId;
    issues.push(
      ...(await this.reachIssues(
        tx,
        c,
        owner,
        items.map((i) => ({ ...i, date: i.input.date ?? start })),
        // SEC10-2 L6: an own plan holds only my customers (assigned to me or on my beat that day)
        { ownOnly: isOwnPlanRow(plan) },
      )),
    );
    const beatIds = [...new Set(items.map((i) => i.input.beatId).filter((x): x is string => !!x))];
    if (beatIds.length) {
      const found = new Set(
        (await tx.beat.findMany({ where: { id: { in: beatIds }, deletedAt: null }, select: { id: true } })).map(
          (b) => b.id,
        ),
      );
      for (const i of items)
        if (i.input.beatId && !found.has(i.input.beatId)) issues.push({ path: `${i.path}.beatId`, code: 'NOT_FOUND' });
    }
    if (kind === 'MONTH') issues.push(...(await this.targetRefIssues(tx, plan, items)));
    if (issues.length) throw invalid('Some plan items are invalid', issues);
    if (opts.skipLoad || kind === 'MONTH') return;
    await this.checkLoad(tx, c, plan, opts.before);
  }

  /**
   * Customers of items (one statement): live, active status, and reachable for the owner — in the actor's customer
   * scope, assigned to the owner, or on the owner's beat that day. Used by manual items, recurrences and templates
   * (SEC8-M3 / L3).
   */
  async reachIssues(
    tx: Tx,
    c: PlanCtx,
    owner: string | null,
    items: { input: { customerId?: string | null }; path: string; date: IsoDay }[],
    opts: { beats?: boolean; ownOnly?: boolean } = {},
  ): Promise<FieldIssue[]> {
    const withCustomer = items.filter((i) => i.input.customerId);
    if (!withCustomer.length) return [];
    const custVisible = this.store.scope.visible(c.auth, [PERM.customerView, PERM.planEdit, PERM.planCreate], 'any');
    const rows = await tx.$queryRaw<{ idx: bigint; found: boolean; active: boolean | null; reach: boolean | null }[]>`
      SELECT x.idx, c.id IS NOT NULL AS found, ${customerActiveSql(Prisma.sql`c`)} AS active,
             (${opts.ownOnly ? Prisma.sql`FALSE` : this.store.scope.customerSql(custVisible, 'c')}
              ${owner ? Prisma.sql`OR c.assigned_user_id = ${owner}::uuid` : Prisma.empty}
              ${owner && opts.beats !== false ? Prisma.sql`OR ${onUsersBeatSql(Prisma.sql`c.id`, owner, Prisma.sql`x.d`)}` : Prisma.empty}) AS reach
        FROM unnest(${withCustomer.map((i) => i.input.customerId!)}::uuid[], ${withCustomer.map((i) => i.date)}::date[])
             WITH ORDINALITY AS x(cid, d, idx)
        LEFT JOIN customers c ON c.id = x.cid AND c.deleted_at IS NULL`;
    const out: FieldIssue[] = [];
    for (const r of rows) {
      const i = withCustomer[Number(r.idx) - 1]!;
      if (!r.found || !r.reach) out.push({ path: `${i.path}.customerId`, code: 'NOT_FOUND' });
      else if (!r.active) out.push({ path: `${i.path}.customerId`, code: 'INACTIVE' });
    }
    return out;
  }

  /**
   * Work somebody else put into the plan (P11-C50), for item `i` of plan `p`: decided by who placed it. Work that was
   * moved there (handed over, carried forward, rescheduled) says so in its latest carry-forward record: not the owner's
   * own move. Everything else by who added the item: neither the owner nor one of `people` (who submits a plan they made
   * for somebody can change it themselves). A daily copy is what its weekly item is. A carry-forward of the system (the
   * job that closes a week) decides nothing: whoever placed the work before it counts, by the previous records of its
   * chain, else by who added the first item. Unknown = nobody else's.
   */
  private othersWorkSql(people: readonly (string | null)[]): Prisma.Sql {
    const own = people.filter((x): x is string => !!x);
    return Prisma.sql`COALESCE((
      SELECT CASE WHEN r.decision <> 'REASSIGN' AND r.actor_user_id IS NULL THEN COALESCE(
                       (SELECT b.actor_user_id IS DISTINCT FROM p.owner_user_id FROM carry_forward_records b
                         WHERE b.origin_item_id = r.origin_item_id AND b.chain_count < r.chain_count
                           AND (b.actor_user_id IS NOT NULL OR b.decision = 'REASSIGN')
                         ORDER BY b.chain_count DESC, b.created_at DESC LIMIT 1),
                       (SELECT o.created_by <> p.owner_user_id AND o.created_by <> ALL(${own}::uuid[])
                          FROM plan_items o WHERE o.id = COALESCE(r.origin_item_id, r.from_item_id)))
                  WHEN r.decision = 'REASSIGN' THEN r.actor_user_id IS DISTINCT FROM p.owner_user_id
                  WHEN r.decision IS NOT NULL THEN r.actor_user_id <> p.owner_user_id
                  WHEN root.source = 'REASSIGNED' THEN root.created_by IS DISTINCT FROM p.owner_user_id
                  ELSE root.created_by <> p.owner_user_id AND root.created_by <> ALL(${own}::uuid[]) END
        FROM plan_items root
        LEFT JOIN LATERAL (SELECT x.decision, x.actor_user_id, x.origin_item_id, x.from_item_id, x.chain_count
                             FROM carry_forward_records x
                            WHERE x.new_user_id = p.owner_user_id AND x.to_item_id = root.id
                            ORDER BY x.created_at DESC, x.chain_count DESC LIMIT 1) r ON TRUE
       WHERE root.id = COALESCE(i.source_item_id, i.id)), FALSE)`;
  }

  /**
   * The plan's live VISIT items as day load (what the capacity and duplicate rules look at). `own` leaves out the work
   * others put into the plan (P11-C50, `othersWorkSql`).
   */
  async loadOf(tx: Tx, plan: Pick<Plan, 'id'>, opts: { own?: readonly (string | null)[] } = {}): Promise<DayLoad[]> {
    const own = opts.own ? Prisma.sql`AND NOT ${this.othersWorkSql(opts.own)}` : Prisma.empty;
    const visits = await tx.$queryRaw<{ date: Date; customer_id: string; user_id: string | null }[]>`
      SELECT i.date, i.customer_id::text, i.user_id::text FROM plan_items i JOIN plans p ON p.id = i.plan_id
       WHERE i.plan_id = ${plan.id}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
         AND i.state = ANY(${LIVE_ITEM_STATES}::text[]) AND i.customer_id IS NOT NULL AND i.date IS NOT NULL ${own}`;
    return visits.map((v) => ({ date: dateToDay(v.date), customerId: v.customer_id, userId: v.user_id }));
  }

  /**
   * Capacity + duplicate rules over the plan's live VISIT items (after the change, inside the transaction), against the
   * load `before` the edit: only what the edit made worse is refused (P11-C48: handed-over work may leave a duplicate
   * or a day over the limit in the plan).
   */
  async checkLoad(tx: Tx, c: PlanCtx, plan: Plan, before: readonly DayLoad[] = []): Promise<void> {
    await this.refuseLoad(tx, loadIssues(await this.loadOf(tx, plan), await this.loadRules(tx, c, plan), before));
  }

  /**
   * The same rules at submission (P11-C50): the owner's own work must keep them; what goes beyond them only because of
   * work others put into the plan comes back as warnings (approver, history), never as a refusal.
   */
  private async checkLoadAtSubmit(tx: Tx, c: PlanCtx, plan: Plan): Promise<PlanLoadWarning[]> {
    const rules = await this.loadRules(tx, c, plan);
    const own = await this.loadOf(tx, plan, { own: [actorOrNull(c.actorId)] });
    await this.refuseLoad(tx, loadIssues(own, rules));
    const all = await this.loadOf(tx, plan);
    const load = loadIssues(all, rules, own);
    if (!load.capacity.length && !load.duplicates.length) return [];
    // the work of others = everything beyond the owner's own
    const key = (v: DayLoad) => `${v.date}|${v.customerId}`;
    const left = new Map<string, number>();
    for (const v of own) left.set(key(v), (left.get(key(v)) ?? 0) + 1);
    const others = all.filter((v) => {
      const n = left.get(key(v)) ?? 0;
      left.set(key(v), n - 1);
      return n <= 0;
    });
    const names = await this.customerNames(
      tx,
      others.map((v) => v.customerId),
    );
    const named = (ids: string[]) => [...new Set(ids)].map((id) => ({ id, name: names.get(id) ?? null }));
    const byDay = new Map<IsoDay, string[]>();
    for (const d of load.duplicates) byDay.set(d.date, [...(byDay.get(d.date) ?? []), d.customerId]);
    return [
      ...load.capacity.map((x) => ({
        code: 'CAPACITY_EXCEEDED' as const,
        date: x.date,
        planned: x.planned,
        max: x.max,
        customers: named(others.filter((v) => v.date === x.date).map((v) => v.customerId)),
      })),
      ...[...byDay].map(([date, ids]) => ({
        code: 'DUPLICATE_VISIT' as const,
        date,
        planned: null,
        max: null,
        customers: named(ids),
      })),
    ].sort((x, y) => x.date.localeCompare(y.date));
  }

  private async loadRules(tx: Tx, c: PlanCtx, plan: Plan) {
    const pol = await this.store.policyOf(tx, c.tenantId, plan.ownerUserId);
    return { maxPerDay: capacityOf(pol), allowDuplicates: !!pol.allowDuplicateVisits };
  }

  private async customerNames(tx: Tx, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await tx.customer.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  private async refuseLoad(tx: Tx, load: ReturnType<typeof loadIssues>): Promise<void> {
    if (!load.capacity.length && !load.duplicates.length) return;
    const names = await this.customerNames(
      tx,
      load.duplicates.map((x) => x.customerId),
    );
    throw invalid('The plan breaks the planning rules', [
      ...load.capacity.map((x) => ({
        path: 'items',
        code: 'CAPACITY_EXCEEDED',
        params: { date: x.date, planned: x.planned, max: x.max, policy: 'planning.maxVisitsPerDay' },
      })),
      ...load.duplicates.map((x) => ({
        path: 'items',
        code: 'DUPLICATE_VISIT',
        params: {
          date: x.date,
          customerId: x.customerId,
          customerName: names.get(x.customerId) ?? null,
          policy: 'planning.allowDuplicateVisits',
        },
      })),
    ]);
  }

  /** Inserts items (sequence appended per day when absent); returns the new rows. */
  async addItemsIn(
    tx: Tx,
    c: PlanCtx,
    plan: PlanWithPeriod,
    items: (ItemIn & { originItemId?: string | null; sourceItemId?: string | null; userId?: string | null })[],
    source: string,
    opts: { skipCheck?: boolean; before?: readonly DayLoad[]; createdBy?: string } = {},
  ): Promise<PlanItem[]> {
    const before = opts.skipCheck ? [] : (opts.before ?? (await this.loadOf(tx, plan)));
    // sequences appended per day in memory (one query for the current maxima), one insert
    const days = [
      ...new Set(items.filter((i) => i.itemType === 'VISIT' && i.sequence == null && i.date).map((i) => i.date!)),
    ];
    const maxSeq = new Map<string, number>();
    if (days.length) {
      const rows = await tx.$queryRaw<{ d: Date; m: number | null }[]>`
        SELECT date AS d, max(sequence)::int AS m FROM plan_items WHERE plan_id = ${plan.id}::uuid AND deleted_at IS NULL
           AND item_type = 'VISIT' AND date = ANY(${days}::date[]) GROUP BY date`;
      for (const r of rows) maxSeq.set(dateToDay(r.d), r.m ?? 0);
    }
    const data = items.map((it) => {
      let seq = it.sequence ?? null;
      if (it.itemType === 'VISIT' && seq == null && it.date) {
        seq = (maxSeq.get(it.date) ?? 0) + 1;
        maxSeq.set(it.date, seq);
      }
      return {
        id: randomUUID(),
        tenantId: c.tenantId,
        planId: plan.id,
        itemType: it.itemType,
        userId: it.userId ?? plan.ownerUserId,
        customerId: it.customerId ?? null,
        beatId: it.beatId ?? null,
        date: it.date ? dayToDate(it.date) : null,
        endDate: it.endDate ? dayToDate(it.endDate) : null,
        sequence: seq,
        timeFrom: it.timeFrom ?? null,
        timeTo: it.timeTo ?? null,
        purpose: it.purposeCode ?? null,
        priority: it.priorityCode ?? null,
        expectedOutcome: it.expectedOutcome ?? null,
        taskRef: it.taskRef ?? null,
        targetRef: it.targetRef ?? null,
        metricCode: it.metricCode ?? null,
        value: it.value ?? null,
        title: it.title ?? null,
        source,
        originItemId: it.originItemId ?? null,
        sourceItemId: it.sourceItemId ?? null,
        createdBy: opts.createdBy ?? c.actorId,
      };
    });
    // P10-BF31 / SEC10-2 L1: an id this organization does not have is a field issue, not a foreign-key failure (500)
    await this.assertKnownRefs(
      tx,
      data.map((d, i) => ({ customerId: d.customerId, beatId: d.beatId, path: `items.${i}` })),
    );
    if (data.length) await tx.planItem.createMany({ data });
    const byId = new Map(
      (await tx.planItem.findMany({ where: { id: { in: data.map((d) => d.id) } } })).map((r) => [r.id, r]),
    );
    const created: PlanItem[] = data.map((d) => byId.get(d.id)!);
    if (!opts.skipCheck)
      await this.checkItems(
        tx,
        c,
        plan,
        items.map((input, i) => ({ input, path: `items.${i}` })),
        { before },
      );
    return created;
  }

  private mergeItem(i: PlanItem, patch: ItemPatch): ItemIn & { id: string } {
    const pick = <T>(k: keyof ItemPatch, cur: T): T => (patch[k] !== undefined ? (patch[k] as T) : cur);
    return {
      id: i.id,
      itemType: i.itemType as ItemIn['itemType'],
      customerId: pick('customerId', i.customerId),
      beatId: pick('beatId', i.beatId),
      date: pick('date', day(i.date)),
      endDate: pick('endDate', day(i.endDate)),
      sequence: pick('sequence', i.sequence),
      timeFrom: pick('timeFrom', i.timeFrom),
      timeTo: pick('timeTo', i.timeTo),
      purposeCode: pick('purposeCode', i.purpose),
      priorityCode: pick('priorityCode', i.priority),
      expectedOutcome: pick('expectedOutcome', i.expectedOutcome),
      taskRef: pick('taskRef', i.taskRef),
      targetRef: pick('targetRef', i.targetRef),
      metricCode: pick('metricCode', i.metricCode),
      value: pick('value', i.value == null ? null : Number(i.value)),
      title: pick('title', i.title),
    };
  }

  /**
   * Customer / beat ids of items that this organization does not have (another organization's, or none) → 400
   * `<path>.customerId | beatId NOT_FOUND` before any write (P10-BF31, SEC10-2 L1).
   */
  async assertKnownRefs(
    tx: Tx,
    refs: { customerId?: string | null; beatId?: string | null; path: string }[],
  ): Promise<void> {
    const ids = (k: 'customerId' | 'beatId') => [...new Set(refs.map((r) => r[k]).filter((x): x is string => !!x))];
    const custIds = ids('customerId');
    const beatIds = ids('beatId');
    const knownC = new Set(
      custIds.length
        ? (await tx.customer.findMany({ where: { id: { in: custIds } }, select: { id: true } })).map((r) => r.id)
        : [],
    );
    const knownB = new Set(
      beatIds.length
        ? (await tx.beat.findMany({ where: { id: { in: beatIds } }, select: { id: true } })).map((r) => r.id)
        : [],
    );
    const issues = refs.flatMap((r) => [
      ...(r.customerId && !knownC.has(r.customerId) ? [{ path: `${r.path}.customerId`, code: 'NOT_FOUND' }] : []),
      ...(r.beatId && !knownB.has(r.beatId) ? [{ path: `${r.path}.beatId`, code: 'NOT_FOUND' }] : []),
    ]);
    if (issues.length) throw invalid('Unknown customers or beats', issues);
  }

  async updateItemsIn(
    tx: Tx,
    c: PlanCtx,
    plan: PlanWithPeriod,
    updates: { id: string; patch: ItemPatch }[],
    loadBefore?: readonly DayLoad[],
  ) {
    const before = loadBefore ?? (await this.loadOf(tx, plan));
    const ids = updates.map((u) => u.id);
    const rows = await tx.planItem.findMany({ where: { id: { in: ids }, planId: plan.id, deletedAt: null } });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const missing = updates.map((u, i) => ({ u, i })).filter(({ u }) => !byId.has(u.id));
    if (missing.length)
      throw invalid(
        'Unknown plan items',
        missing.map(({ i }) => ({ path: `items.${i}.id`, code: 'NOT_FOUND' })),
      );
    const gone = rows.filter((r) => r.state === 'REASSIGNED');
    if (gone.length) throw workHandedOver(gone.map((r) => r.id));
    const merged = updates.map((u, i) => ({
      input: this.mergeItem(byId.get(u.id)!, u.patch),
      path: `items.${i}.patch`,
    }));
    await this.assertKnownRefs(
      tx,
      merged.map((m) => ({ customerId: m.input.customerId, beatId: m.input.beatId, path: m.path })),
    );
    // an item of the week carries its visit itself since a hand-over (its day is not planned yet): they stay together
    const withVisit = plan.kind === 'WEEK' ? merged.filter((m) => byId.get(m.input.id)!.visitId) : [];
    const swapped = withVisit.filter((m) => m.input.customerId !== byId.get(m.input.id)!.customerId);
    if (swapped.length) throw itemHasVisit(swapped.map((m) => m.input.id));
    for (const m of merged) {
      const it = m.input;
      await tx.planItem.update({
        where: { id: it.id },
        data: {
          customerId: it.customerId ?? null,
          beatId: it.beatId ?? null,
          date: it.date ? dayToDate(it.date) : null,
          endDate: it.endDate ? dayToDate(it.endDate) : null,
          sequence: it.sequence ?? null,
          timeFrom: it.timeFrom ?? null,
          timeTo: it.timeTo ?? null,
          purpose: it.purposeCode ?? null,
          priority: it.priorityCode ?? null,
          expectedOutcome: it.expectedOutcome ?? null,
          taskRef: it.taskRef ?? null,
          targetRef: it.targetRef ?? null,
          metricCode: it.metricCode ?? null,
          value: it.value ?? null,
          title: it.title ?? null,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
    }
    await this.checkItems(tx, c, plan, merged, { before });
    if (withVisit.length)
      await this.visitsFollow(
        tx,
        c,
        withVisit.map((m) => m.input.id),
      );
  }

  /** The open visits of these items get the day and stop number of their item; a visit already begun stays. */
  private async visitsFollow(tx: Tx, c: PlanCtx, itemIds: string[]): Promise<void> {
    const open = await this.store.openVisitStates(tx);
    const fixed = await tx.$queryRaw<{ id: string }[]>`
      SELECT i.id::text FROM plan_items i JOIN visits v ON v.id = i.visit_id
       WHERE i.id = ANY(${itemIds}::uuid[]) AND v.planned_date <> i.date AND NOT v.status = ANY(${open}::text[])`;
    if (fixed.length) throw itemHasVisit(fixed.map((r) => r.id));
    await tx.$executeRaw`
      UPDATE visits v SET planned_date = i.date, sequence = i.sequence, version = v.version + 1, updated_at = now(),
                          updated_by = ${actorOrNull(c.actorId)}::uuid
        FROM plan_items i
       WHERE i.id = ANY(${itemIds}::uuid[]) AND v.id = i.visit_id AND i.date IS NOT NULL
         AND (v.planned_date, v.sequence) IS DISTINCT FROM (i.date, i.sequence) AND v.status = ANY(${open}::text[])`;
  }

  async removeItemsIn(tx: Tx, _c: PlanCtx, plan: PlanWithPeriod, itemIds: string[]) {
    const rows = await tx.planItem.findMany({ where: { id: { in: itemIds }, planId: plan.id, deletedAt: null } });
    if (rows.length !== new Set(itemIds).size)
      throw invalid('Unknown plan items', [{ path: 'itemIds', code: 'NOT_FOUND' }]);
    const gone = rows.filter((r) => r.state === 'REASSIGNED');
    if (gone.length) throw workHandedOver(gone.map((r) => r.id));
    const executed = rows.filter((r) => r.visitId);
    if (executed.length)
      throw itemHasVisit(
        executed.map((r) => r.id),
        'Items with a visit cannot be removed; act on the visit instead',
      );
    await tx.planItem.updateMany({
      where: { id: { in: itemIds } },
      data: { deletedAt: new Date(), state: 'CANCELLED', version: { increment: 1 }, updatedAt: new Date() },
    });
  }

  async sequenceIn(tx: Tx, plan: PlanWithPeriod, date: IsoDay, itemIds: string[]) {
    const rows = await tx.planItem.findMany({
      where: { planId: plan.id, deletedAt: null, itemType: 'VISIT', date: dayToDate(date) },
      select: { id: true, state: true },
    });
    // handed-over work keeps its old stop number; a list may name it (the day still shows it) or leave it out
    const gone = new Set(rows.filter((r) => r.state === 'REASSIGNED').map((r) => r.id));
    const have = new Set(rows.filter((r) => !gone.has(r.id)).map((r) => r.id));
    itemIds = itemIds.filter((id) => !gone.has(id));
    if (have.size !== itemIds.length || new Set(itemIds).size !== itemIds.length || itemIds.some((i) => !have.has(i)))
      throw invalid('Send every visit of the day exactly once', [
        { path: 'itemIds', code: 'INCOMPLETE', params: { expected: have.size } },
      ]);
    // two passes: avoid transient duplicates (no unique index, but keeps visits in step)
    for (const [i, id] of itemIds.entries()) {
      await tx.planItem.update({
        where: { id },
        data: { sequence: i + 1, version: { increment: 1 }, updatedAt: new Date() },
      });
      await tx.$executeRaw`UPDATE visits SET sequence = ${i + 1}, version = version + 1, updated_at = now()
         WHERE id = (SELECT visit_id FROM plan_items WHERE id = ${id}::uuid) AND sequence IS DISTINCT FROM ${i + 1}`;
    }
  }

  // ───────────────────────────── transitions / approvals ─────────────────────────────

  async transition(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanTransitionRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        // Visibility: the plan in the scope of any plan permission; the transition permission's own scope below
        const c = await this.store.ctx(tx, auth, [
          PERM.planView,
          PERM.planSubmit,
          PERM.planApprove,
          PERM.planPublish,
          PERM.planEdit,
          PERM.periodClose,
        ]);
        const plan = await this.store.load(tx, c, id, true);
        if (plan.version !== input.version) throw versionConflict(plan.version);
        const saved = await this.transitionIn(tx, c, authz, plan, input.action, input.comment ?? null);
        return this.detailOf(tx, c, authz, saved);
      },
      { timeoutMs: 120_000 },
    );
  }

  /**
   * POST /mobile/plans/:id/transitions (simulator B1): the field user's own WEEK plan, actions from a draft-side state
   * (workflow category OPEN: submit, withdraw, …). The transition's permissions (data: `plan.record.submit` by
   * default) decide whether the field role may do it; approval routing starts from the owner as for the web.
   */
  async transitionMine(auth: AuthContext, authz: Authz, id: string, input: In<typeof PlanTransitionRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, [PERM.planView, PERM.planSubmit, PERM.planOwnCreate]);
        const plan = await this.store.load(tx, c, id, true);
        // Phase 10 (§11.9.1): my own daily plan that I made, with plan.own.create (on this channel) — the holder may
        // submit / withdraw it; the weekly plan keeps the workflow's permission (plan.record.submit)
        const ownDay =
          plan.kind === 'DAY' &&
          isOwnMade(plan, auth.userId) &&
          (await this.store.passing(auth, authz, [PERM.planOwnCreate])).length > 0;
        if (plan.ownerUserId !== auth.userId || (plan.kind !== 'WEEK' && !ownDay)) throw planNotFound();
        if (plan.version !== input.version) throw versionConflict(plan.version);
        const { spec } = await this.store.spec(tx, c.tenantId, plan.workflowVersion);
        if (spec.states.find((x) => x.code === plan.status)?.category !== 'OPEN')
          throw new AppError('INVALID_TRANSITION', 'This action is not possible now', {
            from: plan.status,
            action: input.action,
            allowed: [],
          });
        if (ownDay && input.action === 'submit') this.assertNotTimeLocked(c, plan);
        // only the owner's own steps run trusted (OWN_PLAN_ACTIONS); any other action keeps the workflow's permission
        const saved = await this.transitionIn(tx, c, authz, plan, input.action, input.comment ?? null, {
          trusted: ownDay && OWN_PLAN_ACTIONS.includes(input.action),
        });
        return this.detailOf(tx, c, authz, saved);
      },
      { timeoutMs: 120_000 },
    );
  }

  /**
   * Runs a workflow action on a locked plan row. `authz` null = system (approval outcome, jobs): no permission check.
   */
  async transitionIn(
    tx: Tx,
    c: PlanCtx,
    authz: Authz | null,
    plan: PlanWithPeriod,
    action: string,
    comment: string | null,
    opts: { trusted?: boolean } = {},
  ): Promise<PlanWithPeriod> {
    const { spec } = await this.store.spec(tx, c.tenantId, plan.workflowVersion);
    const t = spec.transitions.find((x) => x.from === plan.status && x.action === action);
    // Phase 10 (§11.9.1): `trusted` = the caller's own daily plan under plan.own.create — no workflow permission check,
    // but a person actor (trail, submittedBy, approval requester)
    const actorAuthz = authz && !opts.trusted ? authz : null;
    const personal = !!authz || !!opts.trusted;
    if (!t)
      throw new AppError('INVALID_TRANSITION', 'This action is not possible now', {
        from: plan.status,
        action,
        allowed: spec.transitions.filter((x) => x.from === plan.status).map((x) => x.action),
      });
    // SEC8-H1: weekly / monthly plans never reach a running state without approval (floor under the workflow guard)
    if (this.skipsApproval(plan, action) || !this.guardPasses(t, plan, c.today))
      throw new AppError('INVALID_TRANSITION', 'This action is not possible now', {
        from: plan.status,
        action,
        allowed: spec.transitions
          .filter(
            (x) => x.from === plan.status && !this.skipsApproval(plan, x.action) && this.guardPasses(x, plan, c.today),
          )
          .map((x) => x.action),
        reason: 'APPROVAL_REQUIRED',
      });
    if (actorAuthz) {
      if (t.permissions?.length) {
        const perms = await this.store.passing(c.auth, actorAuthz, t.permissions);
        if (!perms.length)
          throw new AppError('FORBIDDEN', 'You do not have access to this function', {
            permission: t.permissions[0],
            anyOf: t.permissions,
          });
        // scope of the permission used (H4): the plan must be inside it
        const v = this.store.scope.visible(c.auth, perms, 'any');
        const [ok] = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT ${this.store.planSql({ visible: v, actorId: c.actorId })} AS ok FROM plans p WHERE p.id = ${plan.id}::uuid`;
        if (!ok?.ok) throw planNotFound();
      }
      if (plan.approvalRequestId && (action === 'approve' || action === 'reject'))
        throw new AppError('CONFLICT', 'This plan waits in the approvals inbox', {
          reason: 'APPROVAL_PENDING',
          approvalRequestId: plan.approvalRequestId,
        });
      if (
        (action === 'approve' || action === 'reject') &&
        (plan.submittedBy === c.actorId || (await this.isOwnPlan(tx, c, plan)))
      )
        throw new AppError('FORBIDDEN', 'You cannot decide your own plan', { reason: 'SELF_APPROVAL_FORBIDDEN' });
    }
    if (t.reasonRequired && !comment) throw invalid('Add a reason', [{ path: 'comment', code: 'REQUIRED' }]);
    // SEC10-2 H1 / M4: an own plan's rules are checked again when it is submitted
    if (action === 'submit' && isOwnPlanRow(plan) && this.ownSubmitCheck) await this.ownSubmitCheck(tx, c, plan);
    const now = new Date();
    const actorId = actorOrNull(c.actorId);
    const data: Prisma.PlanUncheckedUpdateManyInput = { status: t.to, updatedBy: actorId };
    if ((action === 'submit' || action === 'approve') && plan.kind === 'MONTH') await this.checkWithinTarget(tx, plan);
    const warnings: PlanLoadWarning[] = [];
    if (action === 'submit') {
      if (plan.kind === 'WEEK') {
        await this.assertHasWork(tx, plan);
        warnings.push(...(await this.checkWithinCommitments(tx, plan, [actorId])));
      }
      if (plan.kind !== 'MONTH') warnings.push(...(await this.checkLoadAtSubmit(tx, c, plan)));
      Object.assign(data, { submittedBy: actorId, submittedAt: now });
    }
    if (action === 'approve') Object.assign(data, { approvedBy: actorId, approvedAt: now, approvalRequestId: null });
    if (action === 'reject' || action === 'withdraw') Object.assign(data, { approvalRequestId: null });
    if (action === 'publish') Object.assign(data, { publishedBy: actorId, publishedAt: now, lockedAt: now });
    if (action === 'cancel' && plan.approvalRequestId) {
      await this.approvals.cancelCore(tx, plan.approvalRequestId, actorId, comment);
      data.approvalRequestId = null;
    }
    if (action === 'withdraw' && plan.approvalRequestId && personal)
      await this.approvals.cancelCore(tx, plan.approvalRequestId, actorId, comment);
    let saved = await this.store.bump(tx, plan, plan.version, data);
    // L7: a plan in a CANCELLED-category state keeps no planned work (commitments, last-planned, capacity)
    if (spec.states.find((s) => s.code === t.to)?.category === 'CANCELLED' && action === 'cancel') {
      // moved-in work of the cancelled plan waits again for this owner's week (absorbed by the next plan), never lost
      // — unless its day is published already: then the daily item with its visit goes on and is that work
      const back = (
        await tx.$queryRaw<{ id: string }[]>`
          SELECT i.id::text FROM plan_items i
           WHERE i.plan_id = ${plan.id}::uuid AND i.deleted_at IS NULL AND i.state = 'PLANNED'
             AND EXISTS (SELECT 1 FROM carry_forward_records r WHERE r.to_item_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM plan_items d WHERE d.source_item_id = i.id AND d.deleted_at IS NULL
                                AND d.visit_id IS NOT NULL)`
      ).map((r) => r.id);
      if (back.length) {
        // it waits under the day it was planned for last: the day in the record can be older (moved within the plan)
        await tx.$executeRaw`
          UPDATE carry_forward_records r
             SET to_item_id = NULL,
                 new_date = CASE WHEN r.closed_at IS NULL THEN COALESCE(i.date, r.new_date) ELSE r.new_date END,
                 new_period_id = CASE WHEN r.closed_at IS NULL AND i.date IS NOT NULL THEN ${plan.periodId}::uuid
                                      ELSE r.new_period_id END
            FROM plan_items i WHERE i.id = r.to_item_id AND i.id = ANY(${back}::uuid[])`;
        // a copy in a day that is still a draft would be the same work a second time
        await tx.planItem.updateMany({
          where: { sourceItemId: { in: back }, deletedAt: null, visitId: null, state: 'PLANNED' },
          data: { state: 'CANCELLED', version: { increment: 1 }, updatedAt: new Date() },
        });
      }
      await tx.planItem.updateMany({
        where: { planId: plan.id, deletedAt: null, state: 'PLANNED' },
        data: { state: 'CANCELLED', version: { increment: 1 }, updatedAt: new Date() },
      });
    }
    await this.store.trail(
      tx,
      personal ? c.actorId : null,
      saved,
      action.toUpperCase(),
      comment,
      { status: plan.status },
      warnings.length ? { warnings } : {},
    );
    let next: PlanWithPeriod = { ...saved, period: plan.period };
    await this.notify(tx, c, next, action);
    // listeners may append work (waiting carry-forwards, B3) and bump the version: continue from the stored row
    next = { ...(await tx.plan.findUniqueOrThrow({ where: { id: plan.id } })), period: plan.period };
    // After submit: the approval engine (rule on `plan`) or the owner's policy decides
    if (action === 'submit') {
      next = await this.afterSubmit(tx, c, next, comment, warnings);
    }
    saved = next;
    return next;
  }

  /** A weekly plan without any live item is not sent for approval: approved and published it would create no work. */
  private async assertHasWork(tx: Tx, plan: Pick<Plan, 'id'>): Promise<void> {
    const live = await tx.planItem.count({
      where: { planId: plan.id, deletedAt: null, state: { in: LIVE_ITEM_STATES } },
    });
    if (!live) throw new AppError('CONFLICT', 'An empty plan cannot be submitted', { reason: 'PLAN_EMPTY' });
  }

  /** submit → request on the approval engine; no rule + policy says no approval → approve at once (system). */
  private async afterSubmit(
    tx: Tx,
    c: PlanCtx,
    plan: PlanWithPeriod,
    comment: string | null,
    warnings: PlanLoadWarning[],
  ): Promise<PlanWithPeriod> {
    const { spec } = await this.store.spec(tx, c.tenantId, plan.workflowVersion);
    const approve = spec.transitions.find((t) => t.from === plan.status && t.action === 'approve');
    if (!approve) return plan;
    const req = await this.approvals.requestCore(tx, {
      auth: c.auth,
      entityKey: 'plan',
      record: await this.asRecord(tx, plan, warnings),
      workflowKey: PLAN_WORKFLOW_KEY,
      workflowVersion: plan.workflowVersion,
      // B5: the request is about the submitted plan becoming approved — action `submit` (what rules trigger on and
      // what the inbox names), from the current state to the approve target
      transition: {
        ...(spec.transitions.find((t) => t.action === 'submit' && t.to === plan.status) ?? approve),
        from: plan.status,
        to: approve.to,
      },
      comment,
    });
    if (req) {
      const saved = await tx.plan.update({
        where: { id: plan.id },
        data: { approvalRequestId: req.requestId },
      });
      return { ...saved, period: plan.period };
    }
    const pol = await this.store.policyOf(tx, c.tenantId, plan.ownerUserId);
    if (!pol.approvalRequired) return this.transitionIn(tx, c, null, plan, 'approve', 'AUTO_APPROVED');
    // no approval rule but approval required: the plan waits for the owner's manager (I.8 PLAN_SUBMITTED) — with a
    // rule the approval engine already tells the approvers (approval.requested)
    await this.notifySubmitted(tx, c, plan);
    return plan;
  }

  /** `plan.submitted` → the owner's reporting manager (active, not the submitter). */
  private async notifySubmitted(tx: Tx, c: PlanCtx, plan: PlanWithPeriod): Promise<void> {
    if (!plan.ownerUserId) return;
    const owner = await tx.user.findUnique({
      where: { id: plan.ownerUserId },
      select: { name: true, reportsToUserId: true },
    });
    const mgr = owner?.reportsToUserId
      ? await tx.user.findFirst({ where: { id: owner.reportsToUserId, status: 'ACTIVE' }, select: { id: true } })
      : null;
    if (!mgr || mgr.id === c.actorId) return;
    await this.store.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'plan',
      aggregateId: plan.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: 'plan.submitted',
        recipients: [mgr.id],
        data: { planId: plan.id, date: dateToDay(plan.period.startDate), ownerName: owner?.name ?? '' },
      },
    });
  }

  /** The plan as the approval engine sees a record (rule conditions read kind / counts / owner). */
  /**
   * Record the approval engine snapshots for a plan (§11.9): owner name, item / visit counts and visits per day — what
   * the approver's inbox (web + phone) shows without opening the plan.
   */
  private async asRecord(tx: Tx, plan: PlanWithPeriod, warnings: PlanLoadWarning[]) {
    const owner = plan.ownerUserId
      ? await tx.user.findUnique({ where: { id: plan.ownerUserId }, select: { name: true } })
      : null;
    const days = await tx.$queryRaw<{ date: Date | null; items: number; visits: number }[]>`
      SELECT date, count(*)::int AS items, count(*) FILTER (WHERE item_type = 'VISIT')::int AS visits FROM plan_items
       WHERE plan_id = ${plan.id}::uuid AND deleted_at IS NULL AND state = ANY(${LIVE_ITEM_STATES}::text[])
       GROUP BY date ORDER BY date NULLS FIRST`;
    return {
      id: plan.id,
      version: plan.version - 1,
      title: planDisplayTitle(
        owner?.name ?? (plan.title || null),
        plan.kind as PeriodKind,
        dateToDay(plan.period.startDate),
      ),
      stateKey: plan.status,
      data: {
        kind: plan.kind,
        periodStart: dateToDay(plan.period.startDate),
        periodEnd: dateToDay(plan.period.endDate),
        periodLabel: periodLabel(plan.kind as PeriodKind, dateToDay(plan.period.startDate)),
        ownerUserId: plan.ownerUserId,
        ownerName: owner?.name ?? null,
        nodeId: plan.nodeId,
        itemCount: days.reduce((a, d) => a + d.items, 0),
        visitCount: days.reduce((a, d) => a + d.visits, 0),
        days: days.filter((d) => d.date && d.visits).map((d) => ({ date: dateToDay(d.date!), count: d.visits })),
        // Phase 10 (§11.9.6): a plan the owner made for themselves — approval rules may route it (plan_daily_own)
        ownPlan: isOwnPlanRow(plan),
        // P11-C50: days over the limit / duplicate customers that only the work of others brought in
        warnings,
      },
      ownerUserId: plan.ownerUserId,
      nodeId: plan.nodeId,
      entityVersion: 0,
    } as never;
  }

  /** Approval engine outcome of a plan request (deciding transaction). */
  private async approvalDecided(
    tx: Tx,
    req: ApprovalRequest,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const plan = await tx.plan.findFirst({ where: { id: req.recordId, approvalRequestId: req.id } });
    if (!plan) return;
    await tx.$queryRaw`SELECT id FROM plans WHERE id = ${plan.id}::uuid FOR UPDATE`;
    const period = await tx.planningPeriod.findUniqueOrThrow({ where: { id: plan.periodId } });
    const c = await this.systemCtx(tx, plan.tenantId, actor ?? req.requesterUserId);
    const action = outcome === 'APPROVED' ? 'approve' : outcome === 'CANCELLED' ? 'withdraw' : 'reject';
    const { spec } = await this.store.spec(tx, plan.tenantId, plan.workflowVersion);
    if (!spec.transitions.some((t) => t.from === plan.status && t.action === action)) {
      await tx.plan.update({ where: { id: plan.id }, data: { approvalRequestId: null } });
      return;
    }
    const fresh = { ...(await tx.plan.update({ where: { id: plan.id }, data: { approvalRequestId: null } })), period };
    const moved = await this.transitionIn(
      tx,
      c,
      null,
      fresh,
      action,
      comment ?? (outcome === 'RETURNED' ? 'RETURNED' : null),
    );
    if (outcome === 'APPROVED' && actor) await tx.plan.update({ where: { id: moved.id }, data: { approvedBy: actor } });
  }

  /**
   * SEC8-H1: `publish` / `start` of a weekly or monthly plan that never passed `approve` would skip the approval
   * engine, self-approval and the commitment / capacity checks. Only daily plans publish from a draft.
   */
  skipsApproval(plan: Pick<Plan, 'kind' | 'approvedAt' | 'origin' | 'ownerUserId'>, action: string): boolean {
    // SEC10-2 M1: an own daily plan is in force only after its approval (inbox, or at once when none is required)
    return (
      (action === 'publish' || action === 'start') && (plan.kind !== 'DAY' || isOwnPlanRow(plan)) && !plan.approvedAt
    );
  }

  /**
   * JSONLogic guard of a plan transition (organization data), evaluated on the plan's facts. `today` = the
   * organization's day ({"today": []} defaulted to the UTC date, a day behind from 00:00 to 05:30 IST).
   */
  guardPasses(t: { guard?: unknown }, plan: PlanWithPeriod | Plan, today: IsoDay): boolean {
    if (t.guard === undefined || t.guard === null) return true;
    const facts = {
      kind: plan.kind,
      status: plan.status,
      ownerUserId: plan.ownerUserId,
      nodeId: plan.nodeId,
      submitted: !!plan.submittedAt,
      approved: !!plan.approvedAt,
      published: !!plan.publishedAt,
      periodStart: 'period' in plan ? dateToDay(plan.period.startDate) : null,
      periodEnd: 'period' in plan ? dateToDay(plan.period.endDate) : null,
    };
    try {
      const v = applyLogic(t.guard, { ...facts, record: facts, state: plan.status, today }, { today });
      return !!v && !(Array.isArray(v) && v.length === 0);
    } catch {
      return false;
    }
  }

  /**
   * SEC8-M1: the plan is about the actor — its owner, or (node plans) the actor's own primary reporting node. Nobody
   * decides a plan about themselves. `tx` null = only the owner check (cheap, for action lists).
   */
  async isOwnPlan(tx: Tx | null, c: Pick<PlanCtx, 'actorId'>, plan: Pick<Plan, 'ownerUserId' | 'nodeId'>) {
    if (plan.ownerUserId) return plan.ownerUserId === c.actorId;
    if (!plan.nodeId || !tx) return false;
    const [r] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM node_user_assignments a WHERE a.user_id = ${c.actorId}::uuid
                        AND a.node_id = ${plan.nodeId}::uuid AND a.tree_key = ${REPORTING_TREE} AND a.is_primary
                        AND a.effective_to IS DISTINCT FROM a.effective_from - 1
                        AND (a.effective_to IS NULL OR a.effective_to >= hierarchy_today())) AS ok`;
    return !!r?.ok;
  }

  /** Context for system work (approval outcomes, jobs): ORG visibility, actor = the deciding person or null. */
  async systemCtx(tx: Tx, tenantId: string, actorId: string | null): Promise<PlanCtx> {
    const auth = systemActor(tenantId, actorId ?? NIL_ACTOR);
    const c = await this.store.ctx(tx, auth, PERM.planView);
    return { ...c, visible: visibleAs('ORG', auth.userId) };
  }

  /**
   * The plan's share of each target of its period (monthly commitments, §11.10): per metric (target type), the target
   * on the plan's node (whole target, `allocationId` null) or the allocation given to the plan's node / owner inside a
   * target of the same period on a node above. Live targets only (any status).
   */
  async targetShares(
    tx: Tx,
    plan: Pick<PlanWithPeriod, 'periodId' | 'nodeId' | 'ownerUserId'>,
  ): Promise<Map<string, { targetId: string; allocationId: string | null; value: number }>> {
    const out = new Map<string, { targetId: string; allocationId: string | null; value: number }>();
    if (!plan.nodeId && !plan.ownerUserId) return out;
    const who = plan.nodeId
      ? Prisma.sql`a.node_id = ${plan.nodeId}::uuid`
      : Prisma.sql`a.user_id = ${plan.ownerUserId}::uuid`;
    const rows = await tx.$queryRaw<
      { type_code: string; target_id: string; allocation_id: string | null; value: number }[]
    >`
      SELECT t.type_code, t.id::text AS target_id, NULL::text AS allocation_id, t.value::float8 AS value, 0 AS o
        FROM targets t
       WHERE t.period_id = ${plan.periodId}::uuid AND t.deleted_at IS NULL
         AND ${plan.nodeId ? Prisma.sql`t.node_id = ${plan.nodeId}::uuid` : Prisma.sql`false`}
      UNION ALL
      SELECT t.type_code, t.id::text, a.id::text, a.value::float8, 1
        FROM target_allocations a JOIN targets t ON t.id = a.target_id AND t.deleted_at IS NULL
       WHERE t.period_id = ${plan.periodId}::uuid AND a.deleted_at IS NULL AND ${who}
       ORDER BY 1, 5`;
    for (const r of rows)
      if (!out.has(r.type_code))
        out.set(r.type_code, { targetId: r.target_id, allocationId: r.allocation_id, value: Number(r.value) });
    return out;
  }

  /**
   * `targetRef` of monthly plan items (§11.10): the target id (the plan node's whole share of it) or the id of an
   * allocation directly below that share (child node or person), of the same period and metric. Unknown id →
   * NOT_FOUND; another period / metric → TARGET_MISMATCH; outside the plan node's share → NOT_IN_SCOPE.
   */
  private async targetRefIssues(
    tx: Tx,
    plan: PlanWithPeriod,
    items: { input: ItemIn; path: string }[],
  ): Promise<FieldIssue[]> {
    const withRef = items.filter((i) => i.input.targetRef);
    if (!withRef.length) return [];
    const refs = [...new Set(withRef.map((i) => i.input.targetRef!))];
    const [allocs, shares] = await Promise.all([
      tx.targetAllocation.findMany({
        where: { id: { in: refs }, deletedAt: null },
        select: { id: true, parentAllocationId: true, targetId: true },
      }),
      this.targetShares(tx, plan),
    ]);
    const targets = await tx.target.findMany({
      where: { id: { in: [...refs, ...allocs.map((x) => x.targetId)] }, deletedAt: null },
      select: { id: true, periodId: true, typeCode: true },
    });
    const tById = new Map(targets.map((t) => [t.id, t]));
    const aById = new Map(allocs.filter((x) => tById.has(x.targetId)).map((x) => [x.id, x]));
    const out: FieldIssue[] = [];
    for (const i of withRef) {
      const ref = i.input.targetRef!;
      const path = `${i.path}.targetRef`;
      const a = aById.get(ref);
      const t = a ? undefined : tById.get(ref);
      const tgt = t ?? (a ? tById.get(a.targetId) : undefined);
      if (!tgt) {
        out.push({ path, code: 'NOT_FOUND' });
        continue;
      }
      const metric = i.input.metricCode ?? tgt.typeCode;
      if (tgt.periodId !== plan.periodId || tgt.typeCode !== metric) {
        out.push({ path, code: 'TARGET_MISMATCH', params: { periodId: plan.periodId, metricCode: metric } });
        continue;
      }
      const share = shares.get(tgt.typeCode);
      const ok =
        !!share &&
        share.targetId === tgt.id &&
        (t ? true : a!.id === share.allocationId || a!.parentAllocationId === share.allocationId);
      if (!ok) out.push({ path, code: 'NOT_IN_SCOPE' });
    }
    return out;
  }

  /**
   * Monthly commitments against the plan node's share of the target of the same metric (§11.10). Committed above the
   * share → policy `planning.commitmentOverTarget`: WARN (listed in PlanImpact.targetWarnings) or BLOCK (409
   * EXCEEDS_PARENT on submit / approve).
   */
  async commitmentOverTarget(
    tx: Tx,
    plan: PlanWithPeriod,
  ): Promise<
    {
      metricCode: string;
      targetId: string;
      allocationId: string | null;
      parentValue: number;
      allocated: number;
      remaining: number;
    }[]
  > {
    if (plan.kind !== 'MONTH') return [];
    const sums = await tx.$queryRaw<{ metric_code: string; value: number }[]>`
      SELECT i.metric_code, sum(i.value)::float8 AS value FROM plan_items i
       WHERE i.plan_id = ${plan.id}::uuid AND i.deleted_at IS NULL AND i.item_type = 'COMMITMENT'
         AND i.state <> 'CANCELLED' AND i.metric_code IS NOT NULL
       GROUP BY i.metric_code ORDER BY i.metric_code`;
    if (!sums.length) return [];
    const shares = await this.targetShares(tx, plan);
    const out = [];
    for (const s of sums) {
      const sh = shares.get(s.metric_code);
      if (!sh || Number(s.value) <= sh.value) continue;
      const allocated = Number(s.value);
      out.push({
        metricCode: s.metric_code,
        targetId: sh.targetId,
        allocationId: sh.allocationId,
        parentValue: sh.value,
        allocated,
        remaining: Math.round((sh.value - allocated) * 100) / 100,
      });
    }
    return out;
  }

  private async checkWithinTarget(tx: Tx, plan: PlanWithPeriod): Promise<void> {
    const pol = await this.store.policyOf(tx, plan.tenantId, null);
    if (pol.commitmentOverTarget !== 'BLOCK') return;
    const over = (await this.commitmentOverTarget(tx, plan))[0];
    if (over)
      throw new AppError('EXCEEDS_PARENT', 'The commitments go beyond the target', {
        metricCode: over.metricCode,
        nodeId: plan.nodeId,
        parentValue: over.parentValue,
        allocated: over.allocated,
        remaining: over.remaining,
      });
  }

  /**
   * Weekly plans stay within approved monthly commitments (PHASE8 §2). Narrower than the commitments the targets show
   * as planned (TargetsService.commitsMany, P11-C81) on purpose: only an approved or running plan limits a week, a draft
   * or submitted one does not yet. For every COMMITMENT of a VISIT-counting target
   * type (master target_type metadata kpiKey `completed_visits`) on an approved / running monthly plan of a node above
   * the owner, the visits planned in that month by everyone under the node must not exceed it → 409 EXCEEDS_PARENT.
   * A week may lie in two months: every month with a live visit of the plan is checked, and always that of its first
   * day. Who is under the node is decided on the first day of the week.
   * P11-C50: refused is only the plan's own work; what others put into this plan (`othersWorkSql`) comes back as a
   * warning. So does a month that was beyond its commitment already and that a change did not make worse: `before` =
   * the plan's visits before the change (P11-C48); without it (submission) all of them are new.
   */
  async checkWithinCommitments(
    tx: Tx,
    plan: PlanWithPeriod,
    people: readonly (string | null)[],
    before: readonly DayLoad[] = [],
  ): Promise<PlanLoadWarning[]> {
    const warnings: PlanLoadWarning[] = [];
    if (!plan.ownerUserId) return warnings;
    const weekStart = dateToDay(plan.period.startDate);
    // (b) commitments summed per monthly plan + metric (a split by campaign is one commitment)
    const commitments = await tx.$queryRaw<
      { plan_id: string; node_id: string; metric_code: string; value: number; start_date: Date; end_date: Date }[]
    >`SELECT mp.id::text AS plan_id, mp.node_id::text, i.metric_code, sum(i.value)::float8 AS value, pp.start_date, pp.end_date
        ${VISIT_COMMITMENTS}
         AND (${weekStart}::date BETWEEN pp.start_date AND pp.end_date
              OR EXISTS (SELECT 1 FROM plan_items v
                          WHERE v.plan_id = ${plan.id}::uuid AND v.deleted_at IS NULL AND v.item_type = 'VISIT'
                            AND v.state = ANY(${LIVE_ITEM_STATES}::text[]) AND v.date BETWEEN pp.start_date AND pp.end_date))
         AND mp.node_id IN (SELECT hc.ancestor_id FROM hierarchy_closure hc
                              JOIN node_user_assignments a ON a.node_id = hc.descendant_id
                             WHERE a.user_id = ${plan.ownerUserId}::uuid AND a.tree_key = ${REPORTING_TREE}
                               AND a.is_primary AND ${validOn('a', weekStart)})
       GROUP BY mp.id, mp.node_id, i.metric_code, pp.start_date, pp.end_date
       ORDER BY pp.start_date, mp.id, i.metric_code`;
    if (!commitments.length) return warnings;
    // (a) serialise weekly submits under the same commitment: lock the monthly plans (id order: no deadlock)
    const monthIds = [...new Set(commitments.map((c) => c.plan_id))].sort();
    await tx.$queryRaw`SELECT id FROM plans WHERE id = ANY(${monthIds}::uuid[]) ORDER BY id FOR UPDATE`;
    for (const cm of commitments) {
      // (c) weekly plans that still count: this plan, live plans waiting for a decision (a state with an `approve`
      // action) or approved / running / done — never rejected, cancelled or drafts
      const [row] = await tx.$queryRaw<
        { n: number; mine: number; own: number; others: number; customers: string[] | null }[]
      >`
        SELECT count(*)::int AS n,
               count(*) FILTER (WHERE x.this AND x.customer_id IS NOT NULL)::int AS mine,
               count(*) FILTER (WHERE x.this AND NOT x.other)::int AS own,
               count(*) FILTER (WHERE x.other)::int AS others,
               array_agg(DISTINCT x.customer_id) FILTER (WHERE x.other AND x.customer_id IS NOT NULL) AS customers
          FROM (
        SELECT i.customer_id::text, p.id = ${plan.id}::uuid AS this,
               CASE WHEN p.id = ${plan.id}::uuid THEN ${this.othersWorkSql(people)} ELSE FALSE END AS other
          FROM plan_items i JOIN plans p ON p.id = i.plan_id
         WHERE p.kind = 'WEEK' AND p.deleted_at IS NULL AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
           AND i.state = ANY(${LIVE_ITEM_STATES}::text[])
           AND i.date BETWEEN ${cm.start_date}::date AND ${cm.end_date}::date
           AND (p.id = ${plan.id}::uuid OR ${COUNTS_FOR_COMMITMENT})
           AND p.owner_user_id IN (SELECT a.user_id FROM node_user_assignments a JOIN hierarchy_closure hc
                                     ON hc.descendant_id = a.node_id
                                   WHERE hc.ancestor_id = ${cm.node_id}::uuid AND a.tree_key = ${REPORTING_TREE}
                                     AND a.is_primary AND ${validOn('a', weekStart)})) x`;
      const all = row?.n ?? 0;
      const planned = all - (row?.others ?? 0);
      if (all <= cm.value) continue;
      const [first, last] = [dateToDay(cm.start_date), dateToDay(cm.end_date)];
      const worse = (row?.mine ?? 0) > before.filter((v) => v.date >= first && v.date <= last).length;
      if (!row?.own || planned <= cm.value || !worse) {
        const names = await this.customerNames(tx, row?.customers ?? []);
        warnings.push({
          code: 'EXCEEDS_PARENT',
          date: first,
          planned: all,
          max: cm.value,
          customers: (row?.customers ?? []).map((id) => ({ id, name: names.get(id) ?? null })),
        });
      } else
        throw new AppError('EXCEEDS_PARENT', 'The plan goes beyond the approved monthly commitment', {
          metricCode: cm.metric_code,
          nodeId: cm.node_id,
          parentValue: cm.value,
          allocated: planned,
          // §11.0 / §11.3: negative when over
          remaining: cm.value - planned,
          // a week may lie in two months: the one this is about
          periodStart: first,
          periodEnd: last,
        });
    }
    return warnings;
  }

  /**
   * P11-C75: visits that were just moved into weekly plans, against the approved monthly commitments of the months they
   * lie in (the rule of `checkWithinCommitments`, every month for itself). Never a refusal, work must always be movable,
   * so nothing is locked either. Per plan the months beyond their commitment, with the visits of everyone under it
   * after the move; `customers` = the moved ones. Set-based: a week closure moves work into every plan at once.
   */
  async commitmentWarnings(tx: Tx, placed: readonly PlacedVisit[]): Promise<Map<string, PlanLoadWarning[]>> {
    const out = new Map<string, PlanLoadWarning[]>();
    // work that stays in its plan and month adds nothing to either
    const added = placed.filter((v) => v.from?.planId !== v.planId || v.from.date.slice(0, 7) !== v.date.slice(0, 7));
    if (!added.length) return out;
    const dates = added.map((v) => v.date).sort();
    const rows = await tx.$queryRaw<
      { plan_id: string; first: string; value: number; planned: number; customers: string[] | null }[]
    >`
      WITH added AS (
        SELECT x.plan_id, x.date, x.customer_id, p.owner_user_id, w.start_date AS week, ${COUNTS_FOR_COMMITMENT} AS counts
          FROM unnest(${added.map((v) => v.planId)}::uuid[], ${added.map((v) => v.date)}::date[],
                      ${added.map((v) => v.customerId)}::uuid[]) AS x(plan_id, date, customer_id)
          JOIN plans p ON p.id = x.plan_id AND p.kind = 'WEEK' JOIN planning_periods w ON w.id = p.period_id),
      commitments AS MATERIALIZED (
        SELECT mp.id, mp.node_id, i.metric_code, sum(i.value)::float8 AS value, pp.start_date, pp.end_date
          ${VISIT_COMMITMENTS}
           AND pp.start_date <= ${dates.at(-1)}::date AND pp.end_date >= ${dates[0]}::date
         GROUP BY mp.id, mp.node_id, i.metric_code, pp.start_date, pp.end_date),
      hit AS MATERIALIZED (
        SELECT a.plan_id, a.week, a.counts, c.id, c.node_id, c.metric_code, c.value, c.start_date, c.end_date,
               array_agg(DISTINCT a.customer_id::text) FILTER (WHERE a.customer_id IS NOT NULL) AS customers
          FROM added a JOIN commitments c ON a.date BETWEEN c.start_date AND c.end_date
         WHERE EXISTS (SELECT 1 FROM node_user_assignments n JOIN hierarchy_closure hc ON hc.descendant_id = n.node_id
                        WHERE n.user_id = a.owner_user_id AND n.tree_key = ${REPORTING_TREE} AND n.is_primary
                          AND n.effective_from <= a.week AND (n.effective_to IS NULL OR n.effective_to >= a.week)
                          AND hc.ancestor_id = c.node_id)
         GROUP BY a.plan_id, a.week, a.counts, c.id, c.node_id, c.metric_code, c.value, c.start_date, c.end_date),
      total AS MATERIALIZED (
        SELECT k.*, (
          SELECT count(*) FROM plan_items i JOIN plans p ON p.id = i.plan_id
           WHERE p.kind = 'WEEK' AND p.deleted_at IS NULL AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
             AND i.state = ANY(${LIVE_ITEM_STATES}::text[]) AND i.date BETWEEN k.start_date AND k.end_date
             AND ${COUNTS_FOR_COMMITMENT}
             AND p.owner_user_id IN (
               SELECT n.user_id FROM node_user_assignments n JOIN hierarchy_closure hc ON hc.descendant_id = n.node_id
                WHERE hc.ancestor_id = k.node_id AND n.tree_key = ${REPORTING_TREE} AND n.is_primary
                  AND n.effective_from <= k.week AND (n.effective_to IS NULL OR n.effective_to >= k.week))) AS n
          FROM (SELECT DISTINCT node_id, start_date, end_date, week FROM hit) k),
      -- the receiving plan counts in any state, also as a draft
      load AS (
        SELECT h.*, (t.n + CASE WHEN h.counts THEN 0 ELSE (
                 SELECT count(*) FROM plan_items i
                  WHERE i.plan_id = h.plan_id AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
                    AND i.state = ANY(${LIVE_ITEM_STATES}::text[])
                    AND i.date BETWEEN h.start_date AND h.end_date) END)::int AS planned
          FROM hit h JOIN total t USING (node_id, start_date, end_date, week))
      SELECT plan_id::text, start_date::text AS first, value, planned, customers FROM load
       WHERE planned > value ORDER BY plan_id, start_date, id, metric_code`;
    const names = await this.customerNames(
      tx,
      rows.flatMap((r) => r.customers ?? []),
    );
    for (const r of rows)
      out.set(r.plan_id, [
        ...(out.get(r.plan_id) ?? []),
        {
          code: 'EXCEEDS_PARENT',
          date: r.first,
          planned: r.planned,
          max: r.value,
          customers: (r.customers ?? [])
            .map((id) => ({ id, name: names.get(id) ?? null }))
            .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.id.localeCompare(b.id)),
        },
      ]);
    return out;
  }

  // ───────────────────────────── helpers for other planning services ─────────────────────────────

  /** Live plan of an owner for the period of `kind` containing `day` (not cancelled). */
  /**
   * Simulator part 2 N6: my latest plan of `kind` covering `d` that closed without going into force (a state of
   * category CANCELLED: rejected, cancelled, …) with the action, reason, decider and time of its last history entry.
   */
  async closedOf(tx: Tx, ownerUserId: string, kind: 'WEEK' | 'DAY', d: IsoDay) {
    const [p] = await tx.$queryRaw<
      {
        id: string;
        status: string;
        workflow_version: number;
        start_date: Date;
        end_date: Date;
        action: string | null;
        reason: string | null;
        actor: string | null;
        actor_name: string | null;
        at: Date | null;
        updated_at: Date;
      }[]
    >`SELECT p.id::text, p.status, p.workflow_version, pp.start_date, pp.end_date, v.action, v.reason,
             COALESCE(v.actor_user_id, a.actor_user_id)::text AS actor, u.full_name AS actor_name, v.created_at AS at,
             p.updated_at
        FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
        JOIN workflow_definitions wd ON wd.key = 'plan' AND wd.version = p.workflow_version
        LEFT JOIN LATERAL (SELECT x.action, x.reason, x.actor_user_id, x.created_at FROM plan_versions x
                            WHERE x.plan_id = p.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) v ON TRUE
        -- decided through the approval inbox: the history row has no person (the engine moved the plan), the request does
        LEFT JOIN LATERAL (SELECT x.actor_user_id FROM approval_requests r JOIN approval_actions x ON x.request_id = r.id
                            WHERE r.entity_key = 'plan' AND r.record_id = p.id AND r.status <> 'PENDING'
                              AND x.action IN ('APPROVE', 'REJECT', 'RETURN', 'CANCEL') AND x.actor_user_id IS NOT NULL
                            ORDER BY x.created_at DESC, x.id DESC LIMIT 1) a ON v.actor_user_id IS NULL
        LEFT JOIN users u ON u.id = COALESCE(v.actor_user_id, a.actor_user_id)
       WHERE p.owner_user_id = ${ownerUserId}::uuid AND p.kind = ${kind} AND p.deleted_at IS NULL
         AND pp.start_date <= ${d}::date AND pp.end_date >= ${d}::date
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(wd.definition -> 'states') s
                      WHERE s ->> 'code' = p.status AND s ->> 'category' = 'CANCELLED')
       ORDER BY p.updated_at DESC, p.id DESC LIMIT 1`;
    if (!p) return null;
    return {
      id: p.id,
      kind,
      status: p.status,
      workflowVersion: p.workflow_version,
      action: p.action ?? '',
      periodStart: dateToDay(p.start_date),
      periodEnd: dateToDay(p.end_date),
      reason: p.reason,
      decidedBy: p.actor ? { id: p.actor, name: p.actor_name ?? '' } : null,
      decidedAt: (p.at ?? p.updated_at).toISOString(),
    };
  }

  async planOf(tx: Tx, ownerUserId: string, kind: PeriodKind, d: IsoDay): Promise<PlanWithPeriod | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id::text FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
        JOIN workflow_definitions wd ON wd.key = 'plan' AND wd.version = p.workflow_version
       WHERE p.owner_user_id = ${ownerUserId}::uuid AND p.kind = ${kind} AND p.deleted_at IS NULL
         AND pp.start_date <= ${d}::date AND pp.end_date >= ${d}::date
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(wd.definition -> 'states') s
                          WHERE s ->> 'code' = p.status AND s ->> 'category' = 'CANCELLED')
       ORDER BY p.created_at DESC LIMIT 1`;
    if (!rows[0]) return null;
    return (await this.withPeriods(tx, [rows[0].id]))[0] ?? null;
  }

  /**
   * Sync pull dataset `plans` (PHASE8_CONTRACT §3 / §11.7): my weekly and daily plans whose period ends no earlier
   * than 35 days ago, ordered by the later of the plan's and its items' last change. Record = the `/mobile/plans`
   * plan detail (items with source, state, visit link and origin); CANCELLED or deleted plans → tombstones.
   */
  async pullOwn(
    tx: Tx,
    auth: AuthContext,
    pos: { x: string; id: string } | null,
    take: number,
  ): Promise<
    {
      id: string;
      version: number;
      deleted: boolean;
      x: string;
      record?: Record<string, unknown>;
      cancellation?: PullChange['cancellation'];
    }[]
  > {
    const c = {
      ...(await this.store.ctx(tx, auth, PERM.planView)),
      visible: visibleAs('OWN', auth.userId),
    };
    const windowDays = intPolicy(await this.store.policyOf(tx, c.tenantId, null), 'syncPullWindowDays');
    // commit-ordered (review H6): position = the newest transaction that wrote the plan or one of its items
    const after = pos
      ? Prisma.sql`AND (x.x > ${pos.x}::bigint OR (x.x = ${pos.x}::bigint AND x.id > ${pos.id}::uuid))`
      : Prisma.empty;
    const rows = await tx.$queryRaw<{ id: string; x: string; version: number; cancelled: boolean; deleted: boolean }[]>`
      SELECT x.id::text, x.x::text AS x, x.version, x.cancelled, x.deleted FROM (
        SELECT p.id, p.version, GREATEST(p.sync_xid, COALESCE((SELECT max(i.sync_xid) FROM plan_items i WHERE i.plan_id = p.id),
                                                       p.sync_xid)) AS x,
               NOT p.live AND p.deleted_at IS NULL AS cancelled,
               p.deleted_at IS NOT NULL AS deleted
          FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
         WHERE p.owner_user_id = ${auth.userId}::uuid AND p.kind IN ('WEEK', 'DAY')
           AND pp.end_date >= ${c.today}::date - ${windowDays}::int) x
       WHERE x.x < pg_snapshot_xmin(pg_current_snapshot())::text::bigint ${after}
       ORDER BY x.x, x.id LIMIT ${take}`;
    const live = rows.filter((r) => !r.cancelled && !r.deleted).map((r) => r.id);
    const plans = await this.withPeriods(tx, live);
    const details = new Map((await this.detailsOf(tx, c, plans)).map((d) => [d.id, d]));
    const why = await this.cancellations(
      tx,
      auth.userId,
      rows.filter((r) => r.cancelled).map((r) => r.id),
    );
    return rows.map((r) => {
      const d = details.get(r.id);
      if (d)
        return {
          id: r.id,
          version: d.version,
          deleted: false,
          x: r.x,
          record: d as unknown as Record<string, unknown>,
        };
      const cancellation = why.get(r.id);
      return { id: r.id, version: r.version, deleted: true, x: r.x, ...(cancellation ? { cancellation } : {}) };
    });
  }

  /**
   * §11.9.7: why my cancelled / rejected plans left the pull (tombstone `cancellation`) — the state, the reason of
   * the last trail entry into it, the plan's day and, for WEEK_PLAN_COVERS, my weekly plan covering that day. Batched.
   */
  private async cancellations(
    tx: Tx,
    me: string,
    ids: string[],
  ): Promise<Map<string, NonNullable<PullChange['cancellation']>>> {
    if (!ids.length) return new Map();
    const rows = await tx.$queryRaw<
      { id: string; status: string; kind: string; date: string; reason: string | null; week: string | null }[]
    >`
      SELECT p.id::text, p.status, p.kind, pp.start_date::text AS date, t.reason,
             CASE WHEN t.reason = 'WEEK_PLAN_COVERS' THEN (
               SELECT w.id::text FROM plans w JOIN planning_periods wp ON wp.id = w.period_id
                WHERE w.owner_user_id = ${me}::uuid AND w.kind = 'WEEK' AND w.deleted_at IS NULL AND w.live
                  AND wp.start_date <= pp.start_date AND wp.end_date >= pp.start_date
                ORDER BY w.approved_at DESC NULLS LAST, w.created_at DESC LIMIT 1) END AS week
        FROM plans p JOIN planning_periods pp ON pp.id = p.period_id
        LEFT JOIN LATERAL (SELECT v.reason FROM plan_versions v WHERE v.plan_id = p.id
                            ORDER BY v.version DESC, v.created_at DESC LIMIT 1) t ON TRUE
       WHERE p.id = ANY(${ids}::uuid[]) AND p.owner_user_id = ${me}::uuid`;
    return new Map(
      rows.map((r) => [r.id, { status: r.status, reason: r.reason, kind: r.kind, date: r.date, weekPlanId: r.week }]),
    );
  }

  /** Plan details of many plans with batched reads (sync pull: no query per plan). */
  async detailsOf(tx: Tx, c: PlanCtx, plans: PlanWithPeriod[]) {
    if (!plans.length) return [];
    const ids = plans.map((p) => p.id);
    const [rows, items, versions, policies] = await Promise.all([
      this.rows(tx, c, plans),
      this.itemViews(tx, ids),
      tx.planVersion.findMany({ where: { planId: { in: ids } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      this.policyViews(tx, c.tenantId, plans),
    ]);
    const changes = (await this.changeRows(tx, { planIds: ids })) as { planId: string }[];
    const actorIds = [...new Set(versions.map((v) => v.actorUserId).filter((x): x is string => !!x))];
    const names = new Map(
      (await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })).map((u) => [
        u.id,
        u.name,
      ]),
    );
    const out = [];
    for (const [n, p] of plans.entries()) {
      const { spec } = await this.store.spec(tx, c.tenantId, p.workflowVersion);
      const lock = this.store.lockState(c, p, spec);
      out.push({
        ...rows[n]!,
        notes: p.notes,
        customData: (p.customData ?? {}) as Record<string, unknown>,
        items: items.filter((i) => i.planId === p.id),
        actions: [] as { action: string; to: string; labels: Record<string, string>; reasonRequired: boolean }[],
        editable: lock.editable,
        policy: policies.get(p.id)!,
        changeRequests: changes.filter((x) => x.planId === p.id),
        versions: versions.filter((v) => v.planId === p.id).map((r) => this.versionEntry(r, names)),
      });
    }
    return out;
  }

  periodBoundsFor(c: PlanCtx, kind: PeriodKind, d: IsoDay) {
    return periodBounds(kind, d, c.settings.weekStart);
  }

  periodView = periodView;
}
