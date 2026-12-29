import { seesAll } from '../rbac/scope.service.js';
import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import type { DiffChange, RestructureImpact, RestructureRequest } from '../contracts/hierarchy.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { PERM } from '../rbac/permission-keys.js';
import { type Ctx, HierarchyService } from './hierarchy.service.js';
import {
  assertLevelCount,
  newViolations,
  quotaDays,
  quotaError,
  treeViolations,
  type Violation,
} from './hierarchy-quotas.js';
import { removedNodeStarts } from './back-dated.js';
import { bumpUsers, liveLevels, restructureHistory, TERRITORY_TREE, validOn } from './hierarchy-sql.js';

const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_DIFF = 500;
/** Bounded per-statement timeout for the closure rebuild of a restructure (code review L13), below the tx timeout. */
const REBUILD_STATEMENT_TIMEOUT = '170s';

type Plan = {
  impact: RestructureImpact;
  changes: DiffChange[];
  removedNodeIds: string[];
  summary: string;
  params: Record<string, unknown>;
  quotaRows: { before: QuotaRowRef[]; after: QuotaRowRef[] } | null;
  levelsBefore: { id: string | null; key: string; labels: Record<string, string> }[];
};
type QuotaRowRef = { levelOrder: number; levelName: string | null };

/**
 * Canonical JSON (sorted keys) of the request without its token and its `reason` — what a preview token is bound to.
 * The reason is the audit text of the apply, not part of the reviewed change: apply may carry a different non-empty
 * reason than the preview (client review H3 — the web previews once). Actor, expiry, single use and the tree version
 * are still checked on apply.
 */
export function paramsHash(req: RestructureRequest): string {
  const { previewToken: _t, reason: _r, ...rest } = req;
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

const invalid = (message: string, path: string, reason: string, extra: Record<string, unknown> = {}) =>
  new AppError('VALIDATION_FAILED', message, [{ path, message: reason, reason, ...extra }]);

/** Overlap of two inclusive day ranges (null end = open). */
const overlaps = (aFrom: IsoDay, aTo: IsoDay | null, bFrom: IsoDay, bTo: IsoDay | null) =>
  aFrom <= (bTo ?? '9999-12-31') && bFrom <= (aTo ?? '9999-12-31');

/**
 * Restructuring (PHASE5_CONTRACT §6): ADD_BOTTOM_LEVEL, INSERT_MIDDLE_LEVEL, COLLAPSE_MIDDLE_LEVEL, REMOVE_LEVEL.
 * Preview runs the very same code inside a SAVEPOINT that is rolled back, so the impact it shows is exactly what apply
 * will do; apply needs the preview token (15 min, bound to the tree version, the request body (reason excepted) AND the actor). One
 * transaction under the organization's hierarchy lock; closure rebuilt in SQL; old assignments closed (effective_to =
 * start − 1), new ones opened set-based; quota rows follow their level positions; structure history,
 * restructure_operations + hierarchy_versions snapshot; versions bumped; outbox `hierarchy.nodes_removed` (escalation
 * rule from the tree's settings) for the pending-approval consumer (Phase 6). Structure changes take effect at once:
 * a future `effectiveFrom` is refused (code review H3). A past `effectiveFrom` (Phase 11, §2.8) also back-dates the
 * structure: the history of the touched nodes is cut at that day (never before a node existed) and the closure
 * history of the tree is rebuilt from it.
 */
@Injectable()
export class RestructureService {
  constructor(
    private readonly h: HierarchyService,
    private readonly prisma: PrismaService,
  ) {}

  async preview(auth: AuthContext, treeKey: string, req: RestructureRequest) {
    this.h.assertOrgScope(auth, PERM.hierarchyRestructure);
    await this.h.refreshStats();
    return this.h.run(
      auth,
      async (ctx) => {
        await this.h.lock(ctx);
        const tree = await this.h.tree(ctx.tx, treeKey);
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

  async apply(auth: AuthContext, treeKey: string, req: RestructureRequest) {
    this.h.assertOrgScope(auth, PERM.hierarchyRestructure);
    if (!req.previewToken) {
      throw new AppError('VALIDATION_FAILED', 'Preview first: apply needs the preview token', [
        { path: 'previewToken', message: 'required', reason: 'PREVIEW_REQUIRED' },
      ]);
    }
    await this.h.refreshStats();
    const started = Date.now();
    let accepted: { treeVersion: number } | null = null;
    try {
      return await this.h.run(
        auth,
        async (ctx) => {
          const { tx } = ctx;
          await this.h.lock(ctx);
          const tree = await this.h.tree(tx, treeKey);
          const pv = await tx.restructurePreview.findUnique({ where: { id: req.previewToken! } });
          const stale =
            !pv ||
            pv.treeKey !== treeKey ||
            pv.actorUserId !== auth.userId ||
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
          accepted = { treeVersion: tree.version };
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
            params: { ...plan.params, operation: req.operation, restructureOperationId: opId },
            reason: req.reason,
            before: { levels: plan.levelsBefore, quotaRows: plan.quotaRows?.before },
            after: {
              levels: levelsAfter.map((l) => ({ id: l.id, key: l.key })),
              impact: plan.impact,
              quotaRows: plan.quotaRows?.after,
            },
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
              quotaRows: plan.quotaRows,
            } as unknown as Prisma.InputJsonValue,
            payload: { operation: req.operation, impact: plan.impact },
          });
          if (plan.removedNodeIds.length) {
            // Pending approvals on removed nodes escalate by the tree's rule (data: hierarchy_trees.settings,
            // F.4 default PARENT_THEN_ORG_ADMIN). Approvals arrive in Phase 6: the consumer applies it (GAPS).
            const settings = (tree.settings ?? {}) as Record<string, unknown>;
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
                  escalation: (settings.removedNodeEscalation as string | undefined) ?? null,
                  customers: req.operation === 'REMOVE_LEVEL' ? req.reassign.customers : null,
                  openItems:
                    req.operation === 'REMOVE_LEVEL'
                      ? req.reassign.openItems
                      : ((settings.openItems as string | undefined) ?? null),
                },
              },
            });
          }
          return this.operationView(tx, opId, version);
        },
        300_000,
      );
    } catch (e) {
      // The apply transaction rolled back entirely. Record the failed attempt (append-only, separate transaction) once
      // the token was accepted — stale tokens and validation errors are the client's to fix (code review L12).
      if (accepted) await this.recordFailure(auth, treeKey, req, e, accepted, Date.now() - started);
      throw e;
    }
  }

  private async recordFailure(
    auth: AuthContext,
    treeKey: string,
    req: RestructureRequest,
    e: unknown,
    accepted: { treeVersion: number },
    durationMs: number,
  ) {
    const code = e instanceof AppError ? e.code : 'INTERNAL_ERROR';
    const details = e instanceof AppError ? e.details : undefined;
    const reason =
      details && typeof details === 'object' && !Array.isArray(details) && 'reason' in details
        ? String(details.reason)
        : null;
    try {
      await this.prisma.withTenant(auth.tenantId, async (tx) => {
        const impact = emptyImpact();
        impact.warnings.push({ code: 'APPLY_FAILED', message: code, params: { code, reason } });
        await tx.restructureOperation.create({
          data: {
            tenantId: auth.tenantId,
            treeKey,
            operation: req.operation,
            params: req,
            impact: impact as unknown as Prisma.InputJsonValue,
            status: 'FAILED',
            reason: req.reason,
            actorUserId: auth.userId,
            treeVersionBefore: accepted.treeVersion,
            treeVersionAfter: accepted.treeVersion,
            durationMs,
          },
        });
      });
    } catch (err) {
      logger.error({ err, tenantId: auth.tenantId }, 'could not record a failed restructure');
    }
  }

  /** Organization-wide only (security audit H2): other callers get 404, as for any record outside their scope. */
  async operation(auth: AuthContext, id: string) {
    if (!seesAll(this.h.visible(auth, PERM.hierarchyView))) {
      throw new AppError('NOT_FOUND', 'Restructure operation not found');
    }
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

  /**
   * Start day of the new assignments: today by default; earlier needs the back-date permission; LATER is refused —
   * the structure changes at once, so future-dated reassignments would leave people on removed nodes (code review
   * H3; decision 2026-12-15: refuse, no scheduling).
   */
  private startDay(ctx: Ctx, req: RestructureRequest): IsoDay {
    const from = req.effectiveFrom ?? ctx.today;
    if (from > ctx.today) {
      throw invalid(
        'A restructure takes effect today; future-dated restructures are not supported',
        'effectiveFrom',
        'FUTURE_RESTRUCTURE_NOT_SUPPORTED',
      );
    }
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
   * Quota rows (tenant_hierarchy_quotas, keyed by level POSITION) follow their level when a level is inserted or
   * removed (code review H6, decision 2026-12-15): rows at / below an inserted position move down one, the row of a
   * removed level is deleted and the rows below move up. Same transaction, recorded in the restructure audit.
   */
  private async rekeyQuotas(
    tx: Tx,
    treeKey: string,
    position: number,
    op: 'insert' | 'remove',
  ): Promise<{ before: QuotaRowRef[]; after: QuotaRowRef[] }> {
    const read = async () =>
      (await tx.tenantHierarchyQuota.findMany({ where: { treeKey }, orderBy: { levelOrder: 'asc' } })).map((q) => ({
        levelOrder: q.levelOrder,
        levelName: q.levelName,
      }));
    const before = await read();
    if (op === 'remove') await tx.tenantHierarchyQuota.deleteMany({ where: { treeKey, levelOrder: position } });
    const first = op === 'insert' ? position : position + 1;
    const delta = op === 'insert' ? 1 : -1;
    // Two steps (out of the way, then back) so the (tenant, tree, level_order) unique index never collides mid-way.
    await tx.$executeRaw`UPDATE tenant_hierarchy_quotas SET level_order = level_order + 100000, updated_at = now()
                          WHERE tree_key = ${treeKey} AND level_order >= ${first}`;
    await tx.$executeRaw`UPDATE tenant_hierarchy_quotas SET level_order = level_order - 100000 + ${delta}
                          WHERE tree_key = ${treeKey} AND level_order >= 100000`;
    return { before, after: await read() };
  }

  /**
   * Moves every assignment (valid on / after `from`) of the given nodes to a target node, set-based (code review M6):
   * one query reads the rows, the plan is computed in memory, then one UPDATE closes, one INSERT opens.
   *  - Old rows end the day before their new start (rows that already had a future end are capped — the only edit
   *    of a closed row, recorded in the restructure; security audit L4).
   *  - Primaries are processed first and are NEVER dropped (code review H4): a secondary of the same person on the
   *    target node is closed so the primary can open there; a secondary meeting an existing / newly opened row of
   *    the same person on the target is merged into it.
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
    /** per removed node: the first day of the new place (back-dated: later than `from` where it was really true later) */
    startOf: ReadonlyMap<string, IsoDay> = new Map(),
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
         AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)
       ORDER BY a.is_primary DESC, a.user_id, a.effective_from, a.id`;
    if (!rows.length) return new Set();
    const plans = rows
      .map((r) => {
        const eff = dateToDay(r.effective_from);
        const first = startOf.get(r.node_id) ?? from;
        return {
          r,
          start: eff > first ? eff : first,
          end: r.effective_to ? dateToDay(r.effective_to) : null,
          target: targetOf({ userId: r.user_id, nodeId: r.node_id }),
        };
      })
      // a placement that ends before its new place would count stays as it is (P11-B29)
      .filter((p) => p.end === null || p.end >= p.start);
    if (!plans.length) return new Set();
    const movedIds = new Set(plans.map((p) => p.r.id));
    const existing = (
      await tx.$queryRaw<
        {
          id: string;
          user_id: string;
          node_id: string;
          role_id: string | null;
          is_primary: boolean;
          effective_from: Date;
          effective_to: Date | null;
        }[]
      >`
        SELECT a.id::text, a.user_id::text, a.node_id::text, a.role_id::text, a.is_primary, a.effective_from, a.effective_to
          FROM node_user_assignments a
         WHERE a.user_id = ANY(${[...new Set(rows.map((r) => r.user_id))]}::uuid[])
           AND a.node_id = ANY(${[...new Set(plans.map((p) => p.target))]}::uuid[])
           AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)
           AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)`
    )
      .filter((e) => !movedIds.has(e.id))
      .map((e) => ({
        id: e.id,
        user: e.user_id,
        node: e.node_id,
        role: e.role_id,
        primary: e.is_primary,
        from: dateToDay(e.effective_from),
        to: e.effective_to ? dateToDay(e.effective_to) : null,
      }));
    const closeIds: string[] = [];
    const closeTo: string[] = [];
    const opened = new Map<string, { from: IsoDay; to: IsoDay | null }[]>();
    const open = {
      node: [] as string[],
      user: [] as string[],
      role: [] as string[],
      primary: [] as boolean[],
      from: [] as string[],
      to: [] as string[],
    };
    const moved = new Set<string>();
    // what is left of a secondary that gave way to a primary: placed again on the days no other row covers
    const rest: typeof plans = [];
    const place = (
      user: string,
      name: string,
      target: string,
      role: string | null,
      primary: boolean,
      from: IsoDay,
      to: IsoDay | null,
    ) => {
      const key = `${user}|${target}`;
      opened.set(key, [...(opened.get(key) ?? []), { from, to }]);
      open.node.push(target);
      open.user.push(user);
      open.role.push(role ?? '');
      open.primary.push(primary);
      open.from.push(from);
      open.to.push(to ?? '');
      impact.assignmentsOpened++;
      changes.push({ type: 'ASSIGNMENT_OPENED', id: null, name, from: null, to: target, userId: user });
    };
    const placeFree = (p: (typeof plans)[number]) => {
      const busy = [
        ...(opened.get(`${p.r.user_id}|${p.target}`) ?? []),
        ...existing.filter((e) => e.user === p.r.user_id && e.node === p.target),
      ]
        .filter((o) => overlaps(o.from, o.to, p.start, p.end))
        .sort((a, b) => (a.from < b.from ? -1 : 1));
      let at: IsoDay | null = p.start;
      for (const b of busy) {
        if (at === null) break;
        if (b.from > at) place(p.r.user_id, p.r.user_name, p.target, p.r.role_id, false, at, addDays(b.from, -1));
        at = b.to === null ? null : b.to >= at ? addDays(b.to, 1) : at;
      }
      if (at !== null && (p.end === null || at <= p.end))
        place(p.r.user_id, p.r.user_name, p.target, p.r.role_id, false, at, p.end);
    };
    let restDone = false;
    for (const p of plans) {
      const { r, start, end, target } = p;
      if (!r.is_primary && !restDone) {
        restDone = true;
        rest.forEach(placeFree);
      }
      closeIds.push(r.id);
      closeTo.push(addDays(start, -1));
      impact.assignmentsClosed++;
      changes.push({
        type: 'ASSIGNMENT_CLOSED',
        id: r.id,
        name: r.user_name,
        from: r.node_id,
        to: null,
        userId: r.user_id,
      });
      moved.add(r.user_id);
      if (!r.is_primary) {
        placeFree(p);
        continue;
      }
      const clash = existing.filter(
        (e) => e.user === r.user_id && e.node === target && overlaps(e.from, e.to, start, end),
      );
      for (const e of clash) {
        closeIds.push(e.id);
        closeTo.push(addDays(e.from >= start ? e.from : start, -1));
        impact.assignmentsClosed++;
        changes.push({
          type: 'ASSIGNMENT_CLOSED',
          id: e.id,
          name: r.user_name,
          from: e.node,
          to: null,
          userId: r.user_id,
        });
        rest.push({
          r: { ...r, role_id: e.role, is_primary: false },
          start: e.from > start ? e.from : start,
          end: e.to,
          target,
        });
        // its days before the primary stay in the database, so they still count
        if (e.from < start) e.to = addDays(start, -1);
        else existing.splice(existing.indexOf(e), 1);
      }
      place(r.user_id, r.user_name, target, r.role_id, true, start, end);
    }
    if (!restDone) rest.forEach(placeFree);
    await tx.$executeRaw`
      UPDATE node_user_assignments a
         SET effective_to = m.t::date, ended_by = ${auth.userId}::uuid, end_reason = ${reason},
             version = a.version + 1, updated_at = now()
        FROM unnest(${closeIds}::uuid[], ${closeTo}::text[]) AS m(id, t)
       WHERE a.id = m.id`;
    if (open.node.length) {
      await tx.$executeRaw`
        INSERT INTO node_user_assignments
          (id, tenant_id, tree_key, node_id, user_id, role_id, is_primary, effective_from, effective_to, created_by,
           created_at, updated_at)
        SELECT gen_random_uuid(), ${auth.tenantId}::uuid, ${treeKey}, m.node, m.usr, NULLIF(m.role, '')::uuid, m.prim,
               m.f::date, NULLIF(m.t, '')::date, ${auth.userId}::uuid, now(), now()
          FROM unnest(${open.node}::uuid[], ${open.user}::uuid[], ${open.role}::text[], ${open.primary}::boolean[],
                      ${open.from}::text[], ${open.to}::text[]) AS m(node, usr, role, prim, f, t)`;
    }
    return moved;
  }

  /**
   * Explicit reassignment targets: active live nodes of the tree that survive the operation. `pathOf(i)` = the request
   * path of entry i (code review M10: real paths).
   */
  private async assertTargets(
    tx: Tx,
    treeKey: string,
    targets: string[],
    removed: Set<string>,
    pathOf: (i: number) => string,
  ) {
    if (!targets.length) return;
    const live = await tx.hierarchyNode.findMany({
      where: { id: { in: [...new Set(targets)] }, treeKey, deletedAt: null, status: 'ACTIVE' },
      select: { id: true },
    });
    const ok = new Set(live.map((n) => n.id));
    const bad = targets.findIndex((t) => !ok.has(t) || removed.has(t));
    if (bad >= 0) {
      throw invalid('Reassignment target must be an active node that stays', pathOf(bad), 'INVALID_TARGET');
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
    const days = await quotaDays(tx, treeKey, [from]);
    const violationsBefore = await treeViolations(tx, treeKey, days);
    const sizesBefore = await this.subtreeSizes(tx, treeKey);
    const touchedNodes: string[] = [];
    let removedNodeIds: string[] = [];
    let summary = '';
    let params: Record<string, unknown> = {};
    let quotaRows: Plan['quotaRows'] = null;
    const usersMoved = new Set<string>();
    const levelIndex = (id: string, path: string) => {
      const i = levels.findIndex((l) => l.id === id);
      if (i < 0) throw new AppError('NOT_FOUND', 'Level not found', { path });
      return i;
    };

    switch (req.operation) {
      case 'ADD_BOTTOM_LEVEL': {
        const id = await this.h.addBottomLevel(ctx, treeKey, req.level);
        changes.push({ type: 'LEVEL_ADDED', id, name: req.level.labels.en ?? req.level.key, from: null, to: null });
        summary = `Level ${req.level.key} added at the bottom`;
        params = { levelId: id, levelKey: req.level.key, labels: req.level.labels };
        break;
      }

      case 'INSERT_MIDDLE_LEVEL': {
        const ai = levelIndex(req.aboveLevelId, 'aboveLevelId');
        const below = levels[ai + 1];
        if (!below) {
          throw invalid('The level has no level below it; use ADD_BOTTOM_LEVEL', 'aboveLevelId', 'BOTTOM_LEVEL');
        }
        await assertLevelCount(tx, treeKey, ctx.tenant.maxHierarchyLevels, 1);
        if (levels.some((l) => l.key === req.level.key)) {
          throw new AppError('DUPLICATE', 'A level with this key already exists', { field: 'level.key' });
        }
        const children = await tx.$queryRaw<{ id: string; parent_id: string | null; name: string }[]>`
          SELECT n.id::text, n.parent_id::text, n.name FROM hierarchy_nodes n
            JOIN hierarchy_nodes p ON p.id = n.parent_id
           WHERE n.level_id = ${below.id}::uuid AND n.deleted_at IS NULL AND p.level_id = ${req.aboveLevelId}::uuid`;
        // Children of the upper level that skip the next level (allowSkipLevels) keep their parent (code review L5).
        const [skip] = await tx.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM hierarchy_nodes n JOIN hierarchy_nodes p ON p.id = n.parent_id
           WHERE p.level_id = ${req.aboveLevelId}::uuid AND n.deleted_at IS NULL AND n.level_id <> ${below.id}::uuid`;
        if ((skip?.n ?? 0) > 0) {
          impact.warnings.push({
            code: 'SKIP_LEVEL_CHILDREN_UNCHANGED',
            message: 'Child nodes that skip the next level keep their parent',
            params: { count: skip!.n },
          });
        }
        const childById = new Map(children.map((c) => [c.id, c]));
        const seen = new Set<string>();
        for (const [gi, g] of req.grouping.entries()) {
          const parents = new Set<string | null>();
          for (const [ci, cid] of g.childNodeIds.entries()) {
            const c = childById.get(cid);
            if (!c) {
              throw invalid('Not a child node of the upper level', `grouping.${gi}.childNodeIds.${ci}`, 'NOT_A_CHILD');
            }
            if (seen.has(cid)) {
              throw invalid('A child node is in two groups', `grouping.${gi}.childNodeIds.${ci}`, 'DUPLICATE_CHILD');
            }
            seen.add(cid);
            parents.add(c.parent_id);
          }
          if (parents.size !== 1) {
            throw invalid(
              'All children of one new node must share the same parent',
              `grouping.${gi}.childNodeIds`,
              'MIXED_PARENTS',
            );
          }
        }
        if (seen.size !== children.length) {
          const missing = children.filter((c) => !seen.has(c.id)).map((c) => c.id);
          throw invalid('Every child of the upper level must be placed (no orphans)', 'grouping', 'MISSING_CHILDREN', {
            count: missing.length,
            childNodeIds: missing.slice(0, 100),
          });
        }
        const codes = req.grouping.map((g) => g.newNode.code.toLowerCase());
        const dupAt = codes.findIndex((c, i) => codes.indexOf(c) !== i);
        if (dupAt >= 0) {
          throw new AppError('DUPLICATE', 'Two new nodes have the same code', {
            field: `grouping.${dupAt}.newNode.code`,
          });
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
          await tx.$executeRaw`
            UPDATE hierarchy_levels l SET level_order = m.o
              FROM unnest(${levels.map((l) => l.id)}::uuid[], ${levels.map((_, i) => (i + 1) * 10)}::int[]) AS m(id, o)
             WHERE l.id = m.id`;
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
        quotaRows = await this.rekeyQuotas(tx, treeKey, ai + 2, 'insert');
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
        params = {
          levelId: level.id,
          levelKey: req.level.key,
          labels: req.level.labels,
          aboveLevelId: req.aboveLevelId,
          aboveLevelKey: levels[ai]!.key,
          nodesCreated: newIds.length,
          nodesMoved: childIds.length,
        };
        break;
      }

      case 'COLLAPSE_MIDDLE_LEVEL':
      case 'REMOVE_LEVEL': {
        const li = levelIndex(req.levelId, 'levelId');
        const level = levels[li]!;
        const collapse = req.operation === 'COLLAPSE_MIDDLE_LEVEL';
        const isBottom = li === levels.length - 1;
        if (collapse && (li === 0 || isBottom)) {
          throw invalid('Only a middle level can be collapsed', 'levelId', li === 0 ? 'TOP_LEVEL' : 'BOTTOM_LEVEL');
        }
        if (levels.length === 1) {
          throw invalid('The last level of a tree cannot be removed', 'levelId', 'LAST_LEVEL');
        }
        const nodes = await tx.$queryRaw<
          { id: string; parent_id: string | null; name: string; parent_active: boolean }[]
        >`
          SELECT n.id::text, n.parent_id::text, n.name, COALESCE(p.status = 'ACTIVE' AND p.deleted_at IS NULL, false) AS parent_active
            FROM hierarchy_nodes n LEFT JOIN hierarchy_nodes p ON p.id = n.parent_id
           WHERE n.level_id = ${level.id}::uuid AND n.deleted_at IS NULL`;
        const removed = new Set(nodes.map((n) => n.id));
        const parentOf = new Map(nodes.map((n) => [n.id, n.parent_active ? n.parent_id : null]));
        const explicit = collapse ? (req.reassign ?? []) : req.reassign.users;
        const prefix = collapse ? 'reassign' : 'reassign.users';
        const dupUser = explicit.findIndex((r, i) => explicit.findIndex((x) => x.userId === r.userId) !== i);
        if (dupUser >= 0) {
          throw invalid('A person is listed twice', `${prefix}.${dupUser}.userId`, 'DUPLICATE_USER');
        }
        await this.assertTargets(
          tx,
          treeKey,
          explicit.map((r) => r.toNodeId),
          removed,
          (i) => `${prefix}.${i}.toNodeId`,
        );
        if (req.operation === 'REMOVE_LEVEL') {
          const customers = req.reassign.customers;
          if (customers.startsWith('NODE:')) {
            await this.assertTargets(tx, treeKey, [customers.slice(5)], removed, () => 'reassign.customers');
          }
        }
        const byUser = new Map(explicit.map((r) => [r.userId, r.toNodeId]));
        // People on the removed nodes: explicit target, else the (active) parent node (bottom level / collapse).
        const people = await tx.$queryRaw<{ user_id: string; node_id: string }[]>`
          SELECT DISTINCT a.user_id::text, a.node_id::text FROM node_user_assignments a
           WHERE a.node_id = ANY(${[...removed]}::uuid[])
             AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)
             AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)`;
        const onLevel = new Set(people.map((p) => p.user_id));
        const stray = explicit.findIndex((r) => !onLevel.has(r.userId));
        if (stray >= 0) {
          throw invalid('This person is not on the level being removed', `${prefix}.${stray}.userId`, 'NOT_ON_LEVEL');
        }
        const needExplicit = req.operation === 'REMOVE_LEVEL' && !isBottom;
        const missing = people.filter((p) => !byUser.has(p.user_id) && (needExplicit || !parentOf.get(p.node_id)));
        if (missing.length) {
          const userIds = [...new Set(missing.map((m) => m.user_id))];
          const shown = userIds.slice(0, 100);
          // client review M7: names for the reassignment form (same first 100 people as userIds)
          const named = await tx.user.findMany({ where: { id: { in: shown } }, select: { id: true, name: true } });
          const nameOf = new Map(named.map((u) => [u.id, u.name]));
          throw invalid('Choose a new node for every person on the removed level', prefix, 'REASSIGNMENT_REQUIRED', {
            count: userIds.length,
            userIds: shown,
            names: shown.map((id) => ({ userId: id, name: nameOf.get(id) ?? '' })),
          });
        }
        // P11-B29: back-dated, a person's new place counts from the day the structure it replaces was really true
        const startOf =
          from < ctx.today
            ? await removedNodeStarts(tx, auth.tenantId, treeKey, [...removed], from, ctx.today)
            : new Map<string, IsoDay>();
        const peopleLater = people.filter((p) => (startOf.get(p.node_id) ?? from) > from);
        if (peopleLater.length) {
          const named = await tx.user.findMany({
            where: { id: { in: [...new Set(peopleLater.map((p) => p.user_id))].slice(0, 100) } },
            select: { id: true, name: true },
          });
          const nameOf = new Map(named.map((u) => [u.id, u.name]));
          impact.warnings.push({
            code: 'BACK_DATE_PEOPLE_LATER',
            message:
              'Some people can move to their new place only from a later day than the one asked: until then their old place holds',
            params: {
              askedFrom: from,
              count: new Set(peopleLater.map((p) => p.user_id)).size,
              // the first 100, earliest day first
              people: peopleLater
                .map((p) => ({
                  userId: p.user_id,
                  name: nameOf.get(p.user_id) ?? '',
                  nodeId: p.node_id,
                  from: startOf.get(p.node_id)!,
                }))
                .sort((a, b) => (a.from === b.from ? a.userId.localeCompare(b.userId) : a.from.localeCompare(b.from)))
                .slice(0, 100),
            },
          });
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
          startOf,
        );
        moved.forEach((u) => usersMoved.add(u));
        // Children of removed nodes are promoted to the grandparent (top level removed → they become roots).
        const promoted = await tx.$queryRaw<{ id: string; name: string; old: string; neu: string | null }[]>`
          UPDATE hierarchy_nodes c SET parent_id = p.parent_id, version = c.version + 1, updated_at = now()
            FROM hierarchy_nodes p
           WHERE c.parent_id = p.id AND p.level_id = ${level.id}::uuid AND p.deleted_at IS NULL AND c.deleted_at IS NULL
          RETURNING c.id::text, c.name, p.id::text AS old, p.parent_id::text AS neu`;
        for (const p of promoted) changes.push({ type: 'NODE_MOVED', id: p.id, name: p.name, from: p.old, to: p.neu });
        if (treeKey === TERRITORY_TREE) {
          // Phase 7: customers and beats on removed territory nodes move to the rule's node (PARENT = the active
          // parent; NODE:<id>); customers keep their history (assignment row + REASSIGNED history).
          const rule = req.operation === 'REMOVE_LEVEL' ? req.reassign.customers : 'PARENT';
          const fixed = rule.startsWith('NODE:') ? rule.slice(5) : null;
          const work = await moveTerritoryWork(
            tx,
            auth,
            [...removed],
            (id) => fixed ?? parentOf.get(id) ?? null,
            req.reason,
          );
          if (work.customers || work.beats)
            impact.warnings.push({
              code: 'CUSTOMERS_MOVED',
              message: 'Customers and beats on the removed nodes move to the chosen node',
              params: { customers: rule, count: work.customers, beats: work.beats },
            });
        }
        // Phase 8: node-level month plans, targets and target shares of removed nodes follow the open-items rule (PARENT).
        const planning = await movePlanningWork(tx, auth, [...removed], (id) => parentOf.get(id) ?? null, req.reason);
        if (planning.plans || planning.targets || planning.tasks || planning.kept)
          impact.warnings.push({
            code: planning.kept ? 'PLANNING_WORK_KEPT' : 'PLANNING_WORK_MOVED',
            message: planning.kept
              ? 'Some plans or targets of the removed nodes could not move (the parent already has them): re-allocate them'
              : 'Plans, targets and open tasks of the removed nodes move to the parent node',
            params: { openItems: 'PARENT', ...planning },
          });
        await tx.$executeRaw`
          UPDATE hierarchy_nodes SET deleted_at = now(), version = version + 1
           WHERE level_id = ${level.id}::uuid AND deleted_at IS NULL`;
        await tx.$executeRaw`
          UPDATE hierarchy_levels SET removed_at = now(), active = false, version = version + 1
           WHERE id = ${level.id}::uuid`;
        quotaRows = await this.rekeyQuotas(tx, treeKey, li + 1, 'remove');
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
        params = {
          levelId: level.id,
          levelKey: level.key,
          labels: level.labels ?? {},
          nodesRemoved: nodes.length,
          nodesPromoted: promoted.length,
          peopleReassigned: moved.size,
        };
        break;
      }
    }

    // Closure in SQL, same transaction (whole tree: restructures touch every path through a level).
    if (req.operation !== 'ADD_BOTTOM_LEVEL') {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = '${REBUILD_STATEMENT_TIMEOUT}'`);
      // Phase 11 (§13.B2): a back-dated restructure restates what it changes from its day on — node by node later
      // where that day would leave a node without its ancestors or make a cycle (named in the preview) — and
      // rebuilds the closure history of the nodes below from there
      const { later } = await restructureHistory(
        tx,
        auth.tenantId,
        treeKey,
        touchedNodes,
        from < ctx.today ? from : null,
        {
          dryRun: opts.dryRun,
          today: ctx.today,
        },
      );
      if (later.length)
        impact.warnings.push({
          code: 'BACK_DATE_LATER',
          message: 'Some nodes can change only from a later day than the one asked: until then their old place holds',
          params: {
            askedFrom: from,
            count: later.length,
            // the first 100, earliest day first
            nodes: later.slice(0, 100).map((l) => ({ nodeId: l.nodeId, code: l.code, from: l.from, reason: l.reason })),
          },
        });
    }

    // Impact: people, scope loss, quotas (every quota day, stable violation keys).
    const sizesAfter = await this.subtreeSizes(tx, treeKey);
    let losing = 0;
    for (const [u, n] of sizesBefore) if ((sizesAfter.get(u) ?? 0) < n) losing++;
    impact.usersLosingScope = losing;
    const anchored = new Set([...sizesBefore.keys(), ...sizesAfter.keys()]);
    impact.usersAffected = req.operation === 'ADD_BOTTOM_LEVEL' ? 0 : new Set([...usersMoved, ...anchored]).size;
    const fresh: Violation[] = newViolations(violationsBefore, await treeViolations(tx, treeKey, days));
    impact.quotaViolations = fresh;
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
    return { impact, changes, removedNodeIds, summary, params, quotaRows, levelsBefore };
  }
}

/**
 * Customers and beats of removed TERRITORY nodes → `target(node)` (null = no territory). Customers: version bump,
 * open assignment row closed + reopened with the new node, history REASSIGNED (source SYSTEM). Beats: territory moved,
 * version bump, history UPDATED.
 */
async function moveTerritoryWork(
  tx: Tx,
  auth: AuthContext,
  nodeIds: string[],
  target: (nodeId: string) => string | null,
  reason: string,
): Promise<{ customers: number; beats: number }> {
  if (!nodeIds.length) return { customers: 0, beats: 0 };
  const targets = nodeIds.map(target);
  const customers = await tx.$queryRaw<
    { id: string; version: number; old: string; neu: string | null; user_id: string | null }[]
  >`
    UPDATE customers c SET territory_node_id = m.neu, version = c.version + 1, updated_by = ${auth.userId}::uuid,
           updated_at = now()
      FROM unnest(${nodeIds}::uuid[], ${targets}::uuid[]) AS m(old, neu)
     WHERE c.territory_node_id = m.old AND c.deleted_at IS NULL
    RETURNING c.id::text, c.version, m.old::text, m.neu::text, c.assigned_user_id::text AS user_id`;
  if (customers.length) {
    const ids = customers.map((c) => c.id);
    const at = new Date();
    await tx.$executeRaw`UPDATE customer_assignments SET valid_to = ${at}
                          WHERE customer_id = ANY(${ids}::uuid[]) AND valid_to IS NULL`;
    await tx.$executeRaw`
      INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, territory_node_id, valid_from, reason, created_by)
      SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.id, m.u, m.n, ${at}, ${reason}, ${auth.userId}::uuid
        FROM unnest(${ids}::uuid[], ${customers.map((c) => c.user_id)}::uuid[], ${customers.map((c) => c.neu)}::uuid[]) AS m(id, u, n)
       WHERE m.u IS NOT NULL OR m.n IS NOT NULL`;
    await tx.$executeRaw`
      INSERT INTO customer_history (id, tenant_id, customer_id, version, action, changes, reason, source, actor_user_id)
      SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.id, m.v, 'REASSIGNED',
             jsonb_build_array(jsonb_build_object('field', 'territoryNodeId', 'from', m.old, 'to', m.neu)), ${reason}, 'SYSTEM',
             ${auth.userId}::uuid
        FROM unnest(${ids}::uuid[], ${customers.map((c) => c.version)}::int[], ${customers.map((c) => c.old)}::text[],
                    ${customers.map((c) => c.neu)}::text[]) AS m(id, v, old, neu)`;
  }
  const beats = await tx.$queryRaw<{ id: string; version: number; old: string; neu: string | null }[]>`
    UPDATE beats b SET territory_node_id = m.neu, version = b.version + 1, updated_by = ${auth.userId}::uuid, updated_at = now()
      FROM unnest(${nodeIds}::uuid[], ${targets}::uuid[]) AS m(old, neu)
     WHERE b.territory_node_id = m.old AND b.deleted_at IS NULL
    RETURNING b.id::text, b.version, m.old::text, m.neu::text`;
  for (const b of beats)
    await tx.$executeRaw`
      INSERT INTO beat_history (id, tenant_id, beat_id, version, action, changes, reason, actor_user_id)
      VALUES (gen_random_uuid(), ${auth.tenantId}::uuid, ${b.id}::uuid, ${b.version}, 'UPDATED',
              ${JSON.stringify({ territoryNodeId: { from: b.old, to: b.neu }, restructure: true })}::jsonb, ${reason},
              ${auth.userId}::uuid)`;
  return { customers: customers.length, beats: beats.length };
}

/**
 * Phase 8 (GAPS "plans, targets and open tasks in restructure impact"): node-level month plans and targets of removed
 * nodes move to `target(node)` (the open-items rule PARENT), with history. A target whose new node already holds a live
 * target of the same period and type, and every target share (allocation) given TO a removed node (its value returns to
 * the parent's share), stay where they are and are counted in `kept` — the manager re-allocates them (warning
 * PLANNING_WORK_KEPT); nothing is merged silently. People's own plans and shares follow the people, not the nodes.
 */
async function movePlanningWork(
  tx: Tx,
  auth: AuthContext,
  nodeIds: string[],
  target: (nodeId: string) => string | null,
  reason: string,
): Promise<{ plans: number; targets: number; tasks: number; kept: number }> {
  const pairs = nodeIds.map((id) => [id, target(id)] as const).filter((p): p is readonly [string, string] => !!p[1]);
  if (!nodeIds.length) return { plans: 0, targets: 0, tasks: 0, kept: 0 };
  const olds = pairs.map((p) => p[0]);
  const neus = pairs.map((p) => p[1]);
  const plans = await tx.$queryRaw<{ id: string; version: number; status: string; old: string; neu: string }[]>`
    UPDATE plans p SET node_id = m.neu, version = p.version + 1, updated_by = ${auth.userId}::uuid, updated_at = now()
      FROM unnest(${olds}::uuid[], ${neus}::uuid[]) AS m(old, neu)
     WHERE p.node_id = m.old AND p.deleted_at IS NULL
    RETURNING p.id::text, p.version, p.status, m.old::text, m.neu::text`;
  if (plans.length)
    await tx.$executeRaw`
      INSERT INTO plan_versions (id, tenant_id, plan_id, version, action, status, snapshot, reason, actor_user_id)
      SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.id, m.v, 'NODE_MOVED', m.s,
             jsonb_build_object('nodeId', jsonb_build_object('from', m.old, 'to', m.neu), 'restructure', true),
             ${reason}, ${auth.userId}::uuid
        FROM unnest(${plans.map((p) => p.id)}::uuid[], ${plans.map((p) => p.version)}::int[],
                    ${plans.map((p) => p.status)}::text[], ${plans.map((p) => p.old)}::text[],
                    ${plans.map((p) => p.neu)}::text[]) AS m(id, v, s, old, neu)`;
  const targets = await tx.$queryRaw<{ id: string; old: string; neu: string }[]>`
    UPDATE targets t SET node_id = m.neu, version = t.version + 1, updated_by = ${auth.userId}::uuid, updated_at = now()
      FROM unnest(${olds}::uuid[], ${neus}::uuid[]) AS m(old, neu)
     WHERE t.node_id = m.old AND t.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM targets x WHERE x.node_id = m.neu AND x.period_id = t.period_id
                          AND x.type_code = t.type_code AND x.deleted_at IS NULL)
    RETURNING t.id::text, m.old::text, m.neu::text`;
  const history = [
    ...targets.map((t) => ({ targetId: t.id, allocationId: null as string | null, old: t.old, neu: t.neu })),
  ];
  if (history.length)
    await tx.$executeRaw`
      INSERT INTO target_history (id, tenant_id, target_id, allocation_id, action, before, after, reason, actor_user_id)
      SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.t, m.a, 'NODE_MOVED', jsonb_build_object('nodeId', m.old),
             jsonb_build_object('nodeId', m.neu, 'restructure', true), ${reason}, ${auth.userId}::uuid
        FROM unnest(${history.map((x) => x.targetId)}::uuid[], ${history.map((x) => x.allocationId)}::uuid[],
                    ${history.map((x) => x.old)}::text[], ${history.map((x) => x.neu)}::text[]) AS m(t, a, old, neu)`;
  const [left] = await tx.$queryRaw<{ n: number }[]>`
    SELECT ((SELECT count(*) FROM targets WHERE node_id = ANY(${nodeIds}::uuid[]) AND deleted_at IS NULL)
          + (SELECT count(*) FROM target_allocations WHERE node_id = ANY(${nodeIds}::uuid[]) AND deleted_at IS NULL)
          + (SELECT count(*) FROM plans WHERE node_id = ANY(${nodeIds}::uuid[]) AND deleted_at IS NULL))::int AS n`;
  // Phase 9 (§7): open tasks tied to a removed territory node move with the open-items rule (history kept)
  const tasks = await tx.$queryRaw<{ id: string; old: string; neu: string | null }[]>`
    UPDATE tasks t SET territory_node_id = m.neu, version = t.version + 1, updated_at = now()
      FROM unnest(${nodeIds}::uuid[], ${nodeIds.map((id) => target(id))}::uuid[]) AS m(old, neu)
     WHERE t.territory_node_id = m.old AND t.closed_at IS NULL AND t.deleted_at IS NULL
    RETURNING t.id::text, m.old::text, m.neu::text`;
  if (tasks.length)
    await tx.$executeRaw`
      INSERT INTO task_history (id, tenant_id, task_id, kind, data, actor_user_id, source, comment)
      SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.id, 'UPDATED',
             jsonb_build_object('territoryNodeId', jsonb_build_object('from', m.old, 'to', m.neu), 'restructure', true),
             ${auth.userId}::uuid, 'SYSTEM', ${reason}
        FROM unnest(${tasks.map((x) => x.id)}::uuid[], ${tasks.map((x) => x.old)}::text[], ${tasks.map((x) => x.neu)}::text[])
          AS m(id, old, neu)`;
  return { plans: plans.length, targets: targets.length, tasks: tasks.length, kept: left?.n ?? 0 };
}
