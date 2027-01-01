import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import { type DataScope, Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { grantsFor, isSubtree, OWN_GRANT, type ScopeGrant, type ScopeGrants } from './scope.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../hierarchy/hierarchy-sql.js';

/**
 * The actor's data scope for one action. No id list is ever materialized: filters are SQL subqueries (M3). A record is
 * visible when EVERY grant covers it: an action that needs two permissions may have two (reporting line and territory).
 * There is deliberately no single `scope` to read; `seesAll` and `scopeName` answer for all of them.
 */
export type Visible = { actorId: string; grants: ScopeGrants };

/** The whole organization, without any limit? */
export const seesAll = (v: Visible): boolean => v.grants.every((g) => g.scope === 'ORG');

/** Only the person's own records? */
export const seesOwnOnly = (v: Visible): boolean => v.grants.some((g) => g.scope === 'OWN');

/** Work of the system, or a rule that needs no person's scope. */
export const visibleAs = (scope: 'ORG' | 'OWN', actorId: string): Visible => ({
  actorId,
  grants: [{ scope, maxDepth: null }],
});

/** For audit rows and stored files: ORG, REPORTING_SUBTREE, …, or both subtrees joined by "+". */
export const scopeName = (v: Visible): string => v.grants.map((g) => g.scope).join('+');

/** One value of the enum for a stored file: ORG only for the whole organization, else the first of its grants. */
export const storedScope = (v: Visible): DataScope => (seesAll(v) ? 'ORG' : v.grants[0].scope);

/** True only when every part is (AND). */
const allOf = (parts: Prisma.Sql[]): Prisma.Sql =>
  parts.length === 1 ? parts[0]! : Prisma.sql`(${Prisma.join(parts, ' AND ')})`;

/** Tree whose closure a subtree scope walks (REPORTING_SUBTREE → ORG_REPORTING, TERRITORY_SUBTREE → TERRITORY). */
export const treeOfScope = (scope: DataScope): string =>
  scope === 'TERRITORY_SUBTREE' ? TERRITORY_TREE : REPORTING_TREE;

/**
 * Does an opening with these grants open nodes of this tree at all (figureNodeSql, PHASE11_CONTRACT §4.1)? Every grant
 * must: ORG, or a subtree scope of this tree. One grant of the other tree, or OWN, opens no node of it.
 */
export const opensNodesOf = (v: Pick<Visible, 'grants'>, treeKey: string): boolean =>
  v.grants.every((g) => g.scope === 'ORG' || (isSubtree(g.scope) && treeOfScope(g.scope) === treeKey));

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
  /** Scope of the current request's actor for ONE permission. */
  grantOf(key: string): ScopeGrant {
    return RequestContext.get()?.scopes?.get(key) ?? OWN_GRANT;
  }

  /**
   * What `auth` may see for the action needing `keys` (`all` = every key, `any` = one of them). The permission is
   * mandatory (no "broadest scope" shortcut): OWN when the request carries no scopes (the safe default).
   */
  visible(auth: Pick<AuthContext, 'userId'>, keys: string | readonly string[], mode: 'all' | 'any' = 'all'): Visible {
    const grants = grantsFor(RequestContext.get()?.scopes, typeof keys === 'string' ? [keys] : keys, mode);
    return { actorId: auth.userId, grants };
  }

  /**
   * `SELECT id` of the users in the actor's subtree (PHASE5_CONTRACT §4): the actor, plus every user whose PRIMARY
   * assignment of `treeKey` (valid today, organization timezone) is on a node in the closure subtree of any node where
   * the actor holds a primary or secondary assignment valid today, limited to `maxDepth` closure levels (1 = the
   * actor's node and its child nodes). An unplaced actor sees only themself. `day`: another day than today.
   */
  subtree(root: string, maxDepth: number | null = null, treeKey: string = REPORTING_TREE, day?: string): Prisma.Sql {
    return Prisma.sql`SELECT ${root}::uuid AS id
      UNION
      SELECT t.user_id AS id
        FROM (${this.placesOf(root, treeKey, day)}) a
        JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
        JOIN node_user_assignments t ON t.node_id = c.descendant_id
       WHERE t.tree_key = ${treeKey} AND t.is_primary AND ${validOn('t', day)}
         ${maxDepth != null ? Prisma.sql`AND c.depth <= ${maxDepth}` : Prisma.empty}`;
  }

  /**
   * Nodes of `treeKey` where this person is placed on `day`: a step of its own (OFFSET 0), so that only this person's rows
   * are read. Without statistics, or for an organization that they do not know yet, PostgreSQL began with everybody and
   * looked for this person again among all people of each node above them: 2 100 people on one node, 4.3 million rows.
   */
  private placesOf(userId: string, treeKey: string, day?: string): Prisma.Sql {
    return Prisma.sql`SELECT p.node_id FROM node_user_assignments p
       WHERE p.user_id = ${userId}::uuid AND p.tree_key = ${treeKey} AND ${validOn('p', day)} OFFSET 0`;
  }

  /** Tree whose closure a subtree scope walks (REPORTING_SUBTREE → ORG_REPORTING, TERRITORY_SUBTREE → TERRITORY). */
  treeOf(scope: DataScope): string {
    return treeOfScope(scope);
  }

  private users(actorId: string, g: ScopeGrant): Prisma.Sql {
    return this.subtree(actorId, g.maxDepth, this.treeOf(g.scope));
  }

  /**
   * SQL predicate "`column` is a node of `treeKey` the actor may see" (hierarchy screens): ORG = every node; OWN = the
   * nodes the actor is assigned to; subtree scopes = the closure subtree (≤ maxDepth) below the actor's nodes of THAT
   * tree (the scope says how far, the tree says where).
   */
  nodeSql(v: Visible, treeKey: string, column: Prisma.Sql): Prisma.Sql {
    return allOf(v.grants.map((g) => this.nodeGrantSql(v.actorId, g, treeKey, column)));
  }

  private nodeGrantSql(actorId: string, g: ScopeGrant, treeKey: string, column: Prisma.Sql): Prisma.Sql {
    if (g.scope === 'ORG') return Prisma.sql`TRUE`;
    const anchors = Prisma.sql`SELECT a.node_id FROM node_user_assignments a
       WHERE a.user_id = ${actorId}::uuid AND a.tree_key = ${treeKey} AND ${validOn('a')}`;
    if (g.scope === 'OWN') return Prisma.sql`${column} IN (${anchors})`;
    return Prisma.sql`${column} IN (
      SELECT c.descendant_id FROM hierarchy_closure c WHERE c.ancestor_id IN (${anchors})
      ${g.maxDepth != null ? Prisma.sql`AND c.depth <= ${g.maxDepth}` : Prisma.empty})`;
  }

  // ───────────────────────────── figures (PHASE11_CONTRACT §2.8) ─────────────────────────────

  /**
   * SQL predicate "the figure of node `column` of `treeKey` is open to the actor". Stricter than nodeSql: a subtree
   * scope opens only nodes of its OWN tree, OWN opens none — the sum of any other node would contain people outside
   * the scope. `today` = the organization's day (a parameter, so a figure never depends on the database clock).
   */
  figureNodeSql(v: Visible, treeKey: string, column: Prisma.Sql, today: string): Prisma.Sql {
    return allOf(
      v.grants.map((g) => {
        if (g.scope === 'ORG') return Prisma.sql`TRUE`;
        if (!opensNodesOf({ grants: [g] }, treeKey)) return Prisma.sql`FALSE`;
        return Prisma.sql`${column} IN (
          SELECT c.descendant_id FROM (${this.placesOf(v.actorId, treeKey, today)}) a
            JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
           ${g.maxDepth != null ? Prisma.sql`WHERE c.depth <= ${g.maxDepth}` : Prisma.empty})`;
      }),
    );
  }

  /** SQL predicate "the figures of person `column` are open to the actor": covered by EVERY grant on `today`. */
  figureUserSql(v: Visible, column: Prisma.Sql, today: string): Prisma.Sql {
    return allOf(
      v.grants.map((g) => {
        if (g.scope === 'ORG') return Prisma.sql`TRUE`;
        if (g.scope === 'OWN') return Prisma.sql`${column} = ${v.actorId}::uuid`;
        return Prisma.sql`${column} IN (${this.subtree(v.actorId, g.maxDepth, this.treeOf(g.scope), today)})`;
      }),
    );
  }

  /** Is the node inside the scope (node trees)? */
  async isNodeVisible(tx: Tx, v: Visible, treeKey: string, nodeId: string): Promise<boolean> {
    if (seesAll(v)) return true;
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
    return this.ownerSql(v, Prisma.sql`${a}.assigned_user_id`, Prisma.sql`${a}.territory_node_id`);
  }

  /** The rule of customerSql for any pair "employee, territory node" (a customer, or one of its assignments). */
  ownerSql(v: Visible, user: Prisma.Sql, node: Prisma.Sql): Prisma.Sql {
    return this.perGrant(v, (one, scope) =>
      scope === 'TERRITORY_SUBTREE'
        ? Prisma.sql`(${this.sql(one, user)} OR ${this.nodeSql(one, TERRITORY_TREE, node)})`
        : this.sql(one, user),
    );
  }

  /**
   * A predicate made of several parts ("its employee OR its territory is visible") must hold for each grant by itself:
   * `part` gets one grant at a time, and the results are joined with AND. Only then is the list of an action that needs
   * two permissions exactly what is in both of their lists.
   */
  perGrant(v: Visible, part: (one: Visible, scope: DataScope) => Prisma.Sql): Prisma.Sql {
    return allOf(v.grants.map((g) => part({ actorId: v.actorId, grants: [g] }, g.scope)));
  }

  /** SQL predicate "visit `alias` is visible": its employee is; with TERRITORY_SUBTREE also when its customer is. */
  visitSql(v: Visible, alias = 't'): Prisma.Sql {
    const t = Prisma.raw(alias);
    return this.perGrant(v, (one, scope) =>
      scope === 'TERRITORY_SUBTREE'
        ? Prisma.sql`(${this.sql(one, Prisma.sql`${t}.user_id`)} OR EXISTS (SELECT 1 FROM customers vc
              WHERE vc.id = ${t}.customer_id AND ${this.customerSql(one, 'vc')}))`
        : this.sql(one, Prisma.sql`${t}.user_id`),
    );
  }

  /** Is the customer (live or deleted) inside the scope? */
  async isCustomerVisible(tx: Tx, v: Visible, customerId: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${this.customerSql(v, 'c')} AS ok FROM customers c WHERE c.id = ${customerId}::uuid`;
    return row?.ok === true;
  }

  /** SQL predicate "`column` is a user the actor may see" (TRUE for ORG). */
  sql(v: Visible, column: Prisma.Sql): Prisma.Sql {
    return allOf(v.grants.map((g) => this.userGrantSql(v.actorId, g, column)));
  }

  private userGrantSql(actorId: string, g: ScopeGrant, column: Prisma.Sql): Prisma.Sql {
    switch (g.scope) {
      case 'ORG':
        return Prisma.sql`TRUE`;
      case 'OWN':
        return Prisma.sql`${column} = ${actorId}::uuid`;
      case 'REPORTING_SUBTREE':
      case 'TERRITORY_SUBTREE':
        return Prisma.sql`${column} IN (${this.users(actorId, g)})`;
    }
  }

  /** As sql(), for a TEXT column holding user ids (e.g. audit_logs.entity_id): compared as text, never cast. */
  sqlText(v: Visible, column: Prisma.Sql): Prisma.Sql {
    const one = (g: ScopeGrant): Prisma.Sql => {
      switch (g.scope) {
        case 'ORG':
          return Prisma.sql`TRUE`;
        case 'OWN':
          return Prisma.sql`${column} = ${v.actorId}`;
        case 'REPORTING_SUBTREE':
        case 'TERRITORY_SUBTREE':
          return Prisma.sql`${column} IN (SELECT s.id::text FROM (${this.users(v.actorId, g)}) s)`;
      }
    };
    return allOf(v.grants.map(one));
  }

  /**
   * One EXISTS query (no list). ORG = any user of the organization of `tx` (RLS): an unknown or other-organization id
   * is not visible (TE7-2), so callers answer 404 instead of acting on nothing.
   */
  async isVisible(tx: Tx, v: Visible, userId: string): Promise<boolean> {
    if (seesAll(v)) {
      const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = ${userId}::uuid) AS ok`;
      return row?.ok === true;
    }
    if (seesOwnOnly(v)) return userId === v.actorId;
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${this.sql(v, Prisma.sql`${userId}::uuid`)} AS ok`;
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
    if (v.grants.every((g) => !isSubtree(g.scope))) return scopeName(v);
    const u = await tx.user.findUnique({ where: { id: v.actorId }, select: { scopeVersion: true } });
    // The depth is part of the binding only when set (unchanged cursors for unlimited subtrees).
    const names = v.grants.map((g) => `${g.scope}${g.maxDepth != null ? `/d${g.maxDepth}` : ''}`);
    return `${names.join('+')}:${u?.scopeVersion ?? 0}`;
  }
}
