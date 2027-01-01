import { Injectable, Optional } from '@nestjs/common';
import { UserLifecycleHooks } from '../common/lifecycle/user-lifecycle.js';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { addDays, dateToDay, dayToDate, type IsoDay, todayIn } from '../common/dates.js';
import { decodeCursor, encodeCursor } from './hierarchy-cursor.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  AssignmentCreateRequest,
  AssignmentEndRequest,
  FullTreeQuery,
  UserHierarchySummary,
  IntegrityCheckRequest,
  LevelCreateRequest,
  LevelUpdateRequest,
  NodeCreateRequest,
  NodeListQuery,
  NodeMoveRequest,
  NodeUpdateRequest,
  TransferRequest,
  TraversalQuery,
  UnplacedQuery,
} from '../contracts/hierarchy.js';
import { LevelSettings } from '../contracts/hierarchy.js';
import { Prisma, type Tenant } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { permissionAllowsChannel } from '../rbac/channel.js';
import { GatesService } from '../rbac/gates.service.js';
import { PERM, TREE_ACTION_BASE, type TreeAction, treeGate } from '../rbac/permission-keys.js';
import { escalation } from '../rbac/scope.js';
import { ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { assertLevelCount, guardQuotas, quotaUsage, treeViolations } from './hierarchy-quotas.js';
import {
  bumpAnchorsAbove,
  endOfDay,
  lockHierarchy,
  bumpUsers,
  closureCheck,
  closureInsertNode,
  closureMoveSubtree,
  closureRebuildTree,
  closureRemoveNode,
  historize,
  historyOn,
  liveLevels,
  ownScopedRecords,
  recomputeReportsTo,
  REPORTING_TREE,
  TERRITORY_TREE,
  validOn,
} from './hierarchy-sql.js';

export type Ctx = { tx: Tx; auth: AuthContext; tenant: Tenant; today: IsoDay };

type Labels = Record<string, string>;
const labelsOf = (j: unknown): Labels =>
  j && typeof j === 'object'
    ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};
const objOf = (j: unknown): Record<string, unknown> =>
  j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : {};

type NodeRow = {
  id: string;
  tree_key: string;
  level_id: string;
  parent_id: string | null;
  code: string;
  name: string;
  labels: unknown;
  status: 'ACTIVE' | 'INACTIVE';
  version: number;
  metadata: unknown;
  has_boundary: boolean;
  child_count: number;
  assignment_count: number;
  depth?: number;
};

type AssignmentRow = {
  id: string;
  tree_key: string;
  node_id: string;
  node_name: string;
  node_code: string;
  level_id: string;
  user_id: string;
  user_name: string;
  employee_code: string | null;
  role_id: string | null;
  role_name: string | null;
  is_primary: boolean;
  effective_from: Date;
  effective_to: Date | null;
  version: number;
};

export function nodeView(r: NodeRow) {
  return {
    id: r.id,
    treeKey: r.tree_key,
    levelId: r.level_id,
    parentId: r.parent_id,
    code: r.code,
    name: r.name,
    labels: labelsOf(r.labels),
    status: r.status,
    childCount: r.child_count,
    assignmentCount: r.assignment_count,
    version: r.version,
    metadata: objOf(r.metadata),
    hasBoundary: r.has_boundary,
    ...(r.depth !== undefined ? { depth: r.depth } : {}),
  };
}

export function assignmentView(r: AssignmentRow) {
  return {
    id: r.id,
    treeKey: r.tree_key,
    nodeId: r.node_id,
    nodeName: r.node_name,
    nodeCode: r.node_code,
    levelId: r.level_id,
    userId: r.user_id,
    userName: r.user_name,
    employeeCode: r.employee_code,
    roleId: r.role_id,
    roleName: r.role_name,
    isPrimary: r.is_primary,
    effectiveFrom: dateToDay(r.effective_from),
    effectiveTo: r.effective_to ? dateToDay(r.effective_to) : null,
    version: r.version,
  };
}

/** SELECT of live nodes (alias n) with child / assignment counts (assignments valid today). */
const NODE_SELECT = Prisma.sql`
  SELECT n.id::text, n.tree_key, n.level_id::text, n.parent_id::text, n.code, n.name, n.labels, n.status, n.version,
         n.metadata, (n.boundary IS NOT NULL) AS has_boundary,
         (SELECT count(*)::int FROM hierarchy_nodes c WHERE c.parent_id = n.id AND c.deleted_at IS NULL) AS child_count,
         (SELECT count(*)::int FROM node_user_assignments a WHERE a.node_id = n.id AND ${validOn('a')}) AS assignment_count`;

/**
 * Structure "as of" (alias h over the CTE `hs` of history rows valid at the instant; n = current row for labels):
 * child / assignment counts come from GROUP BY CTEs evaluated ONCE (code review H5), never per row.
 */
const historyCtes = (treeKey: string, at: Date, day: IsoDay) => Prisma.sql`
  hs AS MATERIALIZED (
    SELECT h.* FROM hierarchy_node_history h WHERE h.tree_key = ${treeKey} AND ${historyOn('h', at)}
  ), hkids AS (
    SELECT hs.parent_id, count(*)::int AS n FROM hs WHERE hs.parent_id IS NOT NULL GROUP BY hs.parent_id
  ), hasg AS (
    SELECT a.node_id, count(*)::int AS n FROM node_user_assignments a
     WHERE a.tree_key = ${treeKey} AND ${validOn('a', day)} GROUP BY a.node_id
  )`;
const HISTORY_SELECT = Prisma.sql`
  SELECT h.node_id::text AS id, h.tree_key, h.level_id::text, h.parent_id::text, h.code, h.name, n.labels, h.status,
         n.version, n.metadata, (n.boundary IS NOT NULL) AS has_boundary, COALESCE(k.n, 0) AS child_count,
         COALESCE(s.n, 0) AS assignment_count`;
const HISTORY_JOINS = Prisma.sql`JOIN hierarchy_nodes n ON n.id = h.node_id
  LEFT JOIN hkids k ON k.parent_id = h.node_id LEFT JOIN hasg s ON s.node_id = h.node_id`;

const ASSIGNMENT_SELECT = Prisma.sql`
  SELECT a.id::text, a.tree_key, a.node_id::text, n.name AS node_name, n.code AS node_code, n.level_id::text,
         a.user_id::text, u.full_name AS user_name, u.employee_code, a.role_id::text, r.name AS role_name,
         a.is_primary, a.effective_from, a.effective_to, a.version
    FROM node_user_assignments a
    JOIN hierarchy_nodes n ON n.id = a.node_id
    JOIN users u ON u.id = a.user_id
    LEFT JOIN roles r ON r.id = a.role_id`;

/**
 * Hierarchy engine (PHASE5_CONTRACT §1–§5, §7): trees, levels, nodes with the closure table, effective-dated
 * assignments, quotas, traversal (live and "as of"), unplaced people, history, integrity, position summary. Every
 * structural write: one transaction, tree lock, quota guard, closure in SQL, structure history, tree version +
 * hierarchy_versions row, derived reports_to, authz_version + config_version bump, scope_version of affected users,
 * audit with reason, outbox event.
 */
@Injectable()
export class HierarchyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly config: TenantConfigService,
    private readonly gates: GatesService,
    private readonly catalogue: PermissionCatalogueService,
    @Optional() private readonly lifecycle?: UserLifecycleHooks,
  ) {}

  // ───────────────────────────── plumbing ─────────────────────────────

  async run<T>(auth: AuthContext, fn: (ctx: Ctx) => Promise<T>, timeoutMs = 30_000): Promise<T> {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: auth.tenantId } });
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    return this.prisma.withTenant(auth.tenantId, (tx) => fn({ tx, auth, tenant, today: todayIn(tenant.timezone) }), {
      timeoutMs,
    });
  }

  /**
   * Statistics of the hierarchy tables refreshed when they drifted (hierarchy_closure_analyze, migration
   * 20270207200000): in a statement of its own BEFORE a whole-tree write opens its transaction — ANALYZE keeps its lock
   * until its transaction ends, so inside a restructure another organization's refresh would wait for the whole
   * restructure, and a rolled-back preview would lose the statistics but reset the change counter.
   */
  async refreshStats(): Promise<void> {
    await this.prisma.client.$queryRaw`SELECT hierarchy_closure_analyze()`;
  }

  /**
   * The organization-wide hierarchy lock (lockHierarchy). Every write takes it FIRST and only then reads the rows it
   * changes (code review H1): version / status / scope checks run on fresh rows.
   */
  async lock(ctx: Ctx): Promise<void> {
    await lockHierarchy(ctx.tx, ctx.auth.tenantId);
  }

  async tree(tx: Tx, key: string) {
    const t = await tx.hierarchyTree.findFirst({ where: { key } });
    if (!t) throw new AppError('NOT_FOUND', 'Tree not found');
    return t;
  }

  visible(auth: AuthContext, key: string): Visible {
    return this.scope.visible(auth, key);
  }

  /**
   * Keys of the request's actor that open `treeKey` for `action` (PHASE5_CONTRACT §11): the tree's platform gate
   * (`hierarchy.tree.<KEY>.<action>`; no gate → the hierarchy key alone), held AND allowed on the request channel.
   * Empty = no access to that tree (default-deny).
   */
  async heldTreeKeys(treeKey: string, action: TreeAction): Promise<{ held: string[]; anyOf: readonly string[] }> {
    const gate = await this.gates.anyOf(treeGate(treeKey, action));
    const anyOf = gate.length ? gate : [TREE_ACTION_BASE[action]];
    const req = RequestContext.get();
    const scopes = req?.scopes;
    if (!scopes) return { held: [], anyOf };
    const cat = await this.catalogue.load();
    const channel = req?.channel ?? 'WEB';
    const held = anyOf.filter((k) => {
      const e = cat.byKey.get(k);
      return scopes.has(k) && !!e && permissionAllowsChannel(e.channel, channel);
    });
    return { held, anyOf };
  }

  /**
   * Data scope for `action` on `treeKey`: the broadest scope among the held keys that open THAT tree (per permission,
   * CR-006 — a key that does not open the tree never contributes). No such key → 403 FORBIDDEN (`notFound`: 404, for
   * routes addressed by a node id — no existence oracle across trees).
   */
  async treeVisible(
    auth: AuthContext,
    treeKey: string,
    action: TreeAction,
    denied: 'forbidden' | 'notFound' = 'forbidden',
  ): Promise<Visible> {
    const { held, anyOf } = await this.heldTreeKeys(treeKey, action);
    if (!held.length) {
      if (denied === 'notFound') throw new AppError('NOT_FOUND', 'Node not found');
      throw new AppError('FORBIDDEN', 'You do not have access to this function', {
        permission: anyOf[0],
        anyOf: [...anyOf],
        treeKey,
      });
    }
    return this.scope.visible(auth, held, 'any');
  }

  /** Visible scope per tree the caller may view (tree-less lists show only those trees). */
  async viewableTrees<T extends { key: string }>(auth: AuthContext, trees: T[]): Promise<{ tree: T; v: Visible }[]> {
    const out: { tree: T; v: Visible }[] = [];
    for (const tree of trees) {
      const { held } = await this.heldTreeKeys(tree.key, 'view');
      if (held.length) out.push({ tree, v: this.scope.visible(auth, held, 'any') });
    }
    return out;
  }

  /** Whole-tree actions (levels, restructure, integrity) need the ORG scope for their permission. */
  assertOrgScope(auth: AuthContext, key: string): void {
    if (!seesAll(this.visible(auth, key))) {
      throw new AppError('FORBIDDEN', 'This action changes the whole tree and needs organization-wide scope', {
        reason: 'SCOPE_TOO_NARROW',
        permission: key,
      });
    }
  }

  private versionConflict(current: number) {
    return new AppError('CONFLICT', 'This item was changed by someone else. Reload and try again.', {
      reason: 'VERSION_CONFLICT',
      currentVersion: current,
    });
  }

  /** Conditional versioned node update (WHERE version): 0 rows → 409 VERSION_CONFLICT. */
  private async updateNodeVersioned(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.HierarchyNodeUpdateManyMutationInput,
  ) {
    const r = await tx.hierarchyNode.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    if (r.count !== 1) {
      const cur = await tx.hierarchyNode.findUnique({ where: { id }, select: { version: true } });
      throw this.versionConflict(cur?.version ?? version);
    }
  }

  /** Conditional versioned close of an OPEN assignment (WHERE version AND effective_to IS NULL). */
  private async closeAssignment(
    tx: Tx,
    id: string,
    version: number,
    data: { effectiveTo: Date; endedBy: string; endReason: string },
  ) {
    const r = await tx.nodeUserAssignment.updateMany({
      where: { id, version, effectiveTo: null },
      data: { ...data, version: { increment: 1 } },
    });
    if (r.count !== 1) {
      const cur = await tx.nodeUserAssignment.findUnique({ where: { id }, select: { version: true } });
      throw this.versionConflict(cur?.version ?? version);
    }
  }

  /**
   * Bookkeeping shared by every structural write: tree version + history row (action + structured params; the English
   * summary is kept for audit only), derived reports_to (limited to `affected` people / subtrees; whole organization
   * when omitted), authz / config versions, audit (reason) and outbox. Returns the new tree version.
   */
  async finishWrite(
    ctx: Ctx,
    w: {
      treeKey: string;
      action: string;
      entity: string;
      entityId: string;
      summary: string;
      params?: Record<string, unknown>;
      reason: string | null;
      before?: unknown;
      after?: unknown;
      sensitive?: boolean;
      restructureOperationId?: string;
      snapshot?: Prisma.InputJsonValue;
      payload?: Record<string, unknown>;
      affected?: { nodeIds?: string[]; userIds?: string[] };
    },
  ): Promise<number> {
    const { tx, auth } = ctx;
    const tree = await tx.hierarchyTree.update({
      where: { tenantId_key: { tenantId: auth.tenantId, key: w.treeKey } },
      data: { version: { increment: 1 } },
    });
    await tx.hierarchyVersion.create({
      data: {
        tenantId: auth.tenantId,
        treeKey: w.treeKey,
        version: tree.version,
        action: w.action,
        entityId: w.entityId,
        summary: w.summary,
        params: (w.params ?? {}) as Prisma.InputJsonValue,
        reason: w.reason,
        actorUserId: auth.userId,
        restructureOperationId: w.restructureOperationId ?? null,
        snapshot: w.snapshot,
      },
    });
    if (w.treeKey === REPORTING_TREE) await recomputeReportsTo(tx, w.affected);
    await this.authz.bump(tx, auth.tenantId);
    await this.config.bump(tx, auth.tenantId, {
      changeType: `hierarchy.${w.action}`,
      reason: w.reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: `hierarchy.${w.action}`,
      entity: w.entity,
      entityId: w.entityId,
      before: w.before,
      after: w.after,
      reason: w.reason,
      metadata: { treeKey: w.treeKey, treeVersion: tree.version, sensitive: w.sensitive ?? false },
    });
    await this.outbox.enqueue(tx, {
      tenantId: auth.tenantId,
      aggregateType: 'hierarchy',
      aggregateId: w.entityId,
      eventType: `hierarchy.${w.action}`,
      payload: { treeKey: w.treeKey, treeVersion: tree.version, ...(w.payload ?? {}) },
    });
    return tree.version;
  }

  // ───────────────────────────── reads ─────────────────────────────

  /**
   * Trees the caller may view (§11: TERRITORY also via territory.node.view); nodeCount counts only nodes in the
   * caller's node scope for that tree (security audit M3).
   */
  listTrees(auth: AuthContext) {
    return this.run(auth, async ({ tx, tenant }) => {
      const trees = await tx.hierarchyTree.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] });
      const out = [];
      for (const { tree: t, v } of await this.viewableTrees(auth, trees)) {
        const [c] = await tx.$queryRaw<{ levels: number; nodes: number }[]>`
          SELECT (SELECT count(*)::int FROM hierarchy_levels l WHERE l.tree_key = ${t.key} AND l.removed_at IS NULL) AS levels,
                 (SELECT count(*)::int FROM hierarchy_nodes n WHERE n.tree_key = ${t.key} AND n.deleted_at IS NULL
                     AND ${this.scope.nodeSql(v, t.key, Prisma.sql`n.id`)}) AS nodes`;
        out.push({
          key: t.key,
          labels: labelsOf(t.labels),
          isSystem: t.isSystem,
          sort: t.sortOrder,
          version: t.version,
          maxLevels: tenant.maxHierarchyLevels,
          levelCount: c?.levels ?? 0,
          nodeCount: c?.nodes ?? 0,
        });
      }
      return out;
    });
  }

  /** Level views; `v` (non-ORG) limits nodeCount / userCount to the caller's node scope (security audit M3). */
  async levelViews(tx: Tx, treeKey: string, onlyId?: string, v?: Visible) {
    const inScope = v ? this.scope.nodeSql(v, treeKey, Prisma.sql`n.id`) : Prisma.sql`TRUE`;
    const rows = await tx.$queryRaw<
      {
        id: string;
        key: string;
        level_order: number;
        labels: unknown;
        settings: unknown;
        draft_settings: unknown;
        active: boolean;
        version: number;
        position: number;
        node_count: number;
        user_count: number;
      }[]
    >`
      WITH lv AS (
        SELECT l.*, (row_number() OVER (ORDER BY l.level_order))::int AS position
          FROM hierarchy_levels l WHERE l.tree_key = ${treeKey} AND l.removed_at IS NULL
      )
      SELECT lv.id::text, lv.key, lv.level_order, lv.labels, lv.settings, lv.draft_settings, lv.active, lv.version,
             lv.position,
             (SELECT count(*)::int FROM hierarchy_nodes n WHERE n.level_id = lv.id AND n.deleted_at IS NULL
                 AND ${inScope}) AS node_count,
             (SELECT count(DISTINCT a.user_id)::int FROM node_user_assignments a JOIN hierarchy_nodes n ON n.id = a.node_id
               WHERE n.level_id = lv.id AND n.deleted_at IS NULL AND a.is_primary AND ${validOn('a')}
                 AND ${inScope}) AS user_count
        FROM lv ${onlyId ? Prisma.sql`WHERE lv.id = ${onlyId}::uuid` : Prisma.empty}
       ORDER BY lv.level_order`;
    const settings = (j: unknown) => {
      const r = LevelSettings.safeParse(objOf(j));
      return r.success ? r.data : {};
    };
    return rows.map((r) => ({
      id: r.id,
      treeKey,
      key: r.key,
      levelOrder: r.level_order,
      position: r.position,
      labels: labelsOf(r.labels),
      active: r.active,
      settings: settings(r.settings),
      draftSettings: r.draft_settings == null ? null : settings(r.draft_settings),
      version: r.version,
      nodeCount: r.node_count,
      userCount: r.user_count,
    }));
  }

  listLevels(auth: AuthContext, treeKey: string) {
    return this.run(auth, async ({ tx }) => {
      const v = await this.treeVisible(auth, treeKey, 'view');
      await this.tree(tx, treeKey);
      return this.levelViews(tx, treeKey, undefined, v);
    });
  }

  async nodeRow(tx: Tx, id: string): Promise<NodeRow | null> {
    const [r] = await tx.$queryRaw<NodeRow[]>`${NODE_SELECT} FROM hierarchy_nodes n
      WHERE n.id = ${id}::uuid AND n.deleted_at IS NULL`;
    return r ?? null;
  }

  listNodes(auth: AuthContext, treeKey: string, q: z.infer<typeof NodeListQuery>) {
    return this.run(auth, async ({ tx }) => {
      const v = await this.treeVisible(auth, treeKey, 'view');
      await this.tree(tx, treeKey);
      const like = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const where = Prisma.sql`WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL
        AND ${this.scope.nodeSql(v, treeKey, Prisma.sql`n.id`)}
        ${q.parentId ? Prisma.sql`AND n.parent_id = ${q.parentId}::uuid` : Prisma.empty}
        ${q.root === 'true' ? Prisma.sql`AND n.parent_id IS NULL` : Prisma.empty}
        ${q.levelId ? Prisma.sql`AND n.level_id = ${q.levelId}::uuid` : Prisma.empty}
        ${q.status ? Prisma.sql`AND n.status = ${q.status}` : Prisma.empty}
        ${like ? Prisma.sql`AND (n.name ILIKE ${like} OR n.code ILIKE ${like})` : Prisma.empty}`;
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM hierarchy_nodes n ${where}`;
      const rows = await tx.$queryRaw<NodeRow[]>`${NODE_SELECT} FROM hierarchy_nodes n ${where}
        ORDER BY n.name, n.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      return { total, items: rows.map(nodeView) };
    });
  }

  /** Ancestors of a live node, root first, the node itself excluded. */
  private async breadcrumb(tx: Tx, nodeId: string) {
    const rows = await tx.$queryRaw<{ id: string; code: string; name: string; level_id: string; labels: unknown }[]>`
      SELECT n.id::text, n.code, n.name, n.level_id::text, l.labels
        FROM hierarchy_closure c JOIN hierarchy_nodes n ON n.id = c.ancestor_id JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE c.descendant_id = ${nodeId}::uuid AND c.depth > 0
       ORDER BY c.depth DESC`;
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      levelId: r.level_id,
      levelLabels: labelsOf(r.labels),
    }));
  }

  async nodeDetail(tx: Tx, id: string) {
    const row = await this.nodeRow(tx, id);
    if (!row) throw new AppError('NOT_FOUND', 'Node not found');
    const level = await tx.hierarchyLevel.findUnique({ where: { id: row.level_id }, select: { labels: true } });
    return { ...nodeView(row), levelLabels: labelsOf(level?.labels), breadcrumb: await this.breadcrumb(tx, id) };
  }

  /** Node by id, 404 when missing or outside the caller's node scope for `key`. */
  async visibleNode(ctx: Ctx, id: string, key: string) {
    const node = await ctx.tx.hierarchyNode.findFirst({ where: { id, deletedAt: null } });
    if (!node) throw new AppError('NOT_FOUND', 'Node not found');
    await this.scope.assertNodeVisible(ctx.tx, this.visible(ctx.auth, key), node.treeKey, node.id);
    return node;
  }

  /**
   * Node by id for a node action (§11): 404 when missing, in a tree the caller may not use for `action`, or outside
   * the scope of the key(s) that open that tree.
   */
  async treeNode(ctx: Ctx, id: string, action: TreeAction) {
    const node = await ctx.tx.hierarchyNode.findFirst({ where: { id, deletedAt: null } });
    if (!node) throw new AppError('NOT_FOUND', 'Node not found');
    const v = await this.treeVisible(ctx.auth, node.treeKey, action, 'notFound');
    await this.scope.assertNodeVisible(ctx.tx, v, node.treeKey, node.id);
    return { node, v };
  }

  getNode(auth: AuthContext, id: string) {
    return this.run(auth, async (ctx) => {
      await this.treeNode(ctx, id, 'view');
      return this.nodeDetail(ctx.tx, id);
    });
  }

  /** Node as of a date (structure history) — 404 if it did not exist then. */
  private async assertHistoric(tx: Tx, id: string, at: Date) {
    const [h] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM hierarchy_node_history h WHERE h.node_id = ${id}::uuid AND ${historyOn('h', at)}) AS ok`;
    if (!h?.ok) throw new AppError('NOT_FOUND', 'The node did not exist on this date');
  }

  /**
   * Start node of a traversal: live and in the caller's node scope; a REMOVED node only "as of" and only for
   * organization-wide viewers — everyone else gets 404 (security audit L2, no existence oracle).
   */
  private async traversalStart(ctx: Ctx, id: string, asOf: IsoDay | undefined) {
    const node = await ctx.tx.hierarchyNode.findFirst({ where: { id } });
    if (!node) throw new AppError('NOT_FOUND', 'Node not found');
    const v = await this.treeVisible(ctx.auth, node.treeKey, 'view', 'notFound');
    if (node.deletedAt) {
      if (!asOf || !seesAll(v)) throw new AppError('NOT_FOUND', 'Node not found');
    } else {
      await this.scope.assertNodeVisible(ctx.tx, v, node.treeKey, node.id);
    }
    return { node, v };
  }

  /**
   * Traversal down (§7), keyset-paged by (depth, name, id) — `limit` (default 2000, max 5000) and `cursor`
   * (security audit L7 / code review L3). EVERY row is filtered by the caller's node scope of today, so neither
   * `depth` beyond `scopeMaxDepth` (M2) nor "as of" structure that has since left the scope (M1) is returned.
   * "As of" reads the structure history at the end of that day, counts from GROUP BY CTEs (H5).
   */
  descendants(auth: AuthContext, id: string, q: z.infer<typeof TraversalQuery>) {
    return this.run(auth, async (ctx) => {
      const { tx } = ctx;
      const { node, v } = await this.traversalStart(ctx, id, q.asOf);
      const max = q.depth ?? 1000;
      const after = decodeCursor(q.cursor);
      let rows: NodeRow[];
      if (!q.asOf) {
        rows = await tx.$queryRaw<NodeRow[]>`${NODE_SELECT}, c.depth
          FROM hierarchy_closure c JOIN hierarchy_nodes n ON n.id = c.descendant_id
         WHERE c.ancestor_id = ${id}::uuid AND c.depth > 0 AND c.depth <= ${max}
           AND ${this.scope.nodeSql(v, node.treeKey, Prisma.sql`n.id`)}
           ${after ? Prisma.sql`AND (c.depth, n.name, n.id) > (${after.depth}, ${after.name}, ${after.id}::uuid)` : Prisma.empty}
         ORDER BY c.depth, n.name, n.id LIMIT ${q.limit + 1}`;
      } else {
        const at = await endOfDay(tx, q.asOf);
        await this.assertHistoric(tx, id, at);
        rows = await tx.$queryRaw<NodeRow[]>`
          WITH RECURSIVE ${historyCtes(node.treeKey, at, q.asOf)}, down(node_id, depth) AS (
            SELECT ${id}::uuid, 0
            UNION ALL
            SELECT hs.node_id, down.depth + 1 FROM down JOIN hs ON hs.parent_id = down.node_id WHERE down.depth < ${max}
          )
          ${HISTORY_SELECT}, down.depth
            FROM down JOIN hs h ON h.node_id = down.node_id ${HISTORY_JOINS}
           WHERE down.depth > 0 AND ${this.scope.nodeSql(v, node.treeKey, Prisma.sql`h.node_id`)}
             ${after ? Prisma.sql`AND (down.depth, h.name, h.node_id) > (${after.depth}, ${after.name}, ${after.id}::uuid)` : Prisma.empty}
           ORDER BY down.depth, h.name, h.node_id LIMIT ${q.limit + 1}`;
      }
      const more = rows.length > q.limit;
      const page = more ? rows.slice(0, q.limit) : rows;
      const last = page[page.length - 1];
      return {
        items: page.map(nodeView),
        nextCursor: more && last ? encodeCursor({ depth: last.depth ?? 0, name: last.name, id: last.id }) : null,
      };
    });
  }

  /**
   * Traversal up, root first. Only ancestors inside the caller's node scope are returned (security audit M2): nodes
   * above the caller's anchors are never listed with counts / metadata; their names stay available as breadcrumb
   * fields of GET /nodes/:id.
   */
  ancestors(auth: AuthContext, id: string, q: { asOf?: IsoDay }) {
    return this.run(auth, async (ctx) => {
      const { tx } = ctx;
      const { node, v } = await this.traversalStart(ctx, id, q.asOf);
      if (!q.asOf) {
        const rows = await tx.$queryRaw<NodeRow[]>`${NODE_SELECT}, c.depth
          FROM hierarchy_closure c JOIN hierarchy_nodes n ON n.id = c.ancestor_id
         WHERE c.descendant_id = ${id}::uuid AND c.depth > 0
           AND ${this.scope.nodeSql(v, node.treeKey, Prisma.sql`n.id`)}
         ORDER BY c.depth DESC`;
        return rows.map(nodeView);
      }
      const at = await endOfDay(tx, q.asOf);
      await this.assertHistoric(tx, id, at);
      const rows = await tx.$queryRaw<NodeRow[]>`
        WITH RECURSIVE ${historyCtes(node.treeKey, at, q.asOf)}, up(node_id, depth) AS (
          SELECT hs.parent_id, 1 FROM hs WHERE hs.node_id = ${id}::uuid AND hs.parent_id IS NOT NULL
          UNION ALL
          SELECT hs.parent_id, up.depth + 1 FROM up JOIN hs ON hs.node_id = up.node_id
           WHERE hs.parent_id IS NOT NULL AND up.depth < 1000
        )
        ${HISTORY_SELECT}, up.depth
          FROM up JOIN hs h ON h.node_id = up.node_id ${HISTORY_JOINS}
         WHERE ${this.scope.nodeSql(v, node.treeKey, Prisma.sql`h.node_id`)}
         ORDER BY up.depth DESC`;
      return rows.map(nodeView);
    });
  }

  /**
   * Whole tree for the builder, paged by (level, id) keyset (`cursor` = "levelOrder:id"); `levelId` limits to one
   * level (lazy expand of 50k-node trees). `asOf` reads the structure history. Scoped by the key(s) opening the tree.
   */
  fullTree(auth: AuthContext, treeKey: string, q: z.infer<typeof FullTreeQuery>) {
    return this.run(auth, async ({ tx }) => {
      const v = await this.treeVisible(auth, treeKey, 'view');
      const tree = await this.tree(tx, treeKey);
      const levels = await this.levelViews(tx, treeKey, undefined, v);
      let after: { order: number; id: string } | null = null;
      if (q.cursor) {
        const m = /^(\d+):([0-9a-f-]{36})$/i.exec(q.cursor);
        if (!m) throw new AppError('VALIDATION_FAILED', 'Invalid cursor', [{ path: 'cursor', message: 'invalid' }]);
        after = { order: Number(m[1]), id: m[2]! };
      }
      let rows: (NodeRow & { level_order: number })[];
      if (!q.asOf) {
        rows = await tx.$queryRaw`
          SELECT x.*, l.level_order FROM (
            ${NODE_SELECT}, n.id AS n_id
              FROM hierarchy_nodes n
             WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL
               AND ${this.scope.nodeSql(v, treeKey, Prisma.sql`n.id`)}
               ${q.levelId ? Prisma.sql`AND n.level_id = ${q.levelId}::uuid` : Prisma.empty}
          ) x JOIN hierarchy_levels l ON l.id = x.level_id::uuid
          WHERE TRUE ${after ? Prisma.sql`AND (l.level_order, x.n_id) > (${after.order}, ${after.id}::uuid)` : Prisma.empty}
          ORDER BY l.level_order, x.n_id LIMIT ${q.limit}`;
      } else {
        const at = await endOfDay(tx, q.asOf);
        rows = await tx.$queryRaw`
          WITH ${historyCtes(treeKey, at, q.asOf)}
          SELECT x.*, l.level_order FROM (
            ${HISTORY_SELECT}, h.node_id AS n_id
              FROM hs h ${HISTORY_JOINS}
             WHERE ${this.scope.nodeSql(v, treeKey, Prisma.sql`h.node_id`)}
               ${q.levelId ? Prisma.sql`AND h.level_id = ${q.levelId}::uuid` : Prisma.empty}
          ) x JOIN hierarchy_levels l ON l.id = x.level_id::uuid
          WHERE TRUE ${after ? Prisma.sql`AND (l.level_order, x.n_id) > (${after.order}, ${after.id}::uuid)` : Prisma.empty}
          ORDER BY l.level_order, x.n_id LIMIT ${q.limit}`;
      }
      const last = rows.length === q.limit ? rows[rows.length - 1] : undefined;
      return {
        treeKey,
        version: tree.version,
        asOf: q.asOf ?? null,
        levels,
        nodes: rows.map(nodeView),
        nextCursor: last ? `${last.level_order}:${last.id}` : null,
      };
    });
  }

  /**
   * People on a node valid on `asOf` (default today). With `asOf` the node may since have been removed (e.g. by
   * REMOVE_LEVEL): same rules as traversal "as of" — a removed node only for organization-wide viewers, and the node
   * must have existed on that day (404 otherwise).
   */
  nodeAssignments(auth: AuthContext, nodeId: string, asOf?: IsoDay) {
    return this.run(auth, async (ctx) => {
      if (asOf) {
        await this.traversalStart(ctx, nodeId, asOf);
        await this.assertHistoric(ctx.tx, nodeId, await endOfDay(ctx.tx, asOf));
      } else {
        await this.treeNode(ctx, nodeId, 'view');
      }
      const rows = await ctx.tx.$queryRaw<AssignmentRow[]>`${ASSIGNMENT_SELECT}
        WHERE a.node_id = ${nodeId}::uuid AND ${validOn('a', asOf)}
        ORDER BY a.is_primary DESC, u.full_name, a.id`;
      return rows.map(assignmentView);
    });
  }

  /**
   * Assignment history of a person (§11): only trees the caller may view, and of those only the trees whose key scope
   * covers the person (an explicit `treeKey` the caller may not view → 403). Person visible in none → 404.
   */
  userAssignments(auth: AuthContext, userId: string, treeKey?: string) {
    return this.run(auth, async ({ tx }) => {
      const explicit = treeKey ? await this.treeVisible(auth, treeKey, 'view') : null;
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!user) throw new AppError('NOT_FOUND', 'User not found');
      const candidates =
        treeKey && explicit
          ? [{ tree: { key: treeKey }, v: explicit }]
          : await this.viewableTrees(auth, await tx.hierarchyTree.findMany({ select: { key: true } }));
      const trees: string[] = [];
      for (const c of candidates) if (await this.scope.isVisible(tx, c.v, userId)) trees.push(c.tree.key);
      if (!trees.length) throw new AppError('NOT_FOUND', 'User not found');
      const rows = await tx.$queryRaw<AssignmentRow[]>`${ASSIGNMENT_SELECT}
        WHERE a.user_id = ${userId}::uuid AND a.tree_key = ANY(${trees}::text[])
        ORDER BY a.tree_key, a.effective_from DESC, a.created_at DESC`;
      return rows.map(assignmentView);
    });
  }

  unplaced(auth: AuthContext, q: z.infer<typeof UnplacedQuery>) {
    return this.run(auth, async ({ tx }) => {
      const v = this.visible(auth, PERM.hierarchyView);
      const like = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const where = Prisma.sql`WHERE u.status <> 'EXITED' AND ${this.scope.sql(v, Prisma.sql`u.id`)}
        AND NOT EXISTS (SELECT 1 FROM node_user_assignments a
                         WHERE a.user_id = u.id AND a.tree_key = ${REPORTING_TREE} AND a.is_primary AND ${validOn('a')})
        ${like ? Prisma.sql`AND (u.full_name ILIKE ${like} OR u.employee_code ILIKE ${like})` : Prisma.empty}`;
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM users u ${where}`;
      const rows = await tx.$queryRaw<
        { id: string; name: string; employee_code: string; status: string; roles: string[] | null }[]
      >`
        SELECT u.id::text, u.full_name AS name, u.employee_code, u.status::text,
               (SELECT array_agg(r.name ORDER BY r.name) FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                 WHERE ur.user_id = u.id AND r.deleted_at IS NULL) AS roles
          FROM users u ${where}
         ORDER BY u.full_name, u.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      return {
        total,
        items: rows.map((r) => ({
          userId: r.id,
          name: r.name,
          employeeCode: r.employee_code,
          status: r.status,
          roleNames: r.roles ?? [],
        })),
      };
    });
  }

  /**
   * Quota panel of the trees the caller may view (§11); counts and busiest / widest node limited to the caller's node
   * scope for that tree (security audit M3, M9).
   */
  quotasUsage(auth: AuthContext) {
    return this.run(auth, async ({ tx, tenant }) => {
      const trees = await tx.hierarchyTree.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] });
      const out = [];
      for (const { tree: t, v } of await this.viewableTrees(auth, trees)) {
        const levels = await quotaUsage(tx, t.key, this.scope.nodeSql(v, t.key, Prisma.sql`n.id`));
        out.push({ treeKey: t.key, maxLevels: tenant.maxHierarchyLevels, levelsUsed: levels.length, levels });
      }
      return { trees: out };
    });
  }

  /**
   * Tree version log, newest first (paged). Organization-wide viewers see every row. Everyone else sees only rows
   * about nodes in their node scope and about assignments whose node AND person are in their scope (security audit
   * H2); tree-wide rows (levels, restructures, repairs) are organization-wide only. Rows carry `action` + `params`
   * (render with i18n); `summary` is the English audit text.
   */
  history(auth: AuthContext, treeKey: string, page: number, pageSize: number) {
    return this.run(auth, async ({ tx }) => {
      const v = await this.treeVisible(auth, treeKey, 'view');
      await this.tree(tx, treeKey);
      const held = RequestContext.get()?.scopes;
      const personnel = !!held && [PERM.hierarchyAssign, PERM.employeeEdit].some((k) => held.has(k));
      const filter = seesAll(v)
        ? Prisma.sql`TRUE`
        : Prisma.sql`(CASE
              WHEN hv.action LIKE 'node.%' THEN ${this.scope.nodeSql(v, treeKey, Prisma.sql`(hv.entity_id::uuid)`)}
              WHEN hv.action LIKE 'assignment.%' THEN EXISTS (
                SELECT 1 FROM node_user_assignments x WHERE x.id = hv.entity_id::uuid
                   AND ${this.scope.nodeSql(v, treeKey, Prisma.sql`x.node_id`)} AND ${this.scope.sql(v, Prisma.sql`x.user_id`)})
              ELSE FALSE END)`;
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM hierarchy_versions hv WHERE hv.tree_key = ${treeKey} AND ${filter}`;
      const rows = await tx.$queryRaw<
        {
          id: string;
          tree_key: string;
          version: number;
          action: string;
          entity_id: string | null;
          summary: string;
          params: unknown;
          reason: string | null;
          actor_user_id: string | null;
          actor_name: string | null;
          restructure_operation_id: string | null;
          created_at: Date;
        }[]
      >`
        SELECT hv.id::text, hv.tree_key, hv.version, hv.action, hv.entity_id, hv.summary, hv.params, hv.reason,
               hv.actor_user_id::text, u.full_name AS actor_name, hv.restructure_operation_id::text, hv.created_at
          FROM hierarchy_versions hv LEFT JOIN users u ON u.id = hv.actor_user_id
         WHERE hv.tree_key = ${treeKey} AND ${filter}
         ORDER BY hv.created_at DESC, hv.version DESC
         LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          treeKey: r.tree_key,
          treeVersion: r.version,
          action: r.action,
          entityId: r.entity_id,
          params: objOf(r.params),
          summary: r.summary,
          // the reason of a placement is a personnel text (exit, transfer): for those who place people (P11-C65)
          reason: r.action.startsWith('assignment.') && !personnel ? null : r.reason,
          actorUserId: r.actor_user_id,
          actorName: r.actor_name,
          restructureOperationId: r.restructure_operation_id,
          createdAt: r.created_at.toISOString(),
        })),
      };
    });
  }

  async integrity(auth: AuthContext, treeKey: string, input: z.infer<typeof IntegrityCheckRequest>) {
    this.assertOrgScope(auth, PERM.hierarchyRestructure);
    if (input.repair) await this.refreshStats();
    return this.run(
      auth,
      async (ctx) => {
        if (input.repair) await this.lock(ctx);
        await this.tree(ctx.tx, treeKey);
        const before = await closureCheck(ctx.tx, treeKey);
        const broken = before.missingRows + before.extraRows + before.wrongDepth > 0;
        if (input.repair && broken) {
          await closureRebuildTree(ctx.tx, ctx.auth.tenantId, treeKey);
          await bumpUsers(
            ctx.tx,
            Prisma.sql`SELECT DISTINCT a.user_id FROM node_user_assignments a WHERE a.tree_key = ${treeKey} AND ${validOn('a')}`,
          );
          await this.finishWrite(ctx, {
            treeKey,
            action: 'closure.rebuilt',
            entity: 'hierarchy_tree',
            entityId: treeKey,
            summary: `Closure rebuilt (${before.missingRows} missing, ${before.extraRows} extra, ${before.wrongDepth} wrong depth)`,
            params: { ...before },
            reason: input.reason ?? null,
            before,
            sensitive: true,
          });
        }
        const now = input.repair && broken ? await closureCheck(ctx.tx, treeKey) : before;
        return {
          treeKey,
          ok: now.missingRows + now.extraRows + now.wrongDepth + now.orphans === 0,
          ...now,
          repaired: input.repair && broken,
        };
      },
      120_000,
    );
  }

  /** Position summary for /auth/me and the mobile bootstrap (§7): reporting + territory, breadcrumb top → self. */
  async summary(tx: Tx, userId: string): Promise<UserHierarchySummary> {
    const rows = await tx.$queryRaw<
      {
        tree_key: string;
        node_id: string;
        node_name: string;
        node_code: string;
        level_labels: unknown;
        crumbs: { id: string; name: string; levelLabel: unknown; depth: number }[];
      }[]
    >`
      SELECT DISTINCT ON (a.tree_key) a.tree_key, n.id::text AS node_id, n.name AS node_name, n.code AS node_code,
             l.labels AS level_labels,
             (SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'levelLabel', pl.labels, 'depth', c.depth)
                              ORDER BY c.depth DESC)
                FROM hierarchy_closure c JOIN hierarchy_nodes p ON p.id = c.ancestor_id
                JOIN hierarchy_levels pl ON pl.id = p.level_id
               WHERE c.descendant_id = n.id) AS crumbs
        FROM node_user_assignments a
        JOIN hierarchy_nodes n ON n.id = a.node_id AND n.deleted_at IS NULL
        JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE a.user_id = ${userId}::uuid AND a.is_primary AND ${validOn('a')}
         AND a.tree_key IN (${REPORTING_TREE}, ${TERRITORY_TREE})
       ORDER BY a.tree_key, a.effective_from DESC`;
    const pos = (key: string) => {
      const r = rows.find((x) => x.tree_key === key);
      if (!r) return null;
      return {
        nodeId: r.node_id,
        nodeName: r.node_name,
        nodeCode: r.node_code,
        levelLabel: labelsOf(r.level_labels),
        breadcrumb: (r.crumbs ?? []).map((c) => ({ id: c.id, name: c.name, levelLabel: labelsOf(c.levelLabel) })),
      };
    };
    return { reporting: pos(REPORTING_TREE), territory: pos(TERRITORY_TREE) };
  }

  /** `level` of a user row (admin users list): primary ORG_REPORTING node's level position today. */
  async userLevels(tx: Tx, userIds: string[]): Promise<Map<string, { treeKey: string; levelOrder: number }>> {
    if (!userIds.length) return new Map();
    const rows = await tx.$queryRaw<{ user_id: string; position: number }[]>`
      WITH lv AS (
        SELECT l.id, (row_number() OVER (ORDER BY l.level_order))::int AS position
          FROM hierarchy_levels l WHERE l.tree_key = ${REPORTING_TREE} AND l.removed_at IS NULL
      )
      SELECT a.user_id::text, lv.position FROM node_user_assignments a
        JOIN hierarchy_nodes n ON n.id = a.node_id JOIN lv ON lv.id = n.level_id
       WHERE a.tree_key = ${REPORTING_TREE} AND a.is_primary AND ${validOn('a')}
         AND a.user_id = ANY(${userIds}::uuid[])`;
    return new Map(rows.map((r) => [r.user_id, { treeKey: REPORTING_TREE, levelOrder: r.position }]));
  }

  // ───────────────────────────── levels ─────────────────────────────

  /** POST /trees/:tree/levels — appends a level at the bottom (no node changes; same rules as ADD_BOTTOM_LEVEL). */
  createLevel(auth: AuthContext, treeKey: string, input: z.infer<typeof LevelCreateRequest>) {
    this.assertOrgScope(auth, PERM.hierarchyLevelManage);
    return this.run(auth, async (ctx) => {
      await this.lock(ctx);
      await this.tree(ctx.tx, treeKey);
      const id = await this.addBottomLevel(ctx, treeKey, input);
      await this.finishWrite(ctx, {
        treeKey,
        action: 'level.created',
        entity: 'hierarchy_level',
        entityId: id,
        summary: `Level ${input.labels.en ?? input.key} added at the bottom`,
        params: { levelId: id, levelKey: input.key, labels: input.labels },
        affected: {},
        reason: input.reason,
        after: input,
        sensitive: true,
      });
      const [view] = await this.levelViews(ctx.tx, treeKey, id);
      return view!;
    });
  }

  /** Inserts a level below the current bottom level (limits checked). Returns its id. */
  async addBottomLevel(
    ctx: Ctx,
    treeKey: string,
    level: { key: string; labels: Labels; settings?: z.infer<typeof LevelSettings> },
  ): Promise<string> {
    const levels = await liveLevels(ctx.tx, treeKey);
    await assertLevelCount(ctx.tx, treeKey, ctx.tenant.maxHierarchyLevels, 1);
    if (levels.some((l) => l.key === level.key)) {
      throw new AppError('DUPLICATE', 'A level with this key already exists', { field: 'key' });
    }
    await this.assertSettingsWithinQuota(ctx.tx, treeKey, levels.length + 1, level.settings);
    const last = levels[levels.length - 1];
    const created = await ctx.tx.hierarchyLevel.create({
      data: {
        tenantId: ctx.auth.tenantId,
        treeKey,
        levelOrder: (last?.level_order ?? 0) + 10,
        key: level.key,
        labels: level.labels,
        settings: level.settings ?? {},
      },
    });
    return created.id;
  }

  /** directReportLimit must not exceed the level below's maxUsersInLevel quota (when one is set) — §1 "≤ quota". */
  async assertSettingsWithinQuota(
    tx: Tx,
    treeKey: string,
    position: number,
    settings: z.infer<typeof LevelSettings> | undefined,
  ) {
    const limit = settings?.directReportLimit;
    if (limit == null) return;
    const below = await tx.tenantHierarchyQuota.findFirst({ where: { treeKey, levelOrder: position + 1 } });
    if (below?.maxUsersInLevel != null && limit > below.maxUsersInLevel) {
      throw new AppError('QUOTA_EXCEEDED', 'The direct report limit is above the quota of the level below', {
        quota: 'directReportLimit',
        limit: below.maxUsersInLevel,
        current: limit,
        treeKey,
        levelId: null,
        levelKey: null,
        nodeId: null,
        upgradeHint: true,
      });
    }
  }

  /**
   * PATCH level: labels at once; settings → validated draft + preview (violations the new settings would cause);
   * publish → settings = draft (or the sent settings), refused when it creates a quota violation.
   */
  updateLevel(auth: AuthContext, treeKey: string, id: string, input: z.infer<typeof LevelUpdateRequest>) {
    this.assertOrgScope(auth, PERM.hierarchyLevelManage);
    return this.run(auth, async (ctx) => {
      const { tx } = ctx;
      await this.lock(ctx);
      await this.tree(tx, treeKey);
      const level = await tx.hierarchyLevel.findFirst({ where: { id, treeKey, removedAt: null } });
      if (!level) throw new AppError('NOT_FOUND', 'Level not found');
      if (level.version !== input.version) throw this.versionConflict(level.version);
      const position = (await liveLevels(tx, treeKey)).findIndex((l) => l.id === id) + 1;
      const before = {
        labels: level.labels,
        settings: level.settings,
        draftSettings: level.draftSettings,
        active: level.active,
      };
      const data: Prisma.HierarchyLevelUpdateInput = { version: { increment: 1 } };
      if (input.labels) data.labels = { ...labelsOf(level.labels), ...input.labels };
      const activeChanged = input.active !== undefined && input.active !== level.active;
      if (activeChanged && input.active === false) {
        const nodes = await tx.hierarchyNode.count({ where: { levelId: id, deletedAt: null } });
        if (nodes > 0) {
          throw new AppError(
            'CONFLICT',
            'Only a level without nodes can be deactivated; use COLLAPSE_MIDDLE_LEVEL or REMOVE_LEVEL to take it out',
            { reason: 'LEVEL_IN_USE', nodes, operations: ['COLLAPSE_MIDDLE_LEVEL', 'REMOVE_LEVEL'] },
          );
        }
      }
      if (activeChanged) data.active = input.active;
      if (input.discardDraft) data.draftSettings = Prisma.DbNull;
      let draft = input.settings ?? null;
      if (input.settings) {
        await this.assertSettingsWithinQuota(tx, treeKey, position, input.settings);
        data.draftSettings = input.settings;
      }
      let preview = null;
      let published = false;
      if (input.publish) {
        draft ??= level.draftSettings == null ? null : LevelSettings.parse(level.draftSettings);
        if (!draft) {
          throw new AppError('VALIDATION_FAILED', 'Nothing to publish', [
            { path: 'publish', message: 'no draft settings' },
          ]);
        }
        const publishSettings = draft;
        await guardQuotas(tx, treeKey, [], async () => {
          await tx.hierarchyLevel.update({
            where: { id },
            data: { ...data, settings: publishSettings, draftSettings: Prisma.DbNull },
          });
        });
        published = true;
      } else {
        await tx.hierarchyLevel.update({ where: { id }, data });
        if (draft) preview = await this.settingsPreview(tx, treeKey, id, draft);
      }
      const after = await tx.hierarchyLevel.findUniqueOrThrow({ where: { id } });
      await this.finishWrite(ctx, {
        treeKey,
        action: published
          ? 'level.settings_published'
          : input.settings
            ? 'level.settings_drafted'
            : activeChanged
              ? input.active
                ? 'level.reactivated'
                : 'level.deactivated'
              : 'level.updated',
        entity: 'hierarchy_level',
        entityId: id,
        summary: published
          ? `Settings of level ${level.key} published`
          : input.settings
            ? `Draft settings of level ${level.key} saved`
            : activeChanged
              ? `Level ${level.key} ${input.active ? 'reactivated' : 'deactivated'}`
              : `Level ${level.key} renamed`,
        params: { levelId: id, levelKey: level.key, labels: after.labels, active: after.active },
        affected: {},
        reason: input.reason,
        before,
        after: {
          labels: after.labels,
          settings: after.settings,
          draftSettings: after.draftSettings,
          active: after.active,
        },
        sensitive: published,
      });
      const [view] = await this.levelViews(tx, treeKey, id);
      return { ...view!, preview };
    });
  }

  /** Violations the draft would cause, measured inside a savepoint-like dry run (rolled back by throwing). */
  private async settingsPreview(tx: Tx, treeKey: string, levelId: string, draft: z.infer<typeof LevelSettings>) {
    const level = await tx.hierarchyLevel.findUniqueOrThrow({ where: { id: levelId } });
    const before = await treeViolations(tx, treeKey);
    await tx.$executeRaw`SAVEPOINT level_preview`;
    try {
      await tx.hierarchyLevel.update({ where: { id: levelId }, data: { settings: draft } });
      const after = await treeViolations(tx, treeKey);
      const fresh = after.filter(
        (v) =>
          v.levelId === level.id &&
          !before.some((b) => b.quota === v.quota && b.nodeId === v.nodeId && b.current >= v.current),
      );
      const [counts] = await tx.$queryRaw<{ nodes: number; users: number }[]>`
        SELECT (SELECT count(*)::int FROM hierarchy_nodes n WHERE n.level_id = ${levelId}::uuid AND n.deleted_at IS NULL) AS nodes,
               (SELECT count(DISTINCT a.user_id)::int FROM node_user_assignments a JOIN hierarchy_nodes n ON n.id = a.node_id
                 WHERE n.level_id = ${levelId}::uuid AND ${validOn('a')}) AS users`;
      return { violations: fresh, nodesAffected: counts?.nodes ?? 0, usersAffected: counts?.users ?? 0 };
    } finally {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT level_preview`;
    }
  }

  // ───────────────────────────── nodes ─────────────────────────────

  /** The level a new / moved node must take below `parentLevelId` (§2): the next live level, unless skipping is allowed. */
  private async assertLevelRule(tx: Tx, treeKey: string, levelId: string, parentId: string | null) {
    const levels = await liveLevels(tx, treeKey);
    const idx = levels.findIndex((l) => l.id === levelId);
    if (idx < 0) throw new AppError('VALIDATION_FAILED', 'Unknown level', [{ path: 'levelId', message: 'unknown' }]);
    if (!levels[idx]!.active) {
      throw new AppError('CONFLICT', 'The level is inactive; reactivate it before adding nodes', {
        reason: 'LEVEL_INACTIVE',
        levelId,
      });
    }
    if (!parentId) {
      if (idx !== 0) {
        throw new AppError('INVALID_TRANSITION', 'Only nodes of the top level can be roots', {
          reason: 'LEVEL_MISMATCH',
        });
      }
      return;
    }
    const parent = await tx.hierarchyNode.findFirst({ where: { id: parentId, deletedAt: null } });
    const pIdx = parent ? levels.findIndex((l) => l.id === parent.levelId) : -1;
    if (pIdx < 0)
      throw new AppError('INVALID_TRANSITION', 'The parent is not on a live level', { reason: 'LEVEL_MISMATCH' });
    const skip = objOf(levels[idx]!.settings).allowSkipLevels === true;
    if (idx === pIdx + 1 || (skip && idx > pIdx)) return;
    throw new AppError('INVALID_TRANSITION', 'A node must sit on the level directly below its parent', {
      reason: 'LEVEL_MISMATCH',
      expectedLevelId: levels[pIdx + 1]?.id ?? null,
    });
  }

  /** Parent of a create / move: 404 when unknown, in another tree or outside the caller's scope (audit L2). */
  private async parentNode(ctx: Ctx, id: string, treeKey: string, v: Visible) {
    const parent = await ctx.tx.hierarchyNode.findFirst({ where: { id, deletedAt: null } });
    if (!parent || parent.treeKey !== treeKey) throw new AppError('NOT_FOUND', 'Parent node not found');
    await this.scope.assertNodeVisible(ctx.tx, v, treeKey, parent.id);
    return parent;
  }

  createNode(auth: AuthContext, input: z.infer<typeof NodeCreateRequest>) {
    return this.run(auth, async (ctx) => {
      const { tx } = ctx;
      const treeKey = input.treeKey;
      const v = await this.treeVisible(auth, treeKey, 'manage');
      await this.lock(ctx);
      await this.tree(tx, treeKey);
      let parent = null;
      if (input.parentId) {
        parent = await this.parentNode(ctx, input.parentId, treeKey, v);
        if (parent.status !== 'ACTIVE') {
          throw new AppError('VALIDATION_FAILED', 'The parent node is inactive', [
            { path: 'parentId', message: 'inactive node', reason: 'PARENT_INACTIVE' },
          ]);
        }
      } else if (!seesAll(v)) {
        throw new AppError('FORBIDDEN', 'Creating a top-level node needs organization-wide scope', {
          reason: 'SCOPE_TOO_NARROW',
          permission: PERM.hierarchyNodeManage,
        });
      }
      const levels = await liveLevels(tx, treeKey);
      let levelId = input.levelId;
      if (!levelId) {
        const pIdx = parent ? levels.findIndex((l) => l.id === parent.levelId) : -1;
        levelId = levels[pIdx + 1]?.id;
        if (!levelId) {
          throw new AppError('CONFLICT', 'There is no level below the parent; add a level first', {
            reason: 'NO_LEVEL_BELOW',
          });
        }
      }
      await this.assertLevelRule(tx, treeKey, levelId, parent?.id ?? null);
      const id = await guardQuotas(tx, treeKey, [], async () => {
        let node;
        try {
          node = await tx.hierarchyNode.create({
            data: {
              tenantId: auth.tenantId,
              treeKey,
              levelId: levelId,
              parentId: parent?.id ?? null,
              code: input.code,
              name: input.name,
              labels: input.labels ?? {},
              metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
              createdBy: auth.userId,
            },
          });
        } catch (e) {
          if (isUniqueViolation(e))
            throw new AppError('DUPLICATE', 'A node with this code already exists', { field: 'code' });
          throw e;
        }
        await closureInsertNode(tx, auth.tenantId, treeKey, node.id, parent?.id ?? null);
        await historize(tx, auth.tenantId, Prisma.sql`n.id = ${node.id}::uuid`);
        return node.id;
      });
      await this.finishWrite(ctx, {
        treeKey,
        action: 'node.created',
        entity: 'hierarchy_node',
        entityId: id,
        summary: `Node ${input.code} ${input.name} created${parent ? ` under ${parent.code}` : ' at the top'}`,
        params: {
          nodeId: id,
          code: input.code,
          name: input.name,
          levelId,
          parentId: parent?.id ?? null,
          parentCode: parent?.code ?? null,
        },
        affected: {},
        reason: input.reason,
        after: { code: input.code, name: input.name, parentId: parent?.id ?? null, levelId },
      });
      return this.nodeDetail(tx, id);
    });
  }

  updateNode(auth: AuthContext, id: string, input: z.infer<typeof NodeUpdateRequest>) {
    return this.run(auth, async (ctx) => {
      const { tx } = ctx;
      await this.lock(ctx);
      const { node } = await this.treeNode(ctx, id, 'manage');
      if (node.version !== input.version) throw this.versionConflict(node.version);
      if (input.status === 'INACTIVE' && node.status !== 'INACTIVE') {
        const [busy] = await tx.$queryRaw<{ kids: number; people: number }[]>`
          SELECT (SELECT count(*)::int FROM hierarchy_nodes c WHERE c.parent_id = ${id}::uuid AND c.deleted_at IS NULL AND c.status = 'ACTIVE') AS kids,
                 (SELECT count(*)::int FROM node_user_assignments a WHERE a.node_id = ${id}::uuid
                   AND (a.effective_to IS NULL OR a.effective_to >= hierarchy_today())
                   AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)) AS people`;
        if (busy && (busy.kids > 0 || busy.people > 0)) {
          throw new AppError('CONFLICT', 'Move the people and active child nodes away before deactivating the node', {
            reason: 'NODE_IN_USE',
            activeChildren: busy.kids,
            assignments: busy.people,
          });
        }
      }
      if (input.status === 'ACTIVE' && node.status === 'INACTIVE' && node.parentId) {
        const p = await tx.hierarchyNode.findUnique({ where: { id: node.parentId } });
        if (p?.status !== 'ACTIVE') {
          throw new AppError('CONFLICT', 'Activate the parent node first', { reason: 'PARENT_INACTIVE' });
        }
      }
      try {
        await this.updateNodeVersioned(tx, id, input.version, {
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata as Prisma.InputJsonValue } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        });
      } catch (e) {
        if (isUniqueViolation(e))
          throw new AppError('DUPLICATE', 'A node with this code already exists', { field: 'code' });
        throw e;
      }
      await historize(tx, auth.tenantId, Prisma.sql`n.id = ${id}::uuid`);
      const statusChanged = input.status !== undefined && input.status !== node.status;
      await this.finishWrite(ctx, {
        treeKey: node.treeKey,
        action: statusChanged
          ? input.status === 'INACTIVE'
            ? 'node.deactivated'
            : 'node.reactivated'
          : 'node.updated',
        entity: 'hierarchy_node',
        entityId: id,
        summary: `Node ${node.code} updated`,
        params: {
          nodeId: id,
          code: input.code ?? node.code,
          name: input.name ?? node.name,
          status: input.status ?? node.status,
        },
        affected: {},
        reason: input.reason,
        before: { code: node.code, name: node.name, status: node.status, metadata: node.metadata },
        after: input,
      });
      return this.nodeDetail(tx, id);
    });
  }

  moveNode(auth: AuthContext, id: string, input: z.infer<typeof NodeMoveRequest>) {
    return this.run(
      auth,
      async (ctx) => {
        const { tx } = ctx;
        await this.lock(ctx);
        const { node, v } = await this.treeNode(ctx, id, 'manage');
        if (node.version !== input.version) throw this.versionConflict(node.version);
        if (input.newParentId === node.parentId) {
          throw new AppError('VALIDATION_FAILED', 'The node already sits there', [
            { path: 'newParentId', message: 'same parent', reason: 'SAME_PARENT' },
          ]);
        }
        let newParentCode: string | null = null;
        if (input.newParentId) {
          const p = await this.parentNode(ctx, input.newParentId, node.treeKey, v);
          newParentCode = p.code;
          if (p.status !== 'ACTIVE') {
            throw new AppError('VALIDATION_FAILED', 'The new parent is inactive', [
              { path: 'newParentId', message: 'inactive node', reason: 'PARENT_INACTIVE' },
            ]);
          }
          const [cyc] = await tx.$queryRaw<{ c: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM hierarchy_closure WHERE ancestor_id = ${id}::uuid AND descendant_id = ${p.id}::uuid) AS c`;
          if (cyc?.c) {
            throw new AppError('VALIDATION_FAILED', 'A node cannot move below itself (cycle)', [
              { path: 'newParentId', message: 'CYCLE', reason: 'CYCLE' },
            ]);
          }
        } else if (!seesAll(v)) {
          throw new AppError('FORBIDDEN', 'Making a top-level node needs organization-wide scope', {
            reason: 'SCOPE_TOO_NARROW',
            permission: PERM.hierarchyNodeManage,
          });
        }
        await this.assertLevelRule(tx, node.treeKey, node.levelId, input.newParentId);
        const moved = Prisma.sql`SELECT descendant_id FROM hierarchy_closure WHERE ancestor_id = ${id}::uuid`;
        const movedUsers = Prisma.sql`SELECT a.user_id FROM node_user_assignments a
          WHERE a.tree_key = ${node.treeKey} AND a.is_primary AND ${validOn('a')} AND a.node_id IN (${moved})`;
        const records = await ownScopedRecords(tx, movedUsers);
        // Anchors above the OLD parent lose the subtree (bump before the closure changes).
        if (records && node.parentId) {
          await bumpAnchorsAbove(tx, node.treeKey, Prisma.sql`SELECT ${node.parentId}::uuid`);
        }
        await guardQuotas(tx, node.treeKey, [], async () => {
          await this.updateNodeVersioned(tx, id, input.version, { parentId: input.newParentId });
          await closureMoveSubtree(tx, auth.tenantId, node.treeKey, id, input.newParentId);
        });
        if (records && input.newParentId) {
          await bumpAnchorsAbove(tx, node.treeKey, Prisma.sql`SELECT ${input.newParentId}::uuid`);
        }
        await historize(tx, auth.tenantId, Prisma.sql`n.id = ${id}::uuid`);
        await this.finishWrite(ctx, {
          treeKey: node.treeKey,
          action: 'node.moved',
          entity: 'hierarchy_node',
          entityId: id,
          summary: `Node ${node.code} moved`,
          params: {
            nodeId: id,
            code: node.code,
            name: node.name,
            fromParentId: node.parentId,
            toParentId: input.newParentId,
            toParentCode: newParentCode,
          },
          affected: { nodeIds: [id] },
          reason: input.reason,
          before: { parentId: node.parentId },
          after: { parentId: input.newParentId },
          sensitive: true,
        });
        return this.nodeDetail(tx, id);
      },
      60_000,
    );
  }

  deleteNode(auth: AuthContext, id: string, input: { reason: string; version: number }) {
    return this.run(auth, async (ctx) => {
      const { tx } = ctx;
      await this.lock(ctx);
      const { node } = await this.treeNode(ctx, id, 'manage');
      if (node.version !== input.version) throw this.versionConflict(node.version);
      const [busy] = await tx.$queryRaw<{ kids: number; people: number }[]>`
        SELECT (SELECT count(*)::int FROM hierarchy_nodes c WHERE c.parent_id = ${id}::uuid AND c.deleted_at IS NULL) AS kids,
               (SELECT count(*)::int FROM node_user_assignments a WHERE a.node_id = ${id}::uuid
                 AND (a.effective_to IS NULL OR a.effective_to >= hierarchy_today())
                 AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)) AS people`;
      if (busy && (busy.kids > 0 || busy.people > 0)) {
        throw new AppError('CONFLICT', 'Only an empty leaf node can be deleted', {
          reason: 'NODE_NOT_EMPTY',
          children: busy.kids,
          assignments: busy.people,
        });
      }
      await this.updateNodeVersioned(tx, id, input.version, { deletedAt: new Date() });
      await closureRemoveNode(tx, auth.tenantId, node.treeKey, id);
      await historize(tx, auth.tenantId, Prisma.sql`n.id = ${id}::uuid`);
      await this.finishWrite(ctx, {
        treeKey: node.treeKey,
        action: 'node.deleted',
        entity: 'hierarchy_node',
        entityId: id,
        summary: `Node ${node.code} ${node.name} deleted`,
        params: { nodeId: id, code: node.code, name: node.name, parentId: node.parentId },
        affected: {},
        reason: input.reason,
        before: { code: node.code, name: node.name, parentId: node.parentId },
      });
      return { deleted: true as const, id };
    });
  }

  // ───────────────────────────── assignments ─────────────────────────────

  private async assignmentRow(tx: Tx, id: string) {
    const [r] = await tx.$queryRaw<AssignmentRow[]>`${ASSIGNMENT_SELECT} WHERE a.id = ${id}::uuid`;
    if (!r) throw new AppError('NOT_FOUND', 'Assignment not found');
    return assignmentView(r);
  }

  /** Back-dating rule (§3): before today needs org.hierarchy.backdate (sensitive). */
  assertBackdate(ctx: Ctx, day: IsoDay, path: string) {
    if (day >= ctx.today) return;
    const held = RequestContext.get()?.scopes?.has(PERM.hierarchyBackdate) ?? false;
    if (!held) {
      throw new AppError('FORBIDDEN', 'Back-dating needs the back-date permission', {
        permission: PERM.hierarchyBackdate,
        path,
      });
    }
  }

  /**
   * An assignment never starts before its node existed (code review M13): the node's first structure-history row,
   * as a calendar day in the organization's timezone → 400 BEFORE_NODE_EXISTED. Empty periods (cut by a back-dated
   * restructure, Phase 11 §2.8) do not count.
   */
  private async assertNodeExisted(ctx: Ctx, nodeId: string, from: IsoDay) {
    const [r] = await ctx.tx.$queryRaw<{ first: Date | null }[]>`
      SELECT min(h.valid_from) AS first FROM hierarchy_node_history h
       WHERE h.node_id = ${nodeId}::uuid AND (h.valid_to IS NULL OR h.valid_to > h.valid_from)`;
    if (!r?.first) return;
    const first = todayIn(ctx.tenant.timezone, r.first);
    if (from < first) {
      throw new AppError('VALIDATION_FAILED', 'The node did not exist on this date', [
        { path: 'effectiveFrom', message: `must be on or after ${first}`, reason: 'BEFORE_NODE_EXISTED' },
      ]);
    }
  }

  /** Never before the end of an existing closed primary row (§3). */
  private async assertAfterClosed(tx: Tx, treeKey: string, userId: string, from: IsoDay) {
    const [r] = await tx.$queryRaw<{ last: Date | null }[]>`
      SELECT max(effective_to) AS last FROM node_user_assignments
       WHERE user_id = ${userId}::uuid AND tree_key = ${treeKey} AND is_primary AND effective_to IS NOT NULL
         AND effective_to >= effective_from`;
    if (r?.last && from <= dateToDay(r.last)) {
      throw new AppError('VALIDATION_FAILED', 'The start overlaps an earlier assignment', [
        { path: 'effectiveFrom', message: `must be after ${dateToDay(r.last)}`, reason: 'BEFORE_CLOSED_ASSIGNMENT' },
      ]);
    }
  }

  private async assertRoleOfUser(tx: Tx, userId: string, roleId: string | null | undefined) {
    if (!roleId) return;
    const link = await tx.userRole.findFirst({ where: { userId, roleId }, select: { id: true } });
    const role = await tx.role.findFirst({ where: { id: roleId, deletedAt: null }, select: { id: true } });
    if (!link || !role) {
      throw new AppError('VALIDATION_FAILED', 'The person does not hold this role', [
        { path: 'roleId', message: 'role not held', reason: 'ROLE_NOT_HELD' },
      ]);
    }
  }

  /** User the caller may assign (404 out of scope / unknown, 409 when not ACTIVE). */
  private async assignableUser(ctx: Ctx, userId: string) {
    const user = await ctx.tx.user.findUnique({ where: { id: userId } });
    if (!user) throw new AppError('NOT_FOUND', 'User not found');
    await this.scope.assertVisible(ctx.tx, this.visible(ctx.auth, PERM.hierarchyAssign), userId);
    if (user.status !== 'ACTIVE') {
      throw new AppError('INVALID_TRANSITION', 'Only active people can be placed', { from: user.status });
    }
    return user;
  }

  /**
   * No placement may widen anyone's reach beyond the actor's (security audit H1). With organization-wide scope for
   * hierarchy.assignment.manage everything is allowed. Otherwise:
   *  - the actor never places THEMSELF (a secondary assignment below their node would widen their own subtree);
   *  - for every permission the assignee holds with a subtree scope of the node's tree, the assignee's reach from
   *    the actor's anchor (distance to the node + the assignee's scopeMaxDepth, unlimited = ∞) must not exceed the
   *    actor's own scopeMaxDepth for that permission; and the actor's own scope for it is of the same kind (or ORG):
   *    the reporting line is not inside the territory, nor the other way round.
   * → 403 FORBIDDEN details.reason SCOPE_ESCALATION (+ scopedPermission). Applies to assign, transfer and the
   * POST /admin/users placement.
   */
  private async assertNoEscalation(ctx: Ctx, node: { id: string; treeKey: string }, userId: string) {
    const { tx, auth } = ctx;
    const g = this.scope.grantOf(PERM.hierarchyAssign);
    if (g.scope === 'ORG') return;
    if (userId === auth.userId) {
      throw new AppError('FORBIDDEN', 'You cannot place yourself; ask someone with organization-wide scope', {
        reason: 'SCOPE_ESCALATION',
        permission: PERM.hierarchyAssign,
        scopedPermission: PERM.hierarchyAssign,
      });
    }
    // Only the two scope trees feed data scopes; a placement in any other tree widens nobody's reach.
    const subtreeOfTree =
      node.treeKey === REPORTING_TREE
        ? 'REPORTING_SUBTREE'
        : node.treeKey === TERRITORY_TREE
          ? 'TERRITORY_SUBTREE'
          : null;
    if (!subtreeOfTree) return;
    const [d] = await tx.$queryRaw<{ dist: number | null }[]>`
      SELECT min(c.depth)::int AS dist FROM node_user_assignments a
        JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
       WHERE a.user_id = ${auth.userId}::uuid AND a.tree_key = ${node.treeKey} AND ${validOn('a')}
         AND c.descendant_id = ${node.id}::uuid`;
    const dist = d?.dist ?? Number.POSITIVE_INFINITY;
    const target = await this.authz.resolve(tx, ctx.tenant, userId);
    for (const [k, eg] of [...target.scopes.entries()].sort(([x], [y]) => x.localeCompare(y))) {
      if (eg.scope !== subtreeOfTree) continue;
      const ag = this.scope.grantOf(k);
      if (ag.scope === 'ORG') continue;
      // the other tree, or only themself: nothing the actor sees contains a part of this tree
      if (ag.scope === subtreeOfTree) {
        if (ag.maxDepth === null ? Number.isFinite(dist) : dist + (eg.maxDepth ?? Infinity) <= ag.maxDepth) continue;
      }
      const e = escalation(k, eg, ag);
      throw new AppError('FORBIDDEN', `This placement would let the person see further than you can: ${e.why}`, {
        ...e.details,
        permission: PERM.hierarchyAssign,
      });
    }
  }

  /** Scope-version bookkeeping after `userId` left `fromNode` and / or joined `toNode`. */
  private async scopeMoved(ctx: Ctx, treeKey: string, userId: string, nodes: (string | null)[]) {
    // Phase 6: pending approvals routed through this person's old position are re-routed in the same transaction
    // (dated moves take effect through the hourly approvals job).
    await this.lifecycle?.emit(ctx.tx, { tenantId: ctx.auth.tenantId, userIds: [userId], change: 'TRANSFERRED' });
    await bumpUsers(ctx.tx, Prisma.sql`SELECT ${userId}::uuid`);
    const ids = nodes.filter((x): x is string => !!x);
    if (ids.length && (await ownScopedRecords(ctx.tx, Prisma.sql`SELECT ${userId}::uuid`))) {
      await bumpAnchorsAbove(ctx.tx, treeKey, Prisma.sql`SELECT unnest(${ids}::uuid[])`);
    }
  }

  private async assignableNode(ctx: Ctx, nodeId: string) {
    const node = await this.visibleNode(ctx, nodeId, PERM.hierarchyAssign);
    if (node.status !== 'ACTIVE') {
      throw new AppError('VALIDATION_FAILED', 'The node is inactive', [
        { path: 'nodeId', message: 'inactive node', reason: 'NODE_INACTIVE' },
      ]);
    }
    return node;
  }

  /** The person already has a row on this node valid on / after `from` (any primary flag) → 409 ALREADY_ON_NODE. */
  private async assertNotOnNode(tx: Tx, userId: string, nodeId: string, from: IsoDay) {
    const clash = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM node_user_assignments WHERE user_id = ${userId}::uuid AND node_id = ${nodeId}::uuid
           AND (effective_to IS NULL OR effective_to >= ${from}::date) AND (effective_to IS NULL OR effective_to >= effective_from)`;
    if (clash.length) {
      throw new AppError('CONFLICT', 'The person already sits on this node', {
        reason: 'ALREADY_ON_NODE',
        assignmentId: clash[0]!.id,
      });
    }
  }

  createAssignment(auth: AuthContext, input: z.infer<typeof AssignmentCreateRequest>) {
    return this.run(auth, (ctx) => this.assignIn(ctx, input));
  }

  /**
   * Places a person (inside the caller's transaction). `newUser`: the person was created in this transaction by the
   * caller (POST /admin/users placement) — not yet visible through any subtree, so only the node is scope-checked.
   */
  async assignIn(ctx: Ctx, input: z.infer<typeof AssignmentCreateRequest>, opts: { newUser?: boolean } = {}) {
    const { tx, auth } = ctx;
    await this.lock(ctx);
    const node = await this.assignableNode(ctx, input.nodeId);
    const user = opts.newUser
      ? await tx.user.findUniqueOrThrow({ where: { id: input.userId } })
      : await this.assignableUser(ctx, input.userId);
    await this.assertNoEscalation(ctx, node, user.id);
    await this.assertRoleOfUser(tx, user.id, input.roleId);
    const from = input.effectiveFrom ?? ctx.today;
    this.assertBackdate(ctx, from, 'effectiveFrom');
    await this.assertNodeExisted(ctx, node.id, from);
    if (input.isPrimary) {
      await this.assertAfterClosed(tx, node.treeKey, user.id, from);
      const open = await tx.$queryRaw<{ id: string }[]>`
          SELECT id::text FROM node_user_assignments
           WHERE user_id = ${user.id}::uuid AND tree_key = ${node.treeKey} AND is_primary
             AND (effective_to IS NULL OR effective_to >= ${from}::date)
             AND (effective_to IS NULL OR effective_to >= effective_from)`;
      if (open.length) {
        throw new AppError('CONFLICT', 'The person is already placed in this tree; use transfer', {
          reason: 'ALREADY_PLACED',
          assignmentId: open[0]!.id,
        });
      }
    }
    await this.assertNotOnNode(tx, user.id, node.id, from);
    const created = await guardQuotas(tx, node.treeKey, [from], () =>
      tx.nodeUserAssignment.create({
        data: {
          tenantId: auth.tenantId,
          treeKey: node.treeKey,
          nodeId: node.id,
          userId: user.id,
          roleId: input.roleId ?? null,
          isPrimary: input.isPrimary,
          effectiveFrom: dayToDate(from),
          createdBy: auth.userId,
        },
      }),
    );
    await this.scopeMoved(ctx, node.treeKey, user.id, [node.id]);
    const view = await this.assignmentRow(tx, created.id);
    await this.finishWrite(ctx, {
      treeKey: node.treeKey,
      action: 'assignment.created',
      entity: 'node_user_assignment',
      entityId: created.id,
      summary: `${user.name} placed on ${node.code} from ${from}${input.isPrimary ? '' : ' (secondary)'}`,
      params: {
        assignmentId: created.id,
        userId: user.id,
        userName: user.name,
        nodeId: node.id,
        nodeCode: node.code,
        nodeName: node.name,
        isPrimary: input.isPrimary,
        effectiveFrom: from,
      },
      affected: { userIds: [user.id], nodeIds: [node.id] },
      reason: input.reason,
      after: view,
      sensitive: from < ctx.today,
      payload: { userId: user.id, nodeId: node.id },
    });
    return view;
  }

  endAssignment(auth: AuthContext, id: string, input: z.infer<typeof AssignmentEndRequest>) {
    return this.run(auth, (ctx) => this.endAssignmentIn(ctx, id, input));
  }

  /** Closes an open assignment inside the caller's transaction (employee territories, exit wizard). */
  async endAssignmentIn(ctx: Ctx, id: string, input: z.infer<typeof AssignmentEndRequest>) {
    {
      const { tx, auth } = ctx;
      await this.lock(ctx);
      const row = await tx.nodeUserAssignment.findUnique({ where: { id } });
      if (!row) throw new AppError('NOT_FOUND', 'Assignment not found');
      await this.visibleNode(ctx, row.nodeId, PERM.hierarchyAssign);
      await this.scope.assertVisible(tx, this.visible(auth, PERM.hierarchyAssign), row.userId, 'Assignment');
      if (row.version !== input.version) throw this.versionConflict(row.version);
      if (row.effectiveTo) {
        throw new AppError('INVALID_TRANSITION', 'The assignment is already closed (closed rows never change)', {
          reason: 'ALREADY_CLOSED',
        });
      }
      const to = input.effectiveTo ?? addDays(ctx.today, -1);
      const from = dateToDay(row.effectiveFrom);
      if (to < addDays(from, -1)) {
        throw new AppError('VALIDATION_FAILED', 'The end is before the start', [
          { path: 'effectiveTo', message: `must be on or after ${addDays(from, -1)}`, reason: 'END_BEFORE_START' },
        ]);
      }
      this.assertBackdate(ctx, addDays(to, 1), 'effectiveTo');
      await this.closeAssignment(tx, id, input.version, {
        effectiveTo: dayToDate(to),
        endedBy: auth.userId,
        endReason: input.reason,
      });
      await this.scopeMoved(ctx, row.treeKey, row.userId, [row.nodeId]);
      const view = await this.assignmentRow(tx, id);
      await this.finishWrite(ctx, {
        treeKey: row.treeKey,
        action: 'assignment.ended',
        entity: 'node_user_assignment',
        entityId: id,
        summary: `${view.userName} leaves ${view.nodeCode} after ${to}`,
        params: {
          assignmentId: id,
          userId: row.userId,
          userName: view.userName,
          nodeId: row.nodeId,
          nodeCode: view.nodeCode,
          nodeName: view.nodeName,
          effectiveTo: to,
        },
        affected: { userIds: [row.userId], nodeIds: [row.nodeId] },
        reason: input.reason,
        before: { effectiveTo: null },
        after: { effectiveTo: to },
        payload: { userId: row.userId, nodeId: row.nodeId },
      });
      return view;
    }
  }

  transfer(auth: AuthContext, userId: string, input: z.infer<typeof TransferRequest>) {
    return this.run(auth, (ctx) => this.transferIn(ctx, userId, input));
  }

  /** Primary move inside the caller's transaction (transfer wizard). */
  async transferIn(ctx: Ctx, userId: string, input: z.infer<typeof TransferRequest>) {
    {
      const { tx, auth } = ctx;
      await this.lock(ctx);
      const node = await this.assignableNode(ctx, input.toNodeId);
      if (node.treeKey !== input.treeKey) {
        throw new AppError('VALIDATION_FAILED', 'The node belongs to another tree', [
          { path: 'toNodeId', message: 'other tree', reason: 'OTHER_TREE' },
        ]);
      }
      const user = await this.assignableUser(ctx, userId);
      await this.assertNoEscalation(ctx, node, userId);
      const from = input.effectiveFrom ?? ctx.today;
      this.assertBackdate(ctx, from, 'effectiveFrom');
      await this.assertNodeExisted(ctx, node.id, from);
      const opens = await tx.nodeUserAssignment.findMany({
        where: { userId, treeKey: node.treeKey, isPrimary: true, effectiveTo: null },
      });
      const open = opens[0] ?? null;
      const future = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM node_user_assignments
         WHERE user_id = ${userId}::uuid AND tree_key = ${node.treeKey} AND is_primary
           AND effective_to IS NOT NULL AND effective_to >= ${from}::date AND effective_to >= effective_from`;
      if ((future[0]?.n ?? 0) > 0) {
        throw new AppError('CONFLICT', 'A dated change for this person is already planned', {
          reason: 'PENDING_DATED_CHANGE',
        });
      }
      if (open) {
        await this.visibleNode(ctx, open.nodeId, PERM.hierarchyAssign);
        if (open.nodeId === node.id) {
          throw new AppError('VALIDATION_FAILED', 'The person already sits on this node', [
            { path: 'toNodeId', message: 'same node', reason: 'SAME_NODE' },
          ]);
        }
        if (from < dateToDay(open.effectiveFrom)) {
          throw new AppError('VALIDATION_FAILED', 'The transfer starts before the current assignment', [
            {
              path: 'effectiveFrom',
              message: `must be on or after ${dateToDay(open.effectiveFrom)}`,
              reason: 'BEFORE_CURRENT_ASSIGNMENT',
            },
          ]);
        }
      } else {
        await this.assertAfterClosed(tx, node.treeKey, userId, from);
      }
      // A secondary row on the target node would collide with the new primary (code review M1).
      await this.assertNotOnNode(tx, userId, node.id, from);
      const roleId = input.roleId === undefined ? (open?.roleId ?? null) : input.roleId;
      await this.assertRoleOfUser(tx, userId, roleId);
      const opened = await guardQuotas(tx, node.treeKey, [from], async () => {
        if (open) {
          await this.closeAssignment(tx, open.id, open.version, {
            effectiveTo: dayToDate(addDays(from, -1)),
            endedBy: auth.userId,
            endReason: input.reason,
          });
        }
        return tx.nodeUserAssignment.create({
          data: {
            tenantId: auth.tenantId,
            treeKey: node.treeKey,
            nodeId: node.id,
            userId,
            roleId,
            isPrimary: true,
            effectiveFrom: dayToDate(from),
            createdBy: auth.userId,
          },
        });
      });
      await this.scopeMoved(ctx, node.treeKey, userId, [open?.nodeId ?? null, node.id]);
      const closedView = open ? await this.assignmentRow(tx, open.id) : null;
      const openedView = await this.assignmentRow(tx, opened.id);
      await this.finishWrite(ctx, {
        treeKey: node.treeKey,
        action: 'assignment.transferred',
        entity: 'node_user_assignment',
        entityId: opened.id,
        summary: `${user.name} ${open ? `moved from ${closedView!.nodeCode} ` : 'placed '}to ${node.code} from ${from}`,
        params: {
          assignmentId: opened.id,
          closedAssignmentId: open?.id ?? null,
          userId,
          userName: user.name,
          fromNodeId: open?.nodeId ?? null,
          fromNodeCode: closedView?.nodeCode ?? null,
          toNodeId: node.id,
          toNodeCode: node.code,
          toNodeName: node.name,
          effectiveFrom: from,
        },
        affected: { userIds: [userId], nodeIds: [node.id, ...(open ? [open.nodeId] : [])] },
        reason: input.reason,
        before: closedView,
        after: openedView,
        sensitive: true,
        payload: { userId, fromNodeId: open?.nodeId ?? null, toNodeId: node.id, effectiveFrom: from },
      });
      return { closed: closedView, opened: openedView };
    }
  }

  /**
   * Reactivating a person brings their placements back into the quota counts (only ACTIVE people count): run the
   * user write under the hierarchy lock and refuse it (409 QUOTA_EXCEEDED) when any tree they are placed in (today
   * or later) would gain or worsen a violation (security audit M5). Runs inside the caller's tenant transaction.
   */
  async guardReactivation<T>(tx: Tx, tenantId: string, userId: string, write: () => Promise<T>): Promise<T> {
    const trees = await tx.$queryRaw<{ tree_key: string }[]>`
      SELECT DISTINCT tree_key FROM node_user_assignments
       WHERE user_id = ${userId}::uuid AND (effective_to IS NULL OR effective_to >= hierarchy_today())
         AND (effective_to IS NULL OR effective_to >= effective_from)
       ORDER BY tree_key`;
    if (!trees.length) return write();
    await lockHierarchy(tx, tenantId);
    let run = write;
    for (const t of trees) {
      const inner = run;
      run = () => guardQuotas(tx, t.tree_key, [], inner);
    }
    return run();
  }
}
