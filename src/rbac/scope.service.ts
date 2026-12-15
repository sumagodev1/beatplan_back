import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import type { DataScope } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Visible users: null = the whole organization (ORG scope), else the explicit id list (always incl. the actor). */
export type Visible = { scope: DataScope; userIds: string[] | null };

/**
 * Data-scope engine (PHASE4_CONTRACT §5), applied in the services (repository layer), never in controllers. The
 * caller's scope comes from TenantGuard (database, cached by authz version) — never from the client. Interim
 * implementation over users.reports_to_user_id (recursive CTE, UNION = cycle safe); Phase 5 swaps the implementation
 * behind the same interface (closure table, territories).
 */
@Injectable()
export class ScopeService {
  /** Scope of the current request's actor (OWN when unknown — the safe default). */
  scopeOf(): DataScope {
    return RequestContext.get()?.dataScope ?? 'OWN';
  }

  async visible(tx: Tx, auth: AuthContext, scope: DataScope = this.scopeOf()): Promise<Visible> {
    if (scope === 'ORG') return { scope, userIds: null };
    if (scope === 'OWN') return { scope, userIds: [auth.userId] };
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE sub(id) AS (
        SELECT id FROM users WHERE id = ${auth.userId}::uuid
        UNION
        SELECT u.id FROM users u JOIN sub ON u.reports_to_user_id = sub.id
      )
      SELECT id::text AS id FROM sub`;
    return { scope, userIds: rows.map((r) => r.id).sort() };
  }

  /** Prisma filter on a user-id column; `{}` for ORG. */
  where<K extends string>(v: Visible, column: K): Partial<Record<K, { in: string[] }>> {
    return v.userIds ? ({ [column]: { in: v.userIds } } as Record<K, { in: string[] }>) : {};
  }

  /** Out-of-scope id → 404 NOT_FOUND (no existence leak, §5). */
  assertVisible(v: Visible, userId: string, what = 'User'): void {
    if (v.userIds && !v.userIds.includes(userId)) throw new AppError('NOT_FOUND', `${what} not found`);
  }

  /** Stable fingerprint of the visible set (sync cursors reset when the scope changes). */
  fingerprint(v: Visible): string {
    if (!v.userIds) return 'ORG';
    return `${v.scope}:${createHash('sha256').update(v.userIds.join(',')).digest('base64url').slice(0, 16)}`;
  }
}
