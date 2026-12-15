import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { addDays, dateToDay, dayToDate, type IsoDay } from '../common/dates.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import type { DiffChange, RestructureImpact, RestructureRequest } from '../contracts/hierarchy.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { PERM } from '../rbac/permission-keys.js';
import { type Ctx, HierarchyService } from './hierarchy.service.js';
import { assertLevelCount, newViolations, quotaError, treeViolations, type Violation } from './hierarchy-quotas.js';
import { bumpUsers, closureRebuildTree, historize, liveLevels, validOn } from './hierarchy-sql.js';

const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_DIFF = 500;

type Plan = {
  impact: RestructureImpact;
  changes: DiffChange[];
  removedNodeIds: string[];
  summary: string;
  levelsBefore: { id: string | null; key: string; labels: Record<string, string> }[];
};

/** Canonical JSON (sorted keys) of the request without its token — what a preview token is bound to. */
export function paramsHash(req: RestructureRequest): string {
  const { previewToken: _t, ...rest } = req;
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(canon(rest)))
    .digest('hex');
}

const emptyImpact = (): RestructureImpact => ({
  nodesCreated: 0,
  nodesRemoved: 0,
  nodesMoved: 0,
  assignmentsClosed: 0,
  assignmentsOpened: 0,
  usersAffected: 0,
  usersLosingScope: 0,
  pendingApprovalsEscalated: 0,
  quotaViolations: [],
  warnings: [],
});

/**
 * Restructuring (PHASE5_CONTRACT §6): ADD_BOTTOM_LEVEL, INSERT_MIDDLE_LEVEL, COLLAPSE_MIDDLE_LEVEL, REMOVE_LEVEL.
 * Preview runs the very same code inside a SAVEPOINT that is rolled back, so the impact it shows is exactly what apply
 * will do; apply needs the preview token (15 min, bound to the tree version and the request body). One transaction;
 * closure rebuilt in SQL; old assignments closed (effective_to = start − 1), new ones opened; structure history,
 * restructure_operations + hierarchy_versions snapshot; versions bumped; outbox `hierarchy.nodes_removed` for the
 * pending-approval escalation consumer (Phase 6).
 */
@Injectable()
export class RestructureService {
  constructor(private readonly h: HierarchyService) {}

  preview(auth: AuthContext, treeKey: string, req: RestructureRequest) {
    this.h.assertOrgScope(auth, PERM.hierarchyRestructure);
    return this.h.run(
      auth,
      async (ctx) => {
        const tree = await this.h.tree(ctx.tx, treeKey);
        await this.h.lockTree(ctx, treeKey);
        const from = this.startDay(ctx, req);
        await ctx.tx.$executeRaw`SAVEPOINT restructure_preview`;
        let plan: Plan;
        let levelsAfter;
        try {
          plan = await this.execute(ctx, treeKey, req, from, { dryRun: true });
          levelsAfter = await liveLevels(ctx.tx, treeKey);
        } finally {
          await ctx.tx.$executeRaw`ROLLBACK TO SAVEPOINT restructure_preview`;
        }
        const row = await ctx.tx.restructurePreview.create({
          data: {
            tenantId: auth.tenantId,
            treeKey,
            treeVersion: tree.version,
            paramsHash: paramsHash(req),
            impact: plan.impact as unknown as Prisma.InputJsonValue,
            actorUserId: auth.userId,
            expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
          },
        });
        return {
          previewToken: row.id,
          expiresAt: row.expiresAt.toISOString(),
          treeVersion: tree.version,
          impact: plan.impact,
          diff: {
            levelsBefore: plan.levelsBefore,
            levelsAfter: levelsAfter.map((l) => ({ id: l.id, key: l.key, labels: l.labels ?? {} })),
            changes: plan.changes.slice(0, MAX_DIFF),
            truncated: plan.changes.length > MAX_DIFF,
          },
        };
      },
      180_000,
    );
  }

  apply(auth: AuthContext, treeKey: string, req: RestructureRequest) {
    this.h.assertOrgScope(auth, PERM.hierarchyRestructure);
    if (!req.previewToken) {
      throw new AppError('VALIDATION_FAILED', 'Preview first: apply needs the preview token', [
        { path: 'previewToken', message: 'required' },
      ]);
    }
    return this.h.run(
      auth,
      async (ctx) => {
        const started = Date.now();
        const { tx } = ctx;
        const tree = await this.h.tree(tx, treeKey);
        await this.h.lockTree(ctx, treeKey);
        const pv = await tx.restructurePreview.findUnique({ where: { id: req.previewToken! } });
        const stale =
          !pv ||
          pv.treeKey !== treeKey ||
          pv.usedAt !== null ||
          pv.expiresAt.getTime() < Date.now() ||
          pv.treeVersion !== tree.version ||
          pv.paramsHash !== paramsHash(req);
        if (stale) {
          throw new AppError('CONFLICT', 'The tree changed or the preview expired; preview again', {
            reason: 'STALE_PREVIEW',
            treeVersion: tree.version,
          });
        }
        await tx.restructurePreview.update({ where: { id: pv.id }, data: { usedAt: new Date() } });
        const from = this.startDay(ctx, req);
        const plan = await this.execute(ctx, treeKey, req, from, { dryRun: false });
        // restructure_operations is append-only: the duration (structure change incl. closure rebuild) goes in at once.
        const durationMs = Date.now() - started;
        const opId = (
          await tx.restructureOperation.create({
            data: {
              tenantId: auth.tenantId,
              treeKey,
              operation: req.operation,
              params: req,
              impact: plan.impact as unknown as Prisma.InputJsonValue,
              status: 'APPLIED',
              reason: req.reason,
              actorUserId: auth.userId,
              treeVersionBefore: tree.version,
              treeVersionAfter: tree.version + 1,
              durationMs,
            },
          })
        ).id;
        const levelsAfter = await liveLevels(tx, treeKey);
        const version = await this.h.finishWrite(ctx, {
          treeKey,
          action: 'restructured',
          entity: 'restructure_operation',
          entityId: opId,
          summary: plan.summary,
          reason: req.reason,
          before: { levels: plan.levelsBefore },
          after: { levels: levelsAfter.map((l) => ({ id: l.id, key: l.key })), impact: plan.impact },
          sensitive: true,
          restructureOperationId: opId,
          snapshot: {
            operation: req.operation,
            levelsBefore: plan.levelsBefore,
            levelsAfter: levelsAfter.map((l) => ({
              id: l.id,
              key: l.key,
              labels: l.labels,
              levelOrder: l.level_order,
            })),
            impact: plan.impact,
          } as unknown as Prisma.InputJsonValue,
          payload: { operation: req.operation, impact: plan.impact },
        });
        if (plan.removedNodeIds.length) {
          // Pending approvals on removed nodes escalate up the tree / fall back to the Org Admin (F.4). Approvals
          // arrive in Phase 6: the consumer of this event applies the rule (GAPS).
          await tx.outboxEvent.create({
            data: {
              tenantId: auth.tenantId,
              aggregateType: 'hierarchy',
              aggregateId: opId,
              eventType: 'hierarchy.nodes_removed',
              payload: {
                treeKey,
                restructureOperationId: opId,
                removedNodeIds: plan.removedNodeIds.slice(0, 10000),
                removedCount: plan.removedNodeIds.length,
                escalation: 'PARENT_THEN_ORG_ADMIN',
                customers: 'reassign' in req && req.operation === 'REMOVE_LEVEL' ? req.reassign.customers : 'PARENT',
                openItems: 'PARENT',
              },
            },
          });
        }
        return this.operationView(tx, opId, version);
      },
      300_000,
    );
  }

  async operation(auth: AuthContext, id: string) {
    return this.h.run(auth, async ({ tx }) => this.operationView(tx, id));
  }

  private async operationView(tx: Tx, id: string, version?: number) {
    const op = await tx.restructureOperation.findUnique({ where: { id } });
    if (!op) throw new AppError('NOT_FOUND', 'Restructure operation not found');
    const actor = op.actorUserId
      ? await tx.user.findUnique({ where: { id: op.actorUserId }, select: { name: true } })
      : null;
    return {
      id: op.id,
      treeKey: op.treeKey,
      operation: op.operation as RestructureRequest['operation'],
      status: op.status as 'APPLIED' | 'FAILED',
      reason: op.reason,
      params: op.params as Record<string, unknown>,
      impact: op.impact as unknown as RestructureImpact,
      actorUserId: op.actorUserId,
      actorName: actor?.name ?? null,
      treeVersion: version ?? op.treeVersionAfter,
      durationMs: op.durationMs,
      createdAt: op.createdAt.toISOString(),
    };
  }

  private startDay(ctx: Ctx, req: RestructureRequest): IsoDay {
    const from = req.effectiveFrom ?? ctx.today;
    if (from < ctx.today && !(RequestContext.get()?.scopes?.has(PERM.hierarchyBackdate) ?? false)) {
      throw new AppError('FORBIDDEN', 'Back-dating needs the back-date permission', {
        permission: PERM.hierarchyBackdate,
        path: 'effectiveFrom',
      });
    }
    return from;
  }

  /** Per anchored user: how many primary users their unlimited subtree holds today (scope loss detection). */
  private async subtreeSizes(tx: Tx, treeKey: string): Promise<Map<string, number>> {
    const rows = await tx.$queryRaw<{ user_id: string; n: number }[]>`
      SELECT a.user_id::text, count(DISTINCT t.user_id)::int AS n
        FROM node_user_assignments a
        JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
        JOIN node_user_assignments t ON t.node_id = c.descendant_id AND t.tree_key = ${treeKey} AND t.is_primary
             AND ${validOn('t')}
       WHERE a.tree_key = ${treeKey} AND ${validOn('a')}
       GROUP BY a.user_id`;
    return new Map(rows.map((r) => [r.user_id, r.n]));
  }

  /**
   * Moves every assignment (valid on / after `from`) of the given nodes to a target node: the old row is closed the
   * day before its new start (never edited otherwise), a new row opened. Returns the users moved.
   */
  private async reassignPeople(
    ctx: Ctx,
    treeKey: string,
    nodeIds: string[],
    targetOf: (row: { userId: string; nodeId: string }) => string,
    from: IsoDay,
    reason: string,
    impact: RestructureImpact,
    changes: DiffChange[],
  ): Promise<Set<string>> {
    const { tx, auth } = ctx;
    if (!nodeIds.length) return new Set();
    const rows = await tx.$queryRaw<
      {
        id: string;
        user_id: string;
        node_id: string;
        role_id: string | null;
        is_primary: boolean;
        effective_from: Date;
        effective_to: Date | null;
        user_name: string;
      }[]
    >`
      SELECT a.id::text, a.user_id::text, a.node_id::text, a.role_id::text, a.is_primary, a.effective_from,
             a.effective_to, u.full_name AS user_name
        FROM node_user_assignments a JOIN users u ON u.id = a.user_id
       WHERE a.node_id = ANY(${nodeIds}::uuid[])
         AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)
         AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)`;
    const moved = new Set<string>();
    for (const r of rows) {
      const start = dateToDay(r.effective_from) > from ? dateToDay(r.effective_from) : from;
      const target = targetOf({ userId: r.user_id, nodeId: r.node_id });
      const end = r.effective_to ? dateToDay(r.effective_to) : null;
      await tx.nodeUserAssignment.update({
        where: { id: r.id },
        data: {
          effectiveTo: dayToDate(addDays(start, -1)),
          endedBy: auth.userId,
          endReason: reason,
          version: { increment: 1 },
        },
      });
      impact.assignmentsClosed++;
      // The person may already sit on the target node (e.g. a secondary assignment): keep that one.
      const [dup] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM node_user_assignments WHERE user_id = ${r.user_id}::uuid AND node_id = ${target}::uuid
           AND (effective_to IS NULL OR effective_to >= ${start}::date) AND (effective_to IS NULL OR effective_to >= effective_from)`;
      if (!dup) {
        await tx.nodeUserAssignment.create({
          data: {
            tenantId: auth.tenantId,
            treeKey,
            nodeId: target,
            userId: r.user_id,
            roleId: r.role_id,
            isPrimary: r.is_primary,
            effectiveFrom: dayToDate(start),
            effectiveTo: end ? dayToDate(end) : null,
            createdBy: auth.userId,
          },
        });
        impact.assignmentsOpened++;
      }
      moved.add(r.user_id);
      changes.push({ type: 'ASSIGNMENT_CLOSED', id: r.id, name: r.user_name, from: r.node_id, to: null });
      changes.push({ type: 'ASSIGNMENT_OPENED', id: null, name: r.user_name, from: null, to: target });
    }
    return moved;
  }

  /** Validates explicit reassignment targets: live nodes of the tree that survive the operation. */
  private async assertTargets(tx: Tx, treeKey: string, targets: string[], removed: Set<string>) {
    if (!targets.length) return;
    const live = await tx.hierarchyNode.findMany({
      where: { id: { in: [...new Set(targets)] }, treeKey, deletedAt: null, status: 'ACTIVE' },
      select: { id: true },
    });
    const ok = new Set(live.map((n) => n.id));
    const bad = targets.findIndex((t) => !ok.has(t) || removed.has(t));
    if (bad >= 0) {
      throw new AppError('VALIDATION_FAILED', 'Reassignment target must be an active node that stays', [
        { path: `reassign.${bad}.toNodeId`, message: 'invalid target' },
      ]);
    }
  }

  private async execute(
    ctx: Ctx,
    treeKey: string,
    req: RestructureRequest,
    from: IsoDay,
    opts: { dryRun: boolean },
  ): Promise<Plan> {
    const { tx, auth } = ctx;
    const impact = emptyImpact();
    const changes: DiffChange[] = [];
    const levels = await liveLevels(tx, treeKey);
    const levelsBefore = levels.map((l) => ({ id: l.id, key: l.key, labels: l.labels ?? {} }));
    const violationsBefore = await treeViolations(tx, treeKey);
    const sizesBefore = await this.subtreeSizes(tx, treeKey);
    const touchedNodes: string[] = [];
    let removedNodeIds: string[] = [];
    let summary = '';
    const usersMoved = new Set<string>();
    const levelIndex = (id: string) => {
      const i = levels.findIndex((l) => l.id === id);
      if (i < 0) throw new AppError('NOT_FOUND', 'Level not found');
      return i;
    };

    switch (req.operation) {
      case 'ADD_BOTTOM_LEVEL': {
        const id = await this.h.addBottomLevel(ctx, treeKey, req.level);
        changes.push({ type: 'LEVEL_ADDED', id, name: req.level.labels.en ?? req.level.key, from: null, to: null });
        summary = `Level ${req.level.key} added at the bottom`;
        break;
      }

      case 'INSERT_MIDDLE_LEVEL': {
        const ai = levelIndex(req.aboveLevelId);
        const below = levels[ai + 1];
        if (!below) {
          throw new AppError('VALIDATION_FAILED', 'The level has no level below it; use ADD_BOTTOM_LEVEL', [
            { path: 'aboveLevelId', message: 'bottom level' },
          ]);
        }
        await assertLevelCount(tx, treeKey, ctx.tenant.maxHierarchyLevels, 1);
        if (levels.some((l) => l.key === req.level.key)) {
          throw new AppError('DUPLICATE', 'A level with this key already exists', { field: 'level.key' });
        }
        const children = await tx.$queryRaw<{ id: string; parent_id: string | null; name: string }[]>`
          SELECT n.id::text, n.parent_id::text, n.name FROM hierarchy_nodes n
            JOIN hierarchy_nodes p ON p.id = n.parent_id
           WHERE n.level_id = ${below.id}::uuid AND n.deleted_at IS NULL AND p.level_id = ${req.aboveLevelId}::uuid`;
        const childById = new Map(children.map((c) => [c.id, c]));
        const seen = new Set<string>();
        for (const [gi, g] of req.grouping.entries()) {
          const parents = new Set<string | null>();
          for (const [ci, cid] of g.childNodeIds.entries()) {
            const c = childById.get(cid);
            if (!c) {
              throw new AppError('VALIDATION_FAILED', 'Not a child node of the upper level', [
                { path: `grouping.${gi}.childNodeIds.${ci}`, message: 'not a child of the upper level' },
              ]);
            }
            if (seen.has(cid)) {
              throw new AppError('VALIDATION_FAILED', 'A child node is in two groups', [
                { path: `grouping.${gi}.childNodeIds.${ci}`, message: 'duplicate' },
              ]);
            }
            seen.add(cid);
            parents.add(c.parent_id);
          }
          if (parents.size !== 1) {
            throw new AppError('VALIDATION_FAILED', 'All children of one new node must share the same parent', [
              { path: `grouping.${gi}.childNodeIds`, message: 'MIXED_PARENTS' },
            ]);
          }
        }
        if (seen.size !== children.length) {
          throw new AppError('VALIDATION_FAILED', 'Every child of the upper level must be placed (no orphans)', [
            { path: 'grouping', message: `MISSING_CHILDREN: ${children.length - seen.size} not placed` },
          ]);
        }
        const codes = req.grouping.map((g) => g.newNode.code.toLowerCase());
        if (new Set(codes).size !== codes.length) {
          throw new AppError('DUPLICATE', 'Two new nodes have the same code', { field: 'grouping.newNode.code' });
        }
        const [clash] = await tx.$queryRaw<{ code: string }[]>`
          SELECT code FROM hierarchy_nodes WHERE tree_key = ${treeKey} AND deleted_at IS NULL
             AND lower(code) = ANY(${codes}::text[]) LIMIT 1`;
        if (clash) throw new AppError('DUPLICATE', `A node with code ${clash.code} already exists`, { field: 'code' });
        // Order between the neighbours; renumber 10/20/… when there is no gap.
        let above = levels[ai]!.level_order;
        let next = below.level_order;
        if (next - above < 2) {
          await tx.$executeRaw`UPDATE hierarchy_levels SET level_order = -level_order WHERE tree_key = ${treeKey} AND removed_at IS NULL`;
          for (const [i, l] of levels.entries()) {
            await tx.$executeRaw`UPDATE hierarchy_levels SET level_order = ${(i + 1) * 10} WHERE id = ${l.id}::uuid`;
          }
          above = (ai + 1) * 10;
          next = (ai + 2) * 10;
        }
        await this.h.assertSettingsWithinQuota(tx, treeKey, ai + 2, req.level.settings);
        const level = await tx.hierarchyLevel.create({
          data: {
            tenantId: auth.tenantId,
            treeKey,
            levelOrder: Math.floor((above + next) / 2),
            key: req.level.key,
            labels: req.level.labels,
            settings: req.level.settings ?? {},
          },
        });
        changes.push({
          type: 'LEVEL_ADDED',
          id: level.id,
          name: req.level.labels.en ?? req.level.key,
          from: null,
          to: null,
        });
        const newIds: string[] = [];
        const childIds: string[] = [];
        const childParents: string[] = [];
        const nodeRows = req.grouping.map((g) => {
          const parent = childById.get(g.childNodeIds[0]!)!.parent_id;
          const id = crypto.randomUUID();
          newIds.push(id);
          for (const c of g.childNodeIds) {
            childIds.push(c);
            childParents.push(id);
            changes.push({ type: 'NODE_MOVED', id: c, name: childById.get(c)!.name, from: parent, to: id });
          }
          changes.push({ type: 'NODE_CREATED', id, name: g.newNode.name, from: null, to: parent });
          return {
            id,
            tenantId: auth.tenantId,
            treeKey,
            levelId: level.id,
            parentId: parent,
            code: g.newNode.code,
            name: g.newNode.name,
            createdBy: auth.userId,
          };
        });
        for (let i = 0; i < nodeRows.length; i += 5000) {
          await tx.hierarchyNode.createMany({ data: nodeRows.slice(i, i + 5000) });
        }
        await tx.$executeRaw`
          UPDATE hierarchy_nodes n SET parent_id = m.p, version = n.version + 1, updated_at = now()
            FROM unnest(${childIds}::uuid[], ${childParents}::uuid[]) AS m(c, p)
           WHERE n.id = m.c`;
        impact.nodesCreated = newIds.length;
        impact.nodesMoved = childIds.length;
        touchedNodes.push(...newIds, ...childIds);
        summary = `Level ${req.level.key} inserted below ${levels[ai]!.key}: ${newIds.length} nodes created, ${childIds.length} moved`;
        break;
      }

      case 'COLLAPSE_MIDDLE_LEVEL':
      case 'REMOVE_LEVEL': {
        const li = levelIndex(req.levelId);
        const level = levels[li]!;
        const collapse = req.operation === 'COLLAPSE_MIDDLE_LEVEL';
        const isBottom = li === levels.length - 1;
        if (collapse && (li === 0 || isBottom)) {
          throw new AppError('VALIDATION_FAILED', 'Only a middle level can be collapsed', [
            { path: 'levelId', message: li === 0 ? 'top level' : 'bottom level' },
          ]);
        }
        if (levels.length === 1) {
          throw new AppError('VALIDATION_FAILED', 'The last level of a tree cannot be removed', [
            { path: 'levelId', message: 'last level' },
          ]);
        }
        const nodes = await tx.$queryRaw<{ id: string; parent_id: string | null; name: string }[]>`
          SELECT id::text, parent_id::text, name FROM hierarchy_nodes
           WHERE level_id = ${level.id}::uuid AND deleted_at IS NULL`;
        const removed = new Set(nodes.map((n) => n.id));
        const parentOf = new Map(nodes.map((n) => [n.id, n.parent_id]));
        const explicit = collapse ? (req.reassign ?? []) : req.reassign.users;
        await this.assertTargets(
          tx,
          treeKey,
          explicit.map((r) => r.toNodeId),
          removed,
        );
        if (req.operation === 'REMOVE_LEVEL') {
          const customers = req.reassign.customers;
          if (customers.startsWith('NODE:')) {
            await this.assertTargets(tx, treeKey, [customers.slice(5)], removed);
          }
          impact.warnings.push({
            code: 'CUSTOMERS_BY_NODE_PHASE7',
            message: 'Customers are linked to territory nodes from Phase 7; the rule is recorded for them',
            params: { customers },
          });
        }
        const byUser = new Map(explicit.map((r) => [r.userId, r.toNodeId]));
        // People on the removed nodes: explicit target, else the parent node (bottom level / collapse).
        const people = await tx.$queryRaw<{ user_id: string; node_id: string }[]>`
          SELECT DISTINCT a.user_id::text, a.node_id::text FROM node_user_assignments a
           WHERE a.node_id = ANY(${[...removed]}::uuid[])
             AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)
             AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)`;
        const needExplicit = req.operation === 'REMOVE_LEVEL' && !isBottom;
        const missing = people.filter((p) => !byUser.has(p.user_id) && (needExplicit || !parentOf.get(p.node_id)));
        if (missing.length) {
          throw new AppError('VALIDATION_FAILED', 'Choose a new node for every person on the removed level', [
            {
              path: 'reassign.users',
              message: `REASSIGNMENT_REQUIRED: ${missing.length} people`,
              userIds: [...new Set(missing.map((m) => m.user_id))].slice(0, 100),
            },
          ]);
        }
        const moved = await this.reassignPeople(
          ctx,
          treeKey,
          [...removed],
          (r) => byUser.get(r.userId) ?? parentOf.get(r.nodeId)!,
          from,
          req.reason,
          impact,
          changes,
        );
        moved.forEach((u) => usersMoved.add(u));
        // Children of removed nodes are promoted to the grandparent (top level removed → they become roots).
        const promoted = await tx.$queryRaw<{ id: string; name: string; old: string; neu: string | null }[]>`
          UPDATE hierarchy_nodes c SET parent_id = p.parent_id, version = c.version + 1, updated_at = now()
            FROM hierarchy_nodes p
           WHERE c.parent_id = p.id AND p.level_id = ${level.id}::uuid AND p.deleted_at IS NULL AND c.deleted_at IS NULL
          RETURNING c.id::text, c.name, p.id::text AS old, p.parent_id::text AS neu`;
        for (const p of promoted) changes.push({ type: 'NODE_MOVED', id: p.id, name: p.name, from: p.old, to: p.neu });
        await tx.$executeRaw`
          UPDATE hierarchy_nodes SET deleted_at = now(), version = version + 1
           WHERE level_id = ${level.id}::uuid AND deleted_at IS NULL`;
        await tx.$executeRaw`
          UPDATE hierarchy_levels SET removed_at = now(), active = false, version = version + 1
           WHERE id = ${level.id}::uuid`;
        for (const n of nodes)
          changes.push({ type: 'NODE_REMOVED', id: n.id, name: n.name, from: n.parent_id, to: null });
        changes.push({
          type: 'LEVEL_REMOVED',
          id: level.id,
          name: level.labels?.en ?? level.key,
          from: null,
          to: null,
        });
        impact.nodesRemoved = nodes.length;
        impact.nodesMoved = promoted.length;
        removedNodeIds = [...removed];
        touchedNodes.push(...removedNodeIds, ...promoted.map((p) => p.id));
        summary = `${collapse ? 'Level collapsed' : 'Level removed'}: ${level.key} (${nodes.length} nodes, ${moved.size} people reassigned, ${promoted.length} nodes promoted)`;
        break;
      }
    }

    // Closure in SQL, same transaction (whole tree: restructures touch every path through a level).
    if (req.operation !== 'ADD_BOTTOM_LEVEL') {
      await tx.$executeRaw`SET LOCAL statement_timeout = 0`;
      await closureRebuildTree(tx, auth.tenantId, treeKey);
      if (touchedNodes.length) {
        await historize(tx, auth.tenantId, Prisma.sql`n.id = ANY(${touchedNodes}::uuid[])`);
      }
    }

    // Impact: people, scope loss, quotas.
    const sizesAfter = await this.subtreeSizes(tx, treeKey);
    let losing = 0;
    for (const [u, n] of sizesBefore) if ((sizesAfter.get(u) ?? 0) < n) losing++;
    impact.usersLosingScope = losing;
    const anchored = new Set([...sizesBefore.keys(), ...sizesAfter.keys()]);
    impact.usersAffected = req.operation === 'ADD_BOTTOM_LEVEL' ? 0 : new Set([...usersMoved, ...anchored]).size;
    const fresh: Violation[] = newViolations(violationsBefore, await treeViolations(tx, treeKey));
    impact.quotaViolations = fresh;
    if (from > ctx.today) {
      impact.warnings.push({
        code: 'FUTURE_START',
        message: 'The structure changes now; assignments switch on the start date',
        params: { effectiveFrom: from },
      });
    }
    if (!opts.dryRun) {
      if (fresh.length) throw quotaError(fresh[0]!);
      if (req.operation !== 'ADD_BOTTOM_LEVEL') {
        // Every visible set in the tree may have changed (depths shift): re-bind the sync cursors of its people.
        await bumpUsers(
          tx,
          Prisma.sql`SELECT DISTINCT a.user_id FROM node_user_assignments a WHERE a.tree_key = ${treeKey}
                      AND (a.effective_to IS NULL OR a.effective_to >= ${addDays(from, -1)}::date)`,
        );
      }
    }
    return { impact, changes, removedNodeIds, summary, levelsBefore };
  }
}
