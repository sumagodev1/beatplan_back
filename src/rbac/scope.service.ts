import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import { type DataScope, Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { grantFor, type ScopeGrant } from './scope.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../hierarchy/hierarchy-sql.js';

/** The actor's data scope for one action. No id list is ever materialized: filters are SQL subqueries (M3). */
export type Visible = { scope: DataScope; actorId: string; maxDepth?: number | null };

/**
 * Data-scope engine (PHASE4_CONTRACT §5), applied in the services (repository layer), never in controllers. The
 * caller's scopes come from TenantGuard (database, cached by authz version) — never from the client. Scope is resolved
 * PER PERMISSION (CR-006, docs/generated/DATA_SCOPE_RULES.md): every call names the permission(s) of the action, and
 * only roles holding them contribute their scope. Since Phase 5 the visible set is read from the hierarchy
 * closure table + effective-dated node assignments (PHASE5_CONTRACT §4), embedded as a SQL subquery in the caller's
 * query, so it is never loaded into memory nor sent back as an IN list (no bind-parameter limit, one plan).
 */
@Injectable()
export class ScopeService {
  /** Scope of the current request's actor for the action needing `keys` (`all` = every key, `any` = one of them). */
  grantOf(keys: string | readonly string[], mode: 'all' | 'any' = 'all'): ScopeGrant {
    return grantFor(RequestContext.get()?.scopes, typeof keys === 'string' ? [keys] : keys, mode);
  }

  /**
   * What `auth` may see for the action needing `keys`. The permission is mandatory (no "broadest scope" shortcut):
   * OWN when the request carries no scopes (the safe default).
   */
  visible(auth: Pick<AuthContext, 'userId'>, keys: string | readonly string[], mode: 'all' | 'any' = 'all'): Visible {
    const g = this.grantOf(keys, mode);
    return { scope: g.scope, actorId: auth.userId, maxDepth: g.maxDepth };
  }

  /**
   * `SELECT id` of the users in the actor's subtree (PHASE5_CONTRACT §4): the actor, plus every user whose PRIMARY
   * assignment of `treeKey` (valid today, organization timezone) is on a node in the closure subtree of any node where
   * the actor holds a primary or secondary assignment valid today, limited to `maxDepth` closure levels (1 = the
   * actor's node and its child nodes). An unplaced actor sees only themself.
   */
  subtree(root: string, maxDepth: number | null = null, treeKey: string = REPORTING_TREE): Prisma.Sql {
    return Prisma.sql`SELECT ${root}::uuid AS id
      UNION
      SELECT t.user_id AS id
        FROM node_user_assignments a
        JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
        JOIN node_user_assignments t ON t.node_id = c.descendant_id
       WHERE a.user_id = ${root}::uuid AND a.tree_key = ${treeKey} AND ${validOn('a')}
         AND t.tree_key = ${treeKey} AND t.is_primary AND ${validOn('t')}
         ${maxDepth != null ? Prisma.sql`AND c.depth <= ${maxDepth}` : Prisma.empty}`;
  }

  /** Tree whose closure a subtree scope walks (REPORTING_SUBTREE → ORG_REPORTING, TERRITORY_SUBTREE → TERRITORY). */
  treeOf(scope: DataScope): string {
    return scope === 'TERRITORY_SUBTREE' ? TERRITORY_TREE : REPORTING_TREE;
  }

  private users(v: Visible): Prisma.Sql {
    return this.subtree(v.actorId, v.maxDepth ?? null, this.treeOf(v.scope));
  }

  /**
   * SQL predicate "`column` is a node of `treeKey` the actor may see" (hierarchy screens): ORG = every node; OWN = the
   * nodes the actor is assigned to; subtree scopes = the closure subtree (≤ maxDepth) below the actor's nodes of THAT
   * tree (the scope says how far, the tree says where).
   */
  nodeSql(v: Visible, treeKey: string, column: Prisma.Sql): Prisma.Sql {
    if (v.scope === 'ORG') return Prisma.sql`TRUE`;
    const anchors = Prisma.sql`SELECT a.node_id FROM node_user_assignments a
       WHERE a.user_id = ${v.actorId}::uuid AND a.tree_key = ${treeKey} AND ${validOn('a')}`;
    if (v.scope === 'OWN') return Prisma.sql`${column} IN (${anchors})`;
    return Prisma.sql`${column} IN (
      SELECT c.descendant_id FROM hierarchy_closure c WHERE c.ancestor_id IN (${anchors})
      ${v.maxDepth != null ? Prisma.sql`AND c.depth <= ${v.maxDepth}` : Prisma.empty})`;
  }

  /** Is the node inside the scope (node trees)? */
  async isNodeVisible(tx: Tx, v: Visible, treeKey: string, nodeId: string): Promise<boolean> {
    if (v.scope === 'ORG') return true;
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${this.nodeSql(v, treeKey, Prisma.sql`${nodeId}::uuid`)} AS ok`;
    return row?.ok === true;
  }

  /** Out-of-scope node → 404 NOT_FOUND. */
  async assertNodeVisible(tx: Tx, v: Visible, treeKey: string, nodeId: string): Promise<void> {
    if (!(await this.isNodeVisible(tx, v, treeKey, nodeId))) throw new AppError('NOT_FOUND', 'Node not found');
  }

  /**
   * SQL predicate "customer `alias` is visible" (PHASE7_CONTRACT §3): its assigned employee is visible; with
   * TERRITORY_SUBTREE also when its territory node is inside the actor's territory subtree (customers of a territory
   * are visible even when unassigned or assigned to someone outside the subtree).
   */
  customerSql(v: Visible, alias = 'c'): Prisma.Sql {
    const a = Prisma.raw(alias);
    const byUser = this.sql(v, Prisma.sql`${a}.assigned_user_id`);
    if (v.scope !== 'TERRITORY_SUBTREE') return byUser;
    return Prisma.sql`(${byUser} OR ${this.nodeSql(v, TERRITORY_TREE, Prisma.sql`${a}.territory_node_id`)})`;
  }

  /** Is the customer (live or deleted) inside the scope? */
  async isCustomerVisible(tx: Tx, v: Visible, customerId: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${this.customerSql(v, 'c')} AS ok FROM customers c WHERE c.id = ${customerId}::uuid`;
    return row?.ok === true;
  }

  /** SQL predicate "`column` is a user the actor may see" (TRUE for ORG). */
  sql(v: Visible, column: Prisma.Sql): Prisma.Sql {
    switch (v.scope) {
      case 'ORG':
        return Prisma.sql`TRUE`;
      case 'OWN':
        return Prisma.sql`${column} = ${v.actorId}::uuid`;
      case 'REPORTING_SUBTREE':
      case 'TERRITORY_SUBTREE':
        return Prisma.sql`${column} IN (${this.users(v)})`;
    }
  }

  /** As sql(), for a TEXT column holding user ids (e.g. audit_logs.entity_id): compared as text, never cast. */
  sqlText(v: Visible, column: Prisma.Sql): Prisma.Sql {
    switch (v.scope) {
      case 'ORG':
        return Prisma.sql`TRUE`;
      case 'OWN':
        return Prisma.sql`${column} = ${v.actorId}`;
      case 'REPORTING_SUBTREE':
      case 'TERRITORY_SUBTREE':
        return Prisma.sql`${column} IN (SELECT s.id::text FROM (${this.users(v)}) s)`;
    }
  }

  /**
   * One EXISTS query (no list). ORG = any user of the organization of `tx` (RLS): an unknown or other-organization id
   * is not visible (TE7-2), so callers answer 404 instead of acting on nothing.
   */
  async isVisible(tx: Tx, v: Visible, userId: string): Promise<boolean> {
    if (v.scope === 'ORG') {
      const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = ${userId}::uuid) AS ok`;
      return row?.ok === true;
    }
    if (v.scope === 'OWN') return userId === v.actorId;
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM (${this.users(v)}) s WHERE s.id = ${userId}::uuid) AS ok`;
    return row?.ok === true;
  }

  /** Out-of-scope id → 404 NOT_FOUND (no existence leak, §5). */
  async assertVisible(tx: Tx, v: Visible, userId: string, what = 'User'): Promise<void> {
    if (!(await this.isVisible(tx, v, userId))) throw new AppError('NOT_FOUND', `${what} not found`);
  }

  /**
   * What a sync cursor of a scoped dataset is bound to (M4): the scope + the actor's `users.scope_version`, which is
   * bumped only when a user WITH scoped records moves into / out of the actor's subtree. A hire or a transfer of a
   * user without records no longer forces the whole management chain to re-pull.
   */
  async cursorBinding(tx: Tx, v: Visible): Promise<string> {
    if (v.scope === 'ORG' || v.scope === 'OWN') return v.scope;
    const u = await tx.user.findUnique({ where: { id: v.actorId }, select: { scopeVersion: true } });
    // The depth is part of the binding only when set (unchanged cursors for unlimited subtrees).
    return `${v.scope}${v.maxDepth != null ? `/d${v.maxDepth}` : ''}:${u?.scopeVersion ?? 0}`;
  }
}
