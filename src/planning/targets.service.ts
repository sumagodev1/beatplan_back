import { seesAll, type Visible } from '../rbac/scope.service.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  AchievementQuery,
  MobileTargetsQuery,
  TargetAllocateRequest,
  TargetCreateRequest,
  TargetsQuery,
  TargetTransitionRequest,
  TargetUpdateRequest,
} from '../contracts/planning.js';
import {
  type ApprovalRequest,
  Prisma,
  type PlanningPeriod,
  type Target,
  type TargetAllocation,
} from '../generated/prisma/client.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import { readMeta } from '../insights/kpi/definitions.js';
import { targetUnit, unitSources } from '../insights/kpi/target-unit.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { TargetSum } from './target-sums.js';
import { withoutNestedLoops } from '../prisma/without-nested-loops.js';
import { PERM } from '../rbac/permission-keys.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { KpiEngine, type KpiDef, type Measures, type Subject, subjectKey } from './kpi-engine.js';
import { periodBounds, periodLabel, type PeriodKind } from './period-math.js';
import { PeriodsService } from './periods.service.js';
import { type PlanCtx, PlanStore, versionConflict } from './plan-store.js';
import { type MasterEntry, masterValues } from './planning-masters.js';
import { PlanningMaintenanceJob, STEP_ORDER } from './planning-job.js';
import { type FigureCaller, type TargetAnswer, TargetFigures, type TargetFigure } from './target-figures.js';
import type { FigureContext } from '../insights/kpi/figures.service.js';
import { achievementOf, cascadeIssues, type ChildIn } from './target-rules.js';
import {
  inForce,
  stateOf,
  TARGET_WORKFLOW_KEY,
  targetValuesSql,
  targetWorkflow,
  transitionOf,
  userActions,
} from './target-workflow.js';

type In<T extends z.ZodType> = z.output<T>;
type TypeInfo = {
  code: string;
  labels: Record<string, string>;
  unit: string;
  aggregation: string;
  kpiKey: string | null;
};
type TargetWithPeriod = Target & { period: PlanningPeriod };

const num = (d: Prisma.Decimal | number | null | undefined): number => (d == null ? 0 : Number(d));
const targetNotFound = () => new AppError('NOT_FOUND', 'Target not found');

/**
 * Targets (PHASE8_CONTRACT §4 / §11.3): one target per period (MONTH / WEEK), reporting-tree node and target type
 * (master `target_type`, metadata unit / aggregation / kpiKey), cascaded down the reporting tree by allocations (child
 * nodes, or people placed at the node). SUM types: children ≤ parent (409 EXCEEDS_PARENT); PERCENT ≤ 100. Every change
 * is versioned, kept in append-only target_history, audited and published to the outbox. Publishing goes through the
 * approval engine when a rule on entity `target`, action `publish`, matches. Achievement = Target / Planned / Actual /
 * Gap / % from the KPI engine.
 */
@Injectable()
export class TargetsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly periods: PeriodsService,
    private readonly kpi: KpiEngine,
    private readonly approvals: ApprovalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly job: PlanningMaintenanceJob,
    private readonly figures: TargetFigures,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'kpi',
      order: STEP_ORDER.kpi,
      // KPI snapshots need both planning and targets (SEC8-L5)
      modules: ['beat_planning', 'targets'],
      run: async (tx, _t, day) => ({ kpiSubjects: await this.recomputeIn(tx, day) }),
    });
    this.approvals.registerCore('target', {
      decided: (tx, req, outcome, actor, comment) => this.approvalDecided(tx, req, outcome, actor, comment),
    });
  }

  // ───────────────────────────── helpers ─────────────────────────────

  async types(tx: Tx): Promise<Map<string, TypeInfo>> {
    const m = await masterValues(tx, 'target_type');
    const keyOf = (v: MasterEntry) => (typeof v.metadata.kpiKey === 'string' ? v.metadata.kpiKey : null);
    const kpis = await unitSources(
      tx,
      [...m.values()].map(keyOf).filter((k): k is string => !!k),
    );
    return new Map(
      [...m.values()].map((v) => {
        const kpiKey = keyOf(v);
        return [
          v.code,
          {
            code: v.code,
            labels: v.labels,
            // P11-B191: the KPI's unit when its number is certainly in it (km, minutes, percent), else the typed text
            unit: targetUnit(v.metadata.unit, kpiKey ? kpis.get(kpiKey) : undefined, 'COUNT'),
            aggregation: v.metadata.aggregation === 'AVG' ? 'AVG' : 'SUM',
            kpiKey,
          },
        ];
      }),
    );
  }

  /** The keys of the figures that `reportItems` shows for these types (null = all), whoever holds them (§6.6). */
  async reportKeys(tx: Tx, c: FigureContext, typeCodes: readonly string[] | null): Promise<string[]> {
    const types = [...(await this.types(tx)).values()].filter((t) => !typeCodes || typeCodes.includes(t.code));
    return this.figures.keysOf(c, types);
  }

  private typeOf(types: Map<string, TypeInfo>, code: string): TypeInfo {
    return types.get(code) ?? { code, labels: { en: code }, unit: 'COUNT', aggregation: 'SUM', kpiKey: null };
  }

  /** SQL "target `alias` is visible": its node, or one of its allocations' nodes / people, is in my scope. */
  private targetSql(c: PlanCtx, alias = 't'): Prisma.Sql {
    if (seesAll(c.visible)) return Prisma.sql`TRUE`;
    const a = Prisma.raw(alias);
    return this.store.scope.perGrant(
      c.visible,
      (one) => Prisma.sql`(${this.store.scope.nodeSql(one, REPORTING_TREE, Prisma.sql`${a}.node_id`)}
      OR EXISTS (SELECT 1 FROM target_allocations x WHERE x.target_id = ${a}.id AND x.deleted_at IS NULL
                   AND ${this.shareSql(one)}))`,
    );
  }

  /** SQL "allocation `x` is visible": its node or its person. */
  private shareSql(v: Visible): Prisma.Sql {
    return this.store.scope.perGrant(
      v,
      (
        one,
      ) => Prisma.sql`((x.node_id IS NOT NULL AND ${this.store.scope.nodeSql(one, REPORTING_TREE, Prisma.sql`x.node_id`)})
                     OR (x.user_id IS NOT NULL AND ${this.store.scope.sql(one, Prisma.sql`x.user_id`)}))`,
    );
  }

  /**
   * P11-C61: the target in force of a closed period never changes — its period row read under a share lock, so a week
   * closure running now is waited for (it sets the status in its transaction).
   */
  private async periodClosed(tx: Tx, periodId: string): Promise<boolean> {
    const [p] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM planning_periods WHERE id = ${periodId}::uuid FOR SHARE`;
    return p?.status === 'CLOSED';
  }

  private async load(tx: Tx, c: PlanCtx, id: string, lock = false): Promise<TargetWithPeriod> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT t.id::text FROM targets t WHERE t.id = ${id}::uuid AND t.deleted_at IS NULL AND ${this.targetSql(c)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!row) throw targetNotFound();
    const t = await tx.target.findUniqueOrThrow({ where: { id } });
    return { ...t, period: await tx.planningPeriod.findUniqueOrThrow({ where: { id: t.periodId } }) };
  }

  private async nodeVisible(c: PlanCtx, tx: Tx, nodeId: string): Promise<boolean> {
    if (seesAll(c.visible)) return true;
    const [r] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${this.store.scope.nodeSql(c.visible, REPORTING_TREE, Prisma.sql`${nodeId}::uuid`)} AS ok`;
    return !!r?.ok;
  }

  private async history(
    tx: Tx,
    c: { tenantId: string; actorId: string | null },
    t: Target,
    action: string,
    before: unknown,
    after: unknown,
    reason: string | null,
    allocationId: string | null = null,
  ) {
    await tx.targetHistory.create({
      data: {
        tenantId: c.tenantId,
        targetId: t.id,
        allocationId,
        action,
        before: before == null ? Prisma.JsonNull : (before as Prisma.InputJsonValue),
        after: after == null ? Prisma.JsonNull : (after as Prisma.InputJsonValue),
        reason,
        actorUserId: c.actorId,
      },
    });
    await this.audit.record(tx, {
      tenantId: c.tenantId,
      actorUserId: c.actorId,
      action: `target.${action.toLowerCase()}`,
      entity: 'target',
      entityId: t.id,
      before: before ?? undefined,
      after: after ?? undefined,
    });
    await this.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'target',
      aggregateId: t.id,
      eventType: `target.${action.toLowerCase()}`,
      payload: { targetId: t.id, periodId: t.periodId, typeCode: t.typeCode, status: t.status, allocationId },
    });
  }

  private async bump(
    tx: Tx,
    t: Target,
    expected: number,
    data: Prisma.TargetUncheckedUpdateInput = {},
  ): Promise<Target> {
    const r = await tx.target.updateMany({
      where: { id: t.id, version: expected },
      data: { ...data, version: { increment: 1 }, updatedAt: new Date() },
    });
    if (!r.count) throw versionConflict(t.version, 'target');
    return tx.target.findUniqueOrThrow({ where: { id: t.id } });
  }

  // ───────────────────────────── views ─────────────────────────────

  private async rows(tx: Tx, list: TargetWithPeriod[]) {
    if (!list.length) return [];
    const types = await this.types(tx);
    const wfs = new Map<number, Awaited<ReturnType<typeof targetWorkflow>>>();
    for (const v of new Set(list.map((t) => t.workflowVersion))) wfs.set(v, await targetWorkflow(tx, v));
    const nodes = await tx.hierarchyNode.findMany({
      where: { id: { in: [...new Set(list.map((t) => t.nodeId))] } },
      select: { id: true, name: true },
    });
    const nn = new Map(nodes.map((n) => [n.id, n.name]));
    const sums = await tx.$queryRaw<{ target_id: string; s: Prisma.Decimal }[]>`
      SELECT target_id::text, sum(value) AS s FROM target_allocations
       WHERE target_id = ANY(${list.map((t) => t.id)}::uuid[]) AND deleted_at IS NULL AND parent_allocation_id IS NULL
       GROUP BY target_id`;
    const sm = new Map(sums.map((r) => [r.target_id, num(r.s)]));
    return list.map((t) => {
      const type = this.typeOf(types, t.typeCode);
      const allocated = sm.get(t.id) ?? 0;
      const start = dateToDay(t.period.startDate);
      return {
        id: t.id,
        periodId: t.periodId,
        periodKind: t.period.kind,
        periodStart: start,
        periodEnd: dateToDay(t.period.endDate),
        periodLabel: periodLabel(t.period.kind as PeriodKind, start),
        nodeId: t.nodeId,
        nodeName: nn.get(t.nodeId) ?? null,
        typeCode: t.typeCode,
        type,
        value: num(t.value),
        allocated,
        remaining: type.aggregation === 'SUM' ? Math.round((num(t.value) - allocated) * 100) / 100 : null,
        status: t.status,
        // statuses are the `target` workflow (§11.9): labels, category and the actions from this state
        statusLabels: stateOf(wfs.get(t.workflowVersion)!, t.status)?.labels ?? {},
        statusCategory: stateOf(wfs.get(t.workflowVersion)!, t.status)?.category ?? 'OPEN',
        actions: t.approvalRequestId
          ? []
          : userActions(wfs.get(t.workflowVersion)!, t.status).map((x) => ({
              action: x.action,
              to: x.to,
              labels: x.labels ?? {},
            })),
        notes: t.notes,
        approvalRequestId: t.approvalRequestId,
        publishedAt: t.publishedAt?.toISOString() ?? null,
        version: t.version,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
      };
    });
  }

  private async allocationViews(tx: Tx, c: PlanCtx, t: Target, type: TypeInfo) {
    const all = await tx.targetAllocation.findMany({
      where: { targetId: t.id, deletedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    let visible = all;
    if (!seesAll(c.visible) && all.length) {
      const ok = await tx.$queryRaw<{ id: string }[]>`
        SELECT x.id::text FROM target_allocations x WHERE x.id = ANY(${all.map((a) => a.id)}::uuid[])
           AND ${this.shareSql(c.visible)}`;
      const set = new Set(ok.map((r) => r.id));
      visible = all.filter((a) => set.has(a.id));
    }
    const nodes = await tx.$queryRaw<{ id: string; name: string; level: string | null }[]>`
      SELECT n.id::text, n.name, l.key AS level FROM hierarchy_nodes n LEFT JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE n.id = ANY(${visible.map((a) => a.nodeId).filter((x): x is string => !!x)}::uuid[])`;
    const users = await tx.user.findMany({
      where: { id: { in: visible.map((a) => a.userId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const nm = new Map(nodes.map((n) => [n.id, n]));
    const um = new Map(users.map((u) => [u.id, u.name]));
    const childSum = new Map<string, { s: number; n: number }>();
    for (const a of all)
      if (a.parentAllocationId) {
        const e = childSum.get(a.parentAllocationId) ?? { s: 0, n: 0 };
        childSum.set(a.parentAllocationId, { s: e.s + num(a.value), n: e.n + 1 });
      }
    return visible.map((a) => {
      const cs = childSum.get(a.id) ?? { s: 0, n: 0 };
      return {
        id: a.id,
        parentAllocationId: a.parentAllocationId,
        nodeId: a.nodeId,
        nodeName: a.nodeId ? (nm.get(a.nodeId)?.name ?? null) : null,
        levelKey: a.nodeId ? (nm.get(a.nodeId)?.level ?? null) : null,
        userId: a.userId,
        userName: a.userId ? (um.get(a.userId) ?? null) : null,
        value: num(a.value),
        remaining: type.aggregation === 'SUM' && a.nodeId ? Math.round((num(a.value) - cs.s) * 100) / 100 : null,
        childCount: cs.n,
        version: a.version,
        updatedAt: a.updatedAt.toISOString(),
      };
    });
  }

  /**
   * The target with its tree; its achievement is read after the transaction (`withAchievement`): the figures answer from
   * one committed state of their own (FiguresService.answer), so a change of this request is in it.
   */
  private async detailOf(tx: Tx, c: PlanCtx, t: TargetWithPeriod) {
    const [row] = await this.rows(tx, [t]);
    const types = await this.types(tx);
    const type = this.typeOf(types, t.typeCode);
    const share = await this.shareOf(tx, c, t, type);
    const allocations = await this.allocationViews(tx, c, t, type);
    const nodeId = share?.nodeId ?? t.nodeId;
    return {
      view: {
        ...this.asShare(row!, share),
        allocations,
        myShare: share,
        allocatable: await this.allocatableOf(tx, c, nodeId, share?.allocationId ?? null, allocations),
      },
      ask: {
        subject: { kind: 'NODE' as const, id: nodeId },
        period: t.period,
        typeCode: t.typeCode,
        type,
        value: share ? share.value : num(t.value),
        // in force: the figures' target of the node (P11-C61); else this target's value against the node's actual
        draft: !inForce(await targetWorkflow(tx, t.workflowVersion), t.status),
        commits: await this.commitsOf(tx, { kind: 'NODE', id: nodeId }, t.period),
      },
    };
  }

  private async withAchievement(caller: FigureCaller, d: Awaited<ReturnType<TargetsService['detailOf']>>) {
    const { ask } = d;
    const [achievement] = await this.itemsOf(
      caller,
      ask.subject,
      ask.period,
      [{ typeCode: ask.typeCode, value: ask.value, draft: ask.draft }],
      new Map([[ask.typeCode, ask.type]]),
      ask.commits,
    );
    return { ...d.view, achievement: achievement! };
  }

  /**
   * The answer of a write (create, update, allocate, transition): the saved target with its achievement. The write has
   * committed; when the caller may not read the figures (target.record.edit without target.record.view, or a node out
   * of the scope of the figures) the answer is the saved target with an empty achievement, reason NOT_OPEN (P11-C81), never
   * an error.
   */
  private async saved(caller: FigureCaller, d: Awaited<ReturnType<TargetsService['detailOf']>>) {
    try {
      return await this.withAchievement(caller, d);
    } catch (e) {
      if (!(e instanceof AppError) || (e.status !== 403 && e.status !== 404)) throw e;
      const { ask } = d;
      return {
        ...d.view,
        achievement: {
          typeCode: ask.typeCode,
          type: ask.type,
          target: ask.value,
          planned: null,
          actual: null,
          gap: null,
          achievementPct: null,
          reason: 'NOT_OPEN' as const,
        },
      };
    }
  }

  /**
   * UI review H2 (§11.9): a caller below the target's node sees the target anchored on their own share — the
   * allocation to their reporting node — never the parent / root values. null = the caller sees the whole target
   * (organization scope, or placed on the target's node).
   */
  private async shareOf(tx: Tx, c: PlanCtx, t: Target, type: TypeInfo) {
    if (seesAll(c.visible)) return null;
    const mine = await tx.$queryRaw<{ node_id: string }[]>`
      SELECT a.node_id::text FROM node_user_assignments a
       WHERE a.user_id = ${c.actorId}::uuid AND a.tree_key = ${REPORTING_TREE}
         AND a.effective_to IS DISTINCT FROM a.effective_from - 1
         AND a.effective_from <= ${c.today}::date AND (a.effective_to IS NULL OR a.effective_to >= ${c.today}::date)`;
    const nodes = mine.map((m) => m.node_id);
    if (nodes.includes(t.nodeId)) return null;
    const [a] = await tx.$queryRaw<{ id: string; node_id: string; value: Prisma.Decimal; name: string }[]>`
      SELECT x.id::text, x.node_id::text, x.value, n.name FROM target_allocations x
        JOIN hierarchy_nodes n ON n.id = x.node_id
        LEFT JOIN hierarchy_closure hc ON hc.descendant_id = x.node_id AND hc.ancestor_id = ${t.nodeId}::uuid
       WHERE x.target_id = ${t.id}::uuid AND x.deleted_at IS NULL AND x.node_id = ANY(${nodes}::uuid[])
       ORDER BY hc.depth NULLS LAST, x.created_at LIMIT 1`;
    if (!a)
      return { allocationId: null, nodeId: nodes[0] ?? t.nodeId, nodeName: null, value: 0, allocated: 0, remaining: 0 };
    const [k] = await tx.$queryRaw<{ s: Prisma.Decimal | null }[]>`
      SELECT sum(value) AS s FROM target_allocations WHERE parent_allocation_id = ${a.id}::uuid AND deleted_at IS NULL`;
    const value = num(a.value);
    const allocated = num(k?.s ?? 0);
    return {
      allocationId: a.id,
      nodeId: a.node_id,
      nodeName: a.name,
      value,
      allocated,
      remaining: type.aggregation === 'SUM' ? Math.round((value - allocated) * 100) / 100 : 0,
    };
  }

  private asShare<R extends { value: number; allocated: number; remaining: number | null }>(
    row: R,
    share: { value: number; allocated: number; remaining: number } | null,
  ): R & { viewerScope: 'TARGET' | 'SHARE' } {
    if (!share) return { ...row, viewerScope: 'TARGET' };
    return {
      ...row,
      value: share.value,
      allocated: share.allocated,
      remaining: row.remaining == null ? null : share.remaining,
      viewerScope: 'SHARE',
    };
  }

  /** Child nodes and people directly on `nodeId` (in my scope) the share can be split to, with what they hold now. */
  private async allocatableOf(
    tx: Tx,
    c: PlanCtx,
    nodeId: string,
    parentAllocationId: string | null,
    allocations: {
      id: string;
      parentAllocationId: string | null;
      nodeId: string | null;
      userId: string | null;
      value: number;
    }[],
  ) {
    const kids = allocations.filter((a) => a.parentAllocationId === parentAllocationId);
    const nodes = await tx.$queryRaw<{ id: string; name: string; level: string | null }[]>`
      SELECT n.id::text, n.name, l.key AS level FROM hierarchy_nodes n LEFT JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE n.parent_id = ${nodeId}::uuid AND n.deleted_at IS NULL
         AND ${this.store.scope.nodeSql(c.visible, REPORTING_TREE, Prisma.sql`n.id`)}
       ORDER BY n.name`;
    const people = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT u.id::text, u.full_name AS name FROM node_user_assignments a JOIN users u ON u.id = a.user_id
       WHERE a.node_id = ${nodeId}::uuid AND a.tree_key = ${REPORTING_TREE} AND a.is_primary
         AND u.status = 'ACTIVE' AND u.id <> ${c.actorId}::uuid
         AND a.effective_to IS DISTINCT FROM a.effective_from - 1
         AND a.effective_from <= ${c.today}::date AND (a.effective_to IS NULL OR a.effective_to >= ${c.today}::date)
         AND ${this.store.scope.sql(c.visible, Prisma.sql`u.id`)}
       ORDER BY u.full_name`;
    return [
      ...nodes.map((n) => {
        const a = kids.find((k) => k.nodeId === n.id);
        return {
          kind: 'NODE' as const,
          nodeId: n.id,
          userId: null,
          name: n.name,
          levelKey: n.level,
          allocationId: a?.id ?? null,
          value: a?.value ?? null,
        };
      }),
      ...people.map((p) => {
        const a = kids.find((k) => k.userId === p.id);
        return {
          kind: 'USER' as const,
          nodeId: null,
          userId: p.id,
          name: p.name,
          levelKey: null,
          allocationId: a?.id ?? null,
          value: a?.value ?? null,
        };
      }),
    ];
  }

  // ───────────────────────────── reads ─────────────────────────────

  async list(auth: AuthContext, q: In<typeof TargetsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetView);
      const conds = [Prisma.sql`t.deleted_at IS NULL`, this.targetSql(c)];
      if (q.periodId) conds.push(Prisma.sql`t.period_id = ${q.periodId}::uuid`);
      if (q.periodKind) conds.push(Prisma.sql`pp.kind = ${q.periodKind}`);
      if (q.date) conds.push(Prisma.sql`pp.start_date <= ${q.date}::date AND pp.end_date >= ${q.date}::date`);
      if (q.nodeId) conds.push(Prisma.sql`t.node_id = ${q.nodeId}::uuid`);
      if (q.typeCode) conds.push(Prisma.sql`t.type_code = ${q.typeCode}`);
      if (q.status) conds.push(Prisma.sql`t.status = ${q.status}`);
      const where = Prisma.join(conds, ' AND ');
      const [n] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM targets t JOIN planning_periods pp ON pp.id = t.period_id WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id::text FROM targets t JOIN planning_periods pp ON pp.id = t.period_id WHERE ${where}
         ORDER BY pp.start_date DESC, t.type_code, t.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const list = await tx.target.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
      const periods = await tx.planningPeriod.findMany({
        where: { id: { in: [...new Set(list.map((t) => t.periodId))] } },
      });
      const pm = new Map(periods.map((p) => [p.id, p]));
      const by = new Map(list.map((t) => [t.id, { ...t, period: pm.get(t.periodId)! }]));
      const rows = await this.rows(
        tx,
        ids.map((r) => by.get(r.id)!),
      );
      const types = await this.types(tx);
      const items = [];
      for (const [i, r] of rows.entries()) {
        const t = by.get(ids[i]!.id)!;
        items.push(this.asShare(r, await this.shareOf(tx, c, t, this.typeOf(types, t.typeCode))));
      }
      return { items, total: Number(n?.n ?? 0) };
    });
  }

  async detail(caller: FigureCaller, id: string) {
    const { auth } = caller;
    const d = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetView);
      return this.detailOf(tx, c, await this.load(tx, c, id));
    });
    return this.withAchievement(caller, d);
  }

  async historyList(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetView);
      const t = await this.load(tx, c, id);
      // SEC8-L2: below the target's node, only history of the target itself (status) and of allocations I can see
      const share = await this.shareOf(tx, c, t, this.typeOf(await this.types(tx), t.typeCode));
      const visibleAllocs = share
        ? (await this.allocationViews(tx, c, t, this.typeOf(await this.types(tx), t.typeCode))).map((a) => a.id)
        : null;
      const rows = (
        await tx.targetHistory.findMany({
          where: { targetId: t.id },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 500,
        })
      ).filter(
        (r) =>
          !visibleAllocs || (r.allocationId ? visibleAllocs.includes(r.allocationId) : !/VALUE|ALLOCAT/.test(r.action)),
      );
      const users = await tx.user.findMany({
        where: { id: { in: rows.map((r) => r.actorUserId).filter((x): x is string => !!x) } },
        select: { id: true, name: true },
      });
      const un = new Map(users.map((u) => [u.id, u.name]));
      return rows.map((r) => ({
        id: r.id,
        action: r.action,
        allocationId: r.allocationId,
        before: r.before ?? null,
        after: r.after ?? null,
        reason: r.reason,
        actorUserId: r.actorUserId,
        actorName: r.actorUserId ? (un.get(r.actorUserId) ?? null) : null,
        at: r.createdAt.toISOString(),
      }));
    });
  }

  // ───────────────────────────── writes ─────────────────────────────

  async create(caller: FigureCaller, input: In<typeof TargetCreateRequest>) {
    const { auth } = caller;
    const d = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetEdit);
      const types = await this.types(tx);
      if (!types.has(input.typeCode))
        throw invalid('Unknown target type', [
          { path: 'typeCode', code: 'NOT_IN_LIST', params: { list: 'target_type' } },
        ]);
      const type = this.typeOf(types, input.typeCode);
      if (type.unit === 'PERCENT' && input.value > 100)
        throw invalid('A percentage target is at most 100', [
          { path: 'value', code: 'OUT_OF_RANGE', params: { max: 100 } },
        ]);
      let period: PlanningPeriod;
      if (input.periodId) {
        const p = await tx.planningPeriod.findUnique({ where: { id: input.periodId } });
        if (!p || p.kind !== input.periodKind) throw new AppError('NOT_FOUND', 'Period not found');
        period = p;
      } else period = await this.periods.ensure(tx, c.tenantId, input.periodKind, input.date ?? c.today);
      if (period.status === 'CLOSED' || (await this.periodClosed(tx, period.id)))
        throw new AppError('CONFLICT', 'The period is closed', { reason: 'PERIOD_CLOSED', periodId: period.id });
      let nodeId = input.nodeId;
      if (!nodeId) {
        const [root] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM hierarchy_nodes WHERE tree_key = ${REPORTING_TREE} AND parent_id IS NULL AND deleted_at IS NULL
           ORDER BY created_at, id LIMIT 1`;
        if (!root) throw invalid('The reporting tree has no root', [{ path: 'nodeId', code: 'REQUIRED' }]);
        nodeId = root.id;
      }
      const node = await tx.hierarchyNode.findFirst({
        where: { id: nodeId, treeKey: REPORTING_TREE, deletedAt: null },
      });
      if (!node || !(await this.nodeVisible(c, tx, nodeId))) throw new AppError('NOT_FOUND', 'Node not found');
      if ((await this.store.notResponsible(tx, [nodeId], 'targetResponsibility')).size)
        throw invalid('Targets are not set at this level', [
          { path: 'nodeId', code: 'LEVEL_NOT_RESPONSIBLE', params: { responsibility: 'targetResponsibility' } },
        ]);
      const dup = await tx.target.findFirst({
        where: { periodId: period.id, nodeId, typeCode: input.typeCode, deletedAt: null },
        select: { id: true },
      });
      if (dup)
        throw new AppError('DUPLICATE', 'This node already has a target of this type for the period', {
          existingId: dup.id,
        });
      const t = await tx.target.create({
        data: {
          tenantId: c.tenantId,
          periodId: period.id,
          nodeId,
          typeCode: input.typeCode,
          value: input.value,
          notes: input.notes ?? null,
          createdBy: c.actorId,
          updatedBy: c.actorId,
        },
      });
      await this.history(tx, c, t, 'CREATED', null, { value: input.value, typeCode: t.typeCode, nodeId }, null);
      return this.detailOf(tx, c, { ...t, period });
    });
    return this.saved(caller, d);
  }

  async update(caller: FigureCaller, id: string, input: In<typeof TargetUpdateRequest>) {
    const { auth } = caller;
    const d = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetEdit);
      const t = await this.load(tx, c, id, true);
      if (t.version !== input.version) throw versionConflict(t.version, 'target');
      if (!(await this.nodeVisible(c, tx, t.nodeId))) throw targetNotFound();
      if (t.approvalRequestId)
        throw new AppError('CONFLICT', 'The target is waiting for approval', {
          reason: 'APPROVAL_PENDING',
          approvalRequestId: t.approvalRequestId,
        });
      // P11-C61: a new value in a closed period would change the target the closure froze against (notes stay possible)
      if (input.value !== undefined && input.value !== num(t.value) && (await this.periodClosed(tx, t.periodId)))
        throw new AppError('CONFLICT', 'The period is closed', { reason: 'PERIOD_CLOSED', periodId: t.periodId });
      // SEC8-M5: the value of a target in force is changed only through unpublish → edit → publish (approval again)
      if (
        input.value !== undefined &&
        input.value !== num(t.value) &&
        inForce(await targetWorkflow(tx, t.workflowVersion), t.status)
      )
        throw new AppError('CONFLICT', 'A published target cannot change its value; unpublish it first', {
          reason: 'TARGET_PUBLISHED',
        });
      const type = this.typeOf(await this.types(tx), t.typeCode);
      if (input.value !== undefined) {
        const kids = await tx.targetAllocation.findMany({
          where: { targetId: t.id, parentAllocationId: null, deletedAt: null },
          select: { value: true },
        });
        const issues = cascadeIssues(
          type.aggregation as 'SUM',
          type.unit,
          input.value,
          kids.map((k, i) => ({ key: String(i), value: num(k.value), ownAllocated: 0 })),
        );
        // only a new value: a draft above 100 from before P11-B191 (a type typed otherwise on a percentage KPI) keeps
        // saving its note, which the web sends with the value unchanged
        if (type.unit === 'PERCENT' && input.value > 100 && input.value !== num(t.value))
          throw invalid('A percentage target is at most 100', [
            { path: 'value', code: 'OUT_OF_RANGE', params: { max: 100 } },
          ]);
        const ex = issues.find((i) => i.code === 'EXCEEDS_PARENT');
        if (ex)
          throw new AppError('EXCEEDS_PARENT', 'The target is below what is already allocated', {
            reason: 'BELOW_ALLOCATED',
            ...ex,
          });
      }
      const saved = await this.bump(tx, t, input.version, {
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        updatedBy: c.actorId,
      });
      await this.history(
        tx,
        c,
        saved,
        'VALUE_CHANGED',
        { value: num(t.value), notes: t.notes },
        { value: num(saved.value), notes: saved.notes },
        input.reason,
      );
      return this.detailOf(tx, c, { ...saved, period: t.period });
    });
    return this.saved(caller, d);
  }

  /** Replaces the children of one parent (target or allocation) in one step, validating the cascade. */
  async allocate(caller: FigureCaller, id: string, input: In<typeof TargetAllocateRequest>) {
    const { auth } = caller;
    const d = await this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.targetAllocate);
        const t = await this.load(tx, c, id, true);
        if (t.version !== input.version) throw versionConflict(t.version, 'target');
        if (t.approvalRequestId)
          throw new AppError('CONFLICT', 'The target is waiting for approval', {
            reason: 'APPROVAL_PENDING',
            approvalRequestId: t.approvalRequestId,
          });
        if (t.period.status === 'CLOSED' || (await this.periodClosed(tx, t.periodId)))
          throw new AppError('CONFLICT', 'The period is closed', { reason: 'PERIOD_CLOSED', periodId: t.periodId });
        const type = this.typeOf(await this.types(tx), t.typeCode);
        let parentNode: string;
        let parentValue: number;
        let parent: TargetAllocation | null = null;
        if (input.parentAllocationId) {
          parent = await tx.targetAllocation.findFirst({
            where: { id: input.parentAllocationId, targetId: t.id, deletedAt: null },
          });
          if (!parent) throw new AppError('NOT_FOUND', 'Allocation not found');
          if (!parent.nodeId)
            throw invalid('A person’s share cannot be split further', [{ path: 'parentAllocationId', code: 'LEAF' }]);
          parentNode = parent.nodeId;
          parentValue = num(parent.value);
        } else {
          parentNode = t.nodeId;
          parentValue = num(t.value);
        }
        // the parent's node must be in my scope (a manager splits what was allocated to their own node)
        if (!(await this.nodeVisible(c, tx, parentNode))) throw new AppError('NOT_FOUND', 'Allocation not found');
        const from = dateToDay(t.period.startDate);
        const to = dateToDay(t.period.endDate);
        const issues: { path: string; code: string; params?: Record<string, unknown> }[] = [];
        const childNodes = new Set(
          (
            await tx.hierarchyNode.findMany({
              where: { parentId: parentNode, treeKey: REPORTING_TREE, deletedAt: null },
              select: { id: true },
            })
          ).map((n) => n.id),
        );
        const placed = new Set(
          (
            await tx.$queryRaw<{ user_id: string }[]>`
              SELECT DISTINCT a.user_id::text FROM node_user_assignments a
               WHERE a.node_id = ${parentNode}::uuid AND a.tree_key = ${REPORTING_TREE} AND a.is_primary
                 AND a.effective_to IS DISTINCT FROM a.effective_from - 1
                 AND a.effective_from <= ${to}::date AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)`
          ).map((r) => r.user_id),
        );
        const offLevel = await this.store.notResponsible(
          tx,
          input.allocations.map((a) => a.nodeId).filter((x): x is string => !!x),
          'targetResponsibility',
        );
        input.allocations.forEach((a, i) => {
          if (a.nodeId && offLevel.has(a.nodeId))
            issues.push({
              path: `allocations.${i}.nodeId`,
              code: 'LEVEL_NOT_RESPONSIBLE',
              params: { responsibility: 'targetResponsibility' },
            });
          if (a.nodeId && !childNodes.has(a.nodeId))
            issues.push({ path: `allocations.${i}.nodeId`, code: 'NOT_CHILD', params: { parentNodeId: parentNode } });
          if (a.userId && !placed.has(a.userId))
            issues.push({ path: `allocations.${i}.userId`, code: 'NOT_PLACED', params: { nodeId: parentNode } });
        });
        if (issues.length) throw invalid('Some allocations are invalid', issues);
        const existing = await tx.targetAllocation.findMany({
          where: { targetId: t.id, parentAllocationId: parent?.id ?? null, deletedAt: null },
        });
        const keyOf = (a: { nodeId?: string | null; userId?: string | null }) =>
          a.nodeId ? `n:${a.nodeId}` : `u:${a.userId}`;
        const byKey = new Map(existing.map((e) => [keyOf(e), e]));
        const ownSums = new Map<string, number>();
        if (existing.length) {
          const rows = await tx.$queryRaw<{ p: string; s: Prisma.Decimal }[]>`
            SELECT parent_allocation_id::text AS p, sum(value) AS s FROM target_allocations
             WHERE parent_allocation_id = ANY(${existing.map((e) => e.id)}::uuid[]) AND deleted_at IS NULL
             GROUP BY parent_allocation_id`;
          for (const r of rows) ownSums.set(r.p, num(r.s));
        }
        const children: ChildIn[] = input.allocations.map((a) => {
          const e = byKey.get(keyOf(a));
          return { key: keyOf(a), value: a.value, ownAllocated: e ? (ownSums.get(e.id) ?? 0) : 0 };
        });
        const cascade = cascadeIssues(type.aggregation as 'SUM', type.unit, parentValue, children);
        const fieldIssues = cascade
          .filter((x) => x.code !== 'EXCEEDS_PARENT')
          .map((x) => {
            const i = children.findIndex((ch) => 'key' in x && ch.key === x.key);
            return { path: `allocations.${i}.value`, code: x.code, params: x };
          });
        const ex = cascade.find((x) => x.code === 'EXCEEDS_PARENT');
        if (ex)
          throw new AppError('EXCEEDS_PARENT', 'The allocations add up to more than the parent', {
            ...ex,
            parentAllocationId: parent?.id ?? null,
            nodeId: parentNode,
          });
        if (fieldIssues.length) throw invalid('Some allocations are invalid', fieldIssues);
        // removed children must not have allocations of their own
        const keep = new Set(children.map((ch) => ch.key));
        const removed = existing.filter((e) => !keep.has(keyOf(e)));
        const blocked = removed.filter((e) => (ownSums.get(e.id) ?? 0) > 0);
        if (blocked.length)
          throw new AppError('CONFLICT', 'Remove the allocations below first', {
            reason: 'HAS_ALLOCATIONS',
            allocationIds: blocked.map((b) => b.id),
          });
        const now = new Date();
        for (const e of removed) {
          await tx.targetAllocation.update({
            where: { id: e.id },
            data: { deletedAt: now, version: { increment: 1 }, updatedBy: c.actorId },
          });
          await this.history(
            tx,
            c,
            t,
            'ALLOCATION_REMOVED',
            { subject: keyOf(e), value: num(e.value) },
            null,
            input.reason ?? null,
            e.id,
          );
        }
        for (const a of input.allocations) {
          const e = byKey.get(keyOf(a));
          if (e && num(e.value) === a.value) continue;
          if (e) {
            await tx.targetAllocation.update({
              where: { id: e.id },
              data: { value: a.value, version: { increment: 1 }, updatedBy: c.actorId, updatedAt: now },
            });
            await this.history(
              tx,
              c,
              t,
              'ALLOCATION_CHANGED',
              { subject: keyOf(e), value: num(e.value) },
              { subject: keyOf(e), value: a.value },
              input.reason ?? null,
              e.id,
            );
          } else {
            const created = await tx.targetAllocation.create({
              data: {
                tenantId: c.tenantId,
                targetId: t.id,
                parentAllocationId: parent?.id ?? null,
                nodeId: a.nodeId ?? null,
                userId: a.userId ?? null,
                value: a.value,
                createdBy: c.actorId,
                updatedBy: c.actorId,
              },
            });
            await this.history(
              tx,
              c,
              t,
              'ALLOCATED',
              null,
              { subject: keyOf(a), value: a.value },
              input.reason ?? null,
              created.id,
            );
          }
        }
        const saved = await this.bump(tx, t, input.version, { updatedBy: c.actorId });
        return this.detailOf(tx, c, { ...saved, period: t.period });
      },
      { timeoutMs: 60_000 },
    );
    return this.saved(caller, d);
  }

  async transition(caller: FigureCaller, id: string, input: In<typeof TargetTransitionRequest>) {
    const { auth } = caller;
    const d = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetPublish);
      const t = await this.load(tx, c, id, true);
      if (t.version !== input.version) throw versionConflict(t.version, 'target');
      if (!(await this.nodeVisible(c, tx, t.nodeId))) throw targetNotFound();
      const wf = await targetWorkflow(tx, t.workflowVersion);
      const move = transitionOf(wf, t.status, input.action);
      const allowed = userActions(wf, t.status).map((x) => x.action);
      if (!move || !allowed.includes(input.action))
        throw new AppError('INVALID_TRANSITION', 'This action is not possible now', {
          from: t.status,
          action: input.action,
          allowed,
          ...(t.approvalRequestId ? { approvalRequestId: t.approvalRequestId } : {}),
        });
      // P11-C61: publishing or unpublishing in a closed period would change the target in force of a closed week
      if (inForce(wf, move.to) !== inForce(wf, t.status) && (await this.periodClosed(tx, t.periodId)))
        throw new AppError('CONFLICT', 'The period is closed', { reason: 'PERIOD_CLOSED', periodId: t.periodId });
      let saved: Target;
      if (inForce(wf, move.to)) {
        // going into force: through the approval engine when a rule matches (→ the workflow's `submit` state)
        const req = await this.approvals.requestCore(tx, {
          auth,
          entityKey: 'target',
          record: {
            id: t.id,
            version: 0,
            title: `${t.typeCode} ${periodLabel(t.period.kind as PeriodKind, dateToDay(t.period.startDate))}`,
            stateKey: t.status,
            data: { typeCode: t.typeCode, value: num(t.value), periodKind: t.period.kind, nodeId: t.nodeId },
            ownerUserId: null,
            nodeId: t.nodeId,
            entityVersion: 0,
          },
          workflowKey: TARGET_WORKFLOW_KEY,
          workflowVersion: wf.version,
          transition: { from: move.from, to: move.to, action: move.action, labels: move.labels ?? {} },
          comment: input.comment ?? null,
        });
        const submit = transitionOf(wf, t.status, 'submit');
        if (req && !submit)
          throw new AppError('CONFLICT', 'The target workflow has no approval state', { reason: 'WORKFLOW_MISSING' });
        saved = req
          ? await this.bump(tx, t, input.version, {
              status: submit!.to,
              approvalRequestId: req.requestId,
              updatedBy: c.actorId,
            })
          : await this.bump(tx, t, input.version, {
              status: move.to,
              publishedAt: new Date(),
              publishedBy: c.actorId,
              updatedBy: c.actorId,
            });
        await this.history(
          tx,
          c,
          saved,
          req ? 'PUBLISH_REQUESTED' : 'PUBLISHED',
          { status: t.status },
          { status: saved.status },
          input.comment ?? null,
        );
      } else {
        saved = await this.bump(tx, t, input.version, {
          status: move.to,
          ...(inForce(wf, t.status) ? { publishedAt: null, publishedBy: null } : {}),
          updatedBy: c.actorId,
        });
        await this.history(
          tx,
          c,
          saved,
          input.action === 'unpublish' ? 'UNPUBLISHED' : input.action.toUpperCase(),
          { status: t.status },
          { status: saved.status },
          input.comment ?? null,
        );
      }
      return this.detailOf(tx, c, { ...saved, period: t.period });
    });
    return this.saved(caller, d);
  }

  private async approvalDecided(
    tx: Tx,
    req: ApprovalRequest,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const t = await tx.target.findFirst({ where: { id: req.recordId, approvalRequestId: req.id } });
    if (!t) return;
    const wf = await targetWorkflow(tx, t.workflowVersion);
    // L9: re-checked when the decision lands — the node must still exist; shares of people no longer active are
    // reported with the decision (they stay visible for re-allocation)
    const node = await tx.hierarchyNode.findFirst({ where: { id: t.nodeId, deletedAt: null }, select: { id: true } });
    const inactive = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT x.user_id::text FROM target_allocations x JOIN users u ON u.id = x.user_id
       WHERE x.target_id = ${t.id}::uuid AND x.deleted_at IS NULL AND u.status <> 'ACTIVE'`;
    // P11-C61: an approval decided after the period closed does not publish the target (the requester sees why)
    const closed = outcome === 'APPROVED' && (await this.periodClosed(tx, t.periodId));
    const ok = outcome === 'APPROVED' && !!node && !closed;
    const move = transitionOf(wf, t.status, ok ? 'approve' : 'reject');
    if (!move) return;
    const saved = await tx.target.update({
      where: { id: t.id },
      data: {
        status: move.to,
        approvalRequestId: null,
        ...(ok ? { publishedAt: new Date(), publishedBy: actor } : {}),
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    await this.history(
      tx,
      { tenantId: t.tenantId, actorId: actor },
      saved,
      ok ? 'PUBLISHED' : 'PUBLISH_REJECTED',
      { status: t.status },
      {
        status: saved.status,
        outcome,
        ...(outcome === 'APPROVED' && !node ? { blocked: 'NODE_REMOVED' } : closed ? { blocked: 'PERIOD_CLOSED' } : {}),
        ...(inactive.length ? { inactiveUserIds: inactive.map((r) => r.user_id) } : {}),
      },
      comment,
    );
  }

  // ───────────────────────────── achievement ─────────────────────────────

  /** Target / Planned / Actual / Gap / % for the given target values of one subject and period. */
  async achievementFor(
    tx: Tx,
    s: Subject,
    period: PlanningPeriod,
    targets: { typeCode: string; value: number | null }[],
    types: Map<string, TypeInfo>,
    defs: KpiDef[],
    pre?: { m: Measures; commits: Commits },
  ) {
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const m = pre?.m ?? (await this.kpi.measures(tx, s, from, to, defs));
    const dm = new Map(defs.map((d) => [d.code, d]));
    // planned commitments of the subject's monthly plans (node subjects), by metric
    const commits: Commits = pre?.commits ?? (await this.commitsOf(tx, s, period));
    const items = targets.map((tg) => {
      const type = this.typeOf(types, tg.typeCode);
      const def = type.kpiKey ? dm.get(type.kpiKey) : undefined;
      const actual = def ? this.kpi.value(def, m) : null;
      const plan = def?.definition.plannedSource
        ? { planned: this.kpi.planned(def, m) }
        : plannedOfCommits(commits, tg.typeCode);
      const reached = achievementOf(tg.value, actual, readMeta(def?.definition).direction);
      return { typeCode: tg.typeCode, type, target: tg.value, ...plan, actual, ...reached };
    });
    const kpis = defs.map((d) => ({ code: d.code, labels: d.labels, unit: d.unit, value: this.kpi.value(d, m) }));
    return { items, kpis };
  }

  /** Targets in force of a subject in a period, one per type (targetValuesSql). */
  private async targetsOf(tx: Tx, s: Subject, periodId: string) {
    const which = Prisma.sql`t.period_id = ${periodId}::uuid`;
    const rows = await tx.$queryRaw<{ type_code: string; v: Prisma.Decimal }[]>`
      SELECT type_code, v FROM (${targetValuesSql(s.kind, [s.id], which)}) x ORDER BY type_code`;
    return rows.map((r) => ({ typeCode: r.type_code, value: num(r.v) }));
  }

  async achievement(caller: FigureCaller, q: In<typeof AchievementQuery>) {
    const { auth } = caller;
    const r = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetView);
      let s: Subject;
      let name: string | null = null;
      if (q.userId) {
        await this.store.scope.assertVisible(tx, c.visible, q.userId, 'Employee');
        s = { kind: 'USER', id: q.userId };
        name = (await tx.user.findUnique({ where: { id: q.userId }, select: { name: true } }))?.name ?? null;
      } else {
        let nodeId = q.nodeId;
        if (!nodeId) {
          const [root] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id::text FROM hierarchy_nodes WHERE tree_key = ${REPORTING_TREE} AND parent_id IS NULL
               AND deleted_at IS NULL ORDER BY created_at, id LIMIT 1`;
          nodeId = root?.id;
        }
        if (!nodeId || !(await this.nodeVisible(c, tx, nodeId))) throw new AppError('NOT_FOUND', 'Node not found');
        s = { kind: 'NODE', id: nodeId };
        name = (await tx.hierarchyNode.findUnique({ where: { id: nodeId }, select: { name: true } }))?.name ?? null;
      }
      // a GET never creates rows (review H4 / SEC8-M7): an unknown period answers with an empty achievement
      const b = periodBounds(q.periodKind, q.date ?? c.today, c.settings.weekStart);
      const period = q.periodId
        ? await tx.planningPeriod.findUnique({ where: { id: q.periodId } })
        : await tx.planningPeriod.findFirst({
            where: { kind: q.periodKind, startDate: new Date(`${b.start}T00:00:00Z`) },
          });
      if (!period && q.periodId) throw new AppError('NOT_FOUND', 'Period not found');
      if (!period)
        return {
          empty: {
            frozen: false,
            periodId: null,
            periodKind: q.periodKind,
            periodStart: b.start,
            periodEnd: b.end,
            periodLabel: periodLabel(q.periodKind, b.start),
            subjectKind: s.kind,
            subjectId: s.id,
            subjectName: name,
            items: [],
            kpis: [],
            asOf: new Date().toISOString(),
          },
        };
      return { ask: await this.subjectAsk(tx, s, name, period) };
    });
    if (r.empty) return r.empty;
    return this.subjectAchievement(caller, r.ask, true);
  }

  /** What an achievement of a subject needs from the targets' tables (read in the transaction of the request). */
  private async subjectAsk(tx: Tx, s: Subject, name: string | null, period: PlanningPeriod) {
    const frozen = await tx.kpiSnapshot.count({
      where: { periodId: period.id, subjectKind: s.kind, subjectId: s.id, frozen: true },
    });
    return {
      s,
      name,
      period,
      frozen: frozen > 0,
      targets: await this.targetsOf(tx, s, period.id),
      types: await this.types(tx),
      labels: await this.kpi.definitions(tx),
      commits: await this.commitsOf(tx, s, period),
    };
  }

  /**
   * Target / Planned / Actual / Gap / % of a subject from the facts (TargetFigures, §2.5 / §2.8 / §2.8b, P11-C60/C61).
   * A closed period answers with its frozen actual (and frozen target where its KPI has one type), never recomputed.
   */
  private async subjectAchievement(
    caller: FigureCaller,
    a: Awaited<ReturnType<TargetsService['subjectAsk']>>,
    withKpis: boolean,
  ) {
    const { s, period } = a;
    const r = await this.figuresOf(caller, s, period, a.targets, a.types, a.commits, withKpis);
    const start = dateToDay(period.startDate);
    return {
      frozen: a.frozen,
      periodId: period.id,
      periodKind: period.kind,
      periodStart: start,
      periodEnd: dateToDay(period.endDate),
      periodLabel: periodLabel(period.kind as PeriodKind, start),
      subjectKind: s.kind,
      subjectId: s.id,
      subjectName: a.name,
      items: r.items,
      // the subject is not open by the figures' rule: the list of KPIs is there, without values
      kpis: r.kpis ?? a.labels.map((d) => ({ code: d.code, labels: d.labels, unit: d.unit, value: null })),
      asOf: new Date().toISOString(),
    };
  }

  private itemsOf(
    caller: FigureCaller,
    s: Subject,
    period: PlanningPeriod,
    targets: { typeCode: string; value: number; draft?: boolean }[],
    types: Map<string, TypeInfo>,
    commits: Commits,
  ) {
    return this.figuresOf(caller, s, period, targets, types, commits, false).then((r) => r.items);
  }

  private async figuresOf(
    caller: FigureCaller,
    s: Subject,
    period: PlanningPeriod,
    targets: { typeCode: string; value: number; draft?: boolean }[],
    types: Map<string, TypeInfo>,
    commits: Commits,
    withKpis: boolean,
  ) {
    const r = await this.figures.read({
      ...caller,
      subject: s,
      periodId: period.id,
      types: targets.map((t) => ({
        code: t.typeCode,
        kpiKey: this.typeOf(types, t.typeCode).kpiKey,
        ...(t.draft ? { draftValue: t.value } : {}),
      })),
      kpis: withKpis,
    });
    return { items: this.itemsFrom(r, targets, types, commits), kpis: r ? r.kpis : null };
  }

  /** The items of the route from the answer of the figures; `null` = the subject is not open to the caller (NOT_OPEN). */
  private itemsFrom(
    r: TargetAnswer,
    targets: readonly { typeCode: string; value: number | null }[],
    types: Map<string, TypeInfo>,
    commits: Commits,
  ) {
    return targets.map((tg) => {
      const type = this.typeOf(types, tg.typeCode);
      const f: TargetFigure = r?.items.get(tg.typeCode) ?? {
        target: null,
        planned: null,
        actual: null,
        gap: null,
        achievementPct: null,
        ...(r ? {} : { reason: 'NOT_OPEN' as const }),
      };
      const target = f.target ?? tg.value;
      const plan = f.ownPlanned ? { planned: f.planned } : plannedOfCommits(commits, tg.typeCode);
      return {
        typeCode: tg.typeCode,
        type,
        target,
        ...plan,
        actual: f.actual,
        gap: f.gap,
        achievementPct: f.achievementPct,
        ...(f.reason ? { reason: f.reason } : {}),
        ...(f.hiddenPeople ? { hiddenPeople: f.hiddenPeople } : {}),
        ...(f.closedValueAvailable === false ? { closedValueAvailable: f.closedValueAvailable } : {}),
      };
    });
  }

  /**
   * RPT-23 (§4.2c) and the cards of targets: the items of the achievement route for these subjects in one period, inside
   * the transaction and context of the caller (a report: its keys, and for a file the export keys as `alsoKeys`). A subject without a target in force
   * of these types has no entry. All people together and all nodes together (`TargetFigures.many`), the caller as on
   * the route. `located`: whose location data the items show; with `silent` it is written to no log here.
   */
  async reportItems(
    tx: Tx,
    c: FigureContext,
    period: PlanningPeriod,
    subjects: readonly Subject[],
    typeCodes: readonly string[] | null,
    o: { surfaces: readonly string[]; also?: readonly string[]; silent: boolean },
  ) {
    const types = await this.types(tx);
    const commits = await this.commitsMany(
      tx,
      subjects.filter((x) => x.kind === 'NODE').map((x) => x.id),
      period,
    );
    const frozen = new Set(
      (
        await tx.kpiSnapshot.findMany({
          where: { periodId: period.id, frozen: true, subjectId: { in: subjects.map((x) => x.id) } },
          select: { subjectKind: true, subjectId: true },
          distinct: ['subjectKind', 'subjectId'],
        })
      ).map((x) => `${x.subjectKind}:${x.subjectId}`),
    );
    const values = new Map<string, { frozen: boolean; items: ReturnType<TargetsService['itemsFrom']> }>();
    const located = new Set<string>();
    for (const kind of ['NODE', 'USER'] as const) {
      const ids = subjects.filter((x) => x.kind === kind).map((x) => x.id);
      if (!ids.length) continue;
      const which = Prisma.sql`t.period_id = ${period.id}::uuid`;
      // the shares of all targets are read once, not for each target again
      const rows = await withoutNestedLoops(
        tx,
        () => tx.$queryRaw<{ type_code: string; id: string; v: Prisma.Decimal }[]>`
        SELECT type_code, id::text AS id, v FROM (${targetValuesSql(kind, ids, which)}) x ORDER BY type_code, id`,
      );
      const targets = new Map<string, { typeCode: string; value: number | null }[]>();
      for (const r of rows)
        if (!typeCodes || typeCodes.includes(r.type_code))
          targets.set(r.id, [...(targets.get(r.id) ?? []), { typeCode: r.type_code, value: num(r.v) }]);
      const put = (id: string, r: TargetAnswer) =>
        values.set(`${kind}:${id}`, {
          frozen: frozen.has(`${kind}:${id}`),
          items: this.itemsFrom(r, targets.get(id)!, types, commits.get(id) ?? new Map<string, number | 'NO_BASE'>()),
        });
      const me = kind === 'USER' && targets.has(c.auth.userId) ? c.auth.userId : null;
      const others = [...targets.keys()].filter((id) => id !== me);
      const kpiKey = (code: string) => this.typeOf(types, code).kpiKey;
      if (others.length) {
        const byType = new Map<string, string[]>();
        for (const id of others)
          for (const t of targets.get(id)!) {
            const of = byType.get(t.typeCode);
            if (of) of.push(id);
            else byType.set(t.typeCode, [id]);
          }
        const r = await this.figures.many(tx, c, {
          kind,
          periodId: period.id,
          types: [...byType].map(([code, of]) => ({ code, kpiKey: kpiKey(code), ids: of })),
          ...o,
        });
        for (const id of r.seen) located.add(id);
        const days = { from: dateToDay(period.startDate), to: dateToDay(period.endDate) };
        for (const id of others) {
          const items = r.items.get(id);
          put(id, items ? { items, kpis: [], located: { subject: null, days, byType: new Map() } } : null);
        }
      }
      if (me)
        put(
          me,
          await this.figures.inside(tx, c, {
            subject: { kind, id: me },
            periodId: period.id,
            types: targets.get(me)!.map((t) => ({ code: t.typeCode, kpiKey: kpiKey(t.typeCode) })),
            kpis: false,
            surfaces: o.surfaces,
            also: o.also,
            // one's own location data is in no log
            logAccess: false,
          }),
        );
    }
    return { values, located: [...located].sort() };
  }

  /**
   * The targets of many people added up by type and period (`sumKey`), each one as `reportItems` has it. Never the caller,
   * whose own figures follow another rule. null = ask `reportItems`: the KPI of this type cannot be added up by the
   * database.
   */
  async reportSums(
    tx: Tx,
    c: FigureContext,
    periods: readonly PlanningPeriod[],
    ids: readonly string[],
    typeCodes: readonly string[],
    o: { surfaces: readonly string[]; also?: readonly string[]; planned: boolean },
  ): Promise<Map<string, TargetSum | null>> {
    const types = await this.types(tx);
    return this.figures.sums(tx, c, {
      periodIds: periods.map((p) => p.id),
      types: typeCodes.map((code) => {
        const { kpiKey, aggregation } = this.typeOf(types, code);
        return { code, kpiKey, additive: aggregation !== 'AVG' };
      }),
      ids,
      ...o,
    });
  }

  /** Planned commitments of the subject's monthly plans (node subjects), by metric: the planned side of a type without one. */
  private async commitsOf(tx: Tx, s: Subject, period: PlanningPeriod): Promise<Commits> {
    if (s.kind !== 'NODE') return new Map();
    return (await this.commitsMany(tx, [s.id], period)).get(s.id) ?? new Map();
  }

  /**
   * Monthly commitments of the nodes for the months the period touches (P11-B98): their sum when the period covers each
   * of those months whole (a month), NO_BASE when it covers a part of one (a week): a monthly commitment is never split
   * into weeks, and never stands for a part of its month.
   * Which commitments count (P11-C81): not those of a plan whose state is of the category CANCELLED (rejected,
   * cancelled), and no item in state CANCELLED; draft, submitted and completed plans do. The monthly limit of weekly plans
   * (PlansService.checkWithinCommitments) is narrower on purpose: only an approved or running plan limits a week.
   */
  private async commitsMany(tx: Tx, nodeIds: string[], period: PlanningPeriod): Promise<Map<string, Commits>> {
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const out = new Map<string, Commits>();
    if (!nodeIds.length) return out;
    const rows = await tx.$queryRaw<{ node_id: string; metric_code: string; v: Prisma.Decimal; whole: boolean }[]>`
      SELECT p.node_id::text, i.metric_code, sum(i.value) AS v,
             bool_and(pp.start_date >= ${from}::date AND pp.end_date <= ${to}::date) AS whole
        FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.deleted_at IS NULL
        JOIN planning_periods pp ON pp.id = p.period_id
       WHERE p.kind = 'MONTH' AND p.node_id = ANY(${nodeIds}::uuid[]) AND i.deleted_at IS NULL
         AND i.item_type = 'COMMITMENT' AND pp.start_date <= ${to}::date AND pp.end_date >= ${from}::date
         AND i.metric_code IS NOT NULL AND i.state <> 'CANCELLED'
         -- a rejected or cancelled plan is no commitment: its state is of the category CANCELLED in its own version
         AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') st
                          WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND st ->> 'code' = p.status
                            AND st ->> 'category' = 'CANCELLED')
       GROUP BY p.node_id, i.metric_code`;
    for (const r of rows) {
      const m = out.get(r.node_id) ?? new Map<string, number | 'NO_BASE'>();
      m.set(r.metric_code, r.whole ? num(r.v) : 'NO_BASE');
      out.set(r.node_id, m);
    }
    return out;
  }

  /** kpi_snapshots rows of one subject (one row per KPI; target types add target / planned / gap / %). */
  snapshotValues(
    periodId: string,
    s: Subject,
    items: {
      type: TypeInfo;
      target: number | null;
      planned: number | null;
      actual: number | null;
      gap: number | null;
      achievementPct: number | null;
    }[],
    kpis: { code: string; value: number | null }[],
  ): Prisma.Sql[] {
    const rows = new Map<
      string,
      { t: number | null; p: number | null; a: number | null; g: number | null; pct: number | null }
    >();
    for (const k of kpis) rows.set(k.code, { t: null, p: null, a: k.value, g: null, pct: null });
    for (const i of items)
      if (i.type.kpiKey)
        rows.set(i.type.kpiKey, { t: i.target, p: i.planned, a: i.actual, g: i.gap, pct: i.achievementPct });
    return [...rows.entries()].map(
      ([code, r]) =>
        Prisma.sql`(gen_random_uuid(), current_setting('app.current_tenant_id')::uuid, ${periodId}::uuid, ${s.kind},
                    ${s.id}::uuid, ${code}, ${r.t}::numeric, ${r.p}::numeric, ${r.a}::numeric, ${r.g}::numeric, ${r.pct}::numeric, now())`,
    );
  }

  /** Upserts snapshot rows; frozen rows (closed weeks) are never rewritten. Idempotent. */
  private async writeSnapshots(tx: Tx, values: Prisma.Sql[]): Promise<void> {
    if (!values.length) return;
    await tx.$executeRaw`
      INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, target_value, planned_value,
                                 actual_value, gap, achievement_pct, computed_at)
      VALUES ${Prisma.join(values)}
      ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, kpi_code) DO UPDATE
        SET target_value = EXCLUDED.target_value, planned_value = EXCLUDED.planned_value,
            actual_value = EXCLUDED.actual_value, gap = EXCLUDED.gap, achievement_pct = EXCLUDED.achievement_pct,
            computed_at = EXCLUDED.computed_at
        WHERE NOT kpi_snapshots.frozen`;
  }

  /** My published targets of the current period of the kind (phone): my own figures, no key or scope needed (§2.8). */
  async mine(caller: FigureCaller, q: In<typeof MobileTargetsQuery>) {
    const { auth } = caller;
    const r = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.targetView);
      const day = q.date ?? c.today;
      const b = periodBounds(q.periodKind, day, c.settings.weekStart);
      const period = await tx.planningPeriod.findFirst({
        where: { kind: q.periodKind, startDate: new Date(`${b.start}T00:00:00Z`) },
      });
      if (!period)
        return {
          empty: {
            periodKind: q.periodKind,
            periodId: null,
            periodStart: b.start,
            periodEnd: b.end,
            periodLabel: periodLabel(q.periodKind, b.start),
            items: [],
            asOf: new Date().toISOString(),
          },
        };
      return { ask: await this.subjectAsk(tx, { kind: 'USER', id: auth.userId }, null, period) };
    });
    if (r.empty) return r.empty;
    const a = await this.subjectAchievement(caller, r.ask, false);
    return {
      periodKind: q.periodKind,
      periodId: a.periodId,
      periodStart: a.periodStart,
      periodEnd: a.periodEnd,
      periodLabel: a.periodLabel,
      items: a.items,
      asOf: a.asOf,
    };
  }

  /**
   * Job step: snapshots of every subject of the targets in force of the periods running on `day` — set-based (review
   * H7): measures of all subjects in one pass per source, targets / commitments in one query each, one upsert.
   * Frozen snapshots (closed weeks) are never rewritten.
   */
  async recomputeIn(tx: Tx, day: IsoDay): Promise<number> {
    const periods = await tx.planningPeriod.findMany({
      where: {
        kind: { in: ['MONTH', 'WEEK'] },
        startDate: { lte: new Date(`${day}T00:00:00Z`) },
        endDate: { gte: new Date(`${day}T00:00:00Z`) },
      },
    });
    if (!periods.length) return 0;
    const types = await this.types(tx);
    const defs = await this.kpi.definitions(tx);
    let n = 0;
    for (const p of periods) {
      const from = dateToDay(p.startDate);
      const to = dateToDay(p.endDate);
      // subject × target type → value
      const inPeriod = Prisma.sql`t.tenant_id = current_setting('app.current_tenant_id')::uuid
        AND t.period_id = ${p.id}::uuid`;
      const tv = await tx.$queryRaw<{ kind: 'NODE' | 'USER'; id: string; type_code: string; v: Prisma.Decimal }[]>`
        SELECT 'NODE' AS kind, id::text, type_code, v FROM (${targetValuesSql('NODE', null, inPeriod)}) a
        UNION ALL
        SELECT 'USER', id::text, type_code, v FROM (${targetValuesSql('USER', null, inPeriod)}) b`;
      if (!tv.length) continue;
      const bySubject = new Map<string, { s: Subject; targets: Map<string, number> }>();
      for (const r of tv) {
        const s: Subject = { kind: r.kind, id: r.id };
        const k = subjectKey(s);
        const e = bySubject.get(k) ?? { s, targets: new Map<string, number>() };
        e.targets.set(r.type_code, num(r.v));
        bySubject.set(k, e);
      }
      const subjects = [...bySubject.values()].map((e) => e.s);
      const measures = await this.kpi.measuresMany(tx, subjects, from, to, defs);
      const nodeIds = subjects.filter((s) => s.kind === 'NODE').map((s) => s.id);
      const commits = await this.commitsMany(tx, nodeIds, p);
      const values: Prisma.Sql[] = [];
      for (const { s, targets } of bySubject.values()) {
        const r = await this.achievementFor(
          tx,
          s,
          p,
          [...targets.entries()].sort().map(([typeCode, value]) => ({ typeCode, value })),
          types,
          defs,
          { m: measures.get(subjectKey(s)) ?? {}, commits: commits.get(s.id) ?? (new Map() as Commits) },
        );
        values.push(...this.snapshotValues(p.id, s, r.items, r.kpis));
        n++;
      }
      for (let i = 0; i < values.length; i += 2000) await this.writeSnapshots(tx, values.slice(i, i + 2000));
    }
    return n;
  }
}

/** Monthly commitments of a node by metric: their sum, or NO_BASE (the period covers a part of a month, P11-B98). */
type Commits = Map<string, number | 'NO_BASE'>;

/** The planned side of a type without a planned KPI of its own: the commitments of whole months, never a part. */
function plannedOfCommits(commits: Commits, typeCode: string): { planned: number | null; plannedReason?: 'NO_BASE' } {
  const c = commits.get(typeCode);
  if (c === 'NO_BASE') return { planned: null, plannedReason: 'NO_BASE' };
  return { planned: c ?? null };
}
