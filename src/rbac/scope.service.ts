import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import { type DataScope, Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { grantFor, type ScopeGrant } from './scope.js';

/** The actor's data scope for one action. No id list is ever materialized: filters are SQL subqueries (M3). */
export type Visible = { scope: DataScope; actorId: string; maxDepth?: number | null };

/**
 * Data-scope engine (PHASE4_CONTRACT §5), applied in the services (repository layer), never in controllers. The
 * caller's scopes come from TenantGuard (database, cached by authz version) — never from the client. Scope is resolved
 * PER PERMISSION (CR-006, docs/generated/DATA_SCOPE_RULES.md): every call names the permission(s) of the action, and
 * only roles holding them contribute their scope. Interim implementation over users.reports_to_user_id: the visible
 * set is a recursive CTE (UNION = cycle safe; depth-limited when the role sets max depth) embedded as a SQL subquery
 * in the caller's query, so it is never loaded into memory nor sent back as an IN list (no bind-parameter limit, one
 * plan). Phase 5 swaps `subtree()` for the closure table behind the same interface.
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

  /** `SELECT id` of the users reporting to `root`, recursively (or down to `maxDepth` levels), root included. */
  subtree(root: string, maxDepth: number | null = null): Prisma.Sql {
    if (maxDepth != null) {
      return Prisma.sql`WITH RECURSIVE sub(id, depth) AS (
        SELECT id, 0 FROM users WHERE id = ${root}::uuid
        UNION
        SELECT u.id, sub.depth + 1 FROM users u JOIN sub ON u.reports_to_user_id = sub.id
        WHERE sub.depth < ${maxDepth}
      ) SELECT id FROM sub`;
    }
    return Prisma.sql`WITH RECURSIVE sub(id) AS (
        SELECT id FROM users WHERE id = ${root}::uuid
        UNION
        SELECT u.id FROM users u JOIN sub ON u.reports_to_user_id = sub.id
      ) SELECT id FROM sub`;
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
        return Prisma.sql`${column} IN (${this.subtree(v.actorId, v.maxDepth ?? null)})`;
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
        return Prisma.sql`${column} IN (SELECT s.id::text FROM (${this.subtree(v.actorId, v.maxDepth ?? null)}) s)`;
    }
  }

  /** One EXISTS query (no list). */
  async isVisible(tx: Tx, v: Visible, userId: string): Promise<boolean> {
    if (v.scope === 'ORG') return true;
    if (v.scope === 'OWN') return userId === v.actorId;
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM (${this.subtree(v.actorId, v.maxDepth ?? null)}) s WHERE s.id = ${userId}::uuid) AS ok`;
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

  /**
   * After `userId` moved from `oldManager` to `newManager` (same tx): bumps `scope_version` of everyone above both
   * (their visible set changed) — but only when the moved subtree holds scoped records (customers assigned, visits,
   * attendance), since an empty subtree changes nothing a phone has pulled. Returns the number of users bumped.
   */
  async subtreeMoved(tx: Tx, userId: string, oldManager: string | null, newManager: string | null): Promise<number> {
    const [has] = await tx.$queryRaw<{ ok: boolean }[]>`
      WITH moved AS (${this.subtree(userId)})
      SELECT (
        EXISTS (SELECT 1 FROM customers c WHERE c.assigned_user_id IN (SELECT id FROM moved))
        OR EXISTS (SELECT 1 FROM visits v WHERE v.user_id IN (SELECT id FROM moved))
        OR EXISTS (SELECT 1 FROM attendance_days a WHERE a.user_id IN (SELECT id FROM moved))
      ) AS ok`;
    if (!has?.ok) return 0;
    const roots = [oldManager, newManager].filter((x): x is string => !!x);
    if (!roots.length) return 0;
    return tx.$executeRaw`
      WITH RECURSIVE up(id, m) AS (
        SELECT id, reports_to_user_id FROM users WHERE id = ANY(${roots}::uuid[])
        UNION
        SELECT u.id, u.reports_to_user_id FROM users u JOIN up ON u.id = up.m
      )
      UPDATE users SET scope_version = scope_version + 1 WHERE id IN (SELECT id FROM up)`;
  }

  /** Would making `managerId` the manager of `userId` create a cycle? One recursive walk UP from the manager (M2). */
  async wouldCycle(tx: Tx, userId: string, managerId: string): Promise<boolean> {
    if (userId === managerId) return true;
    const [row] = await tx.$queryRaw<{ cycle: boolean }[]>`
      WITH RECURSIVE up(id, m) AS (
        SELECT id, reports_to_user_id FROM users WHERE id = ${managerId}::uuid
        UNION
        SELECT u.id, u.reports_to_user_id FROM users u JOIN up ON u.id = up.m
      )
      SELECT EXISTS (SELECT 1 FROM up WHERE id = ${userId}::uuid) AS cycle`;
    return row?.cycle === true;
  }
}
