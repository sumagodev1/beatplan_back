import type { DataScope } from '../generated/prisma/client.js';

/**
 * Pure data-scope helpers (unit tested): grant order, union / intersection per permission. The visible set itself is
 * SQL over the Phase 5 hierarchy closure table (ScopeService; the Phase 4 interim reports_to walk was removed).
 *
 * Scope is resolved PER PERMISSION (CR-006, docs/generated/DATA_SCOPE_RULES.md): a record is in scope for an action
 * only when a granting role that holds that action's permission covers it — a scope never leaks from a role that lacks
 * the permission.
 */

/** Breadth order of data scopes (§5). */
export const SCOPE_BREADTH: Record<DataScope, number> = {
  OWN: 0,
  REPORTING_SUBTREE: 1,
  TERRITORY_SUBTREE: 2,
  ORG: 3,
};

/** The scope one role (or the combination of several) gives for one permission. */
export type ScopeGrant = { scope: DataScope; maxDepth: number | null };

export const OWN_GRANT: ScopeGrant = Object.freeze({ scope: 'OWN', maxDepth: null });

const isSubtree = (s: DataScope) => s === 'REPORTING_SUBTREE' || s === 'TERRITORY_SUBTREE';

/** Depth only means something for subtree scopes (normalized to null elsewhere). */
export function grantOf(scope: DataScope, maxDepth: number | null | undefined): ScopeGrant {
  return { scope, maxDepth: isSubtree(scope) && maxDepth != null && maxDepth >= 1 ? maxDepth : null };
}

/** > 0 when `a` covers more than `b`, 0 when equal, < 0 when narrower. Unlimited depth (null) beats any depth. */
export function compareGrants(a: ScopeGrant, b: ScopeGrant): number {
  const d = SCOPE_BREADTH[a.scope] - SCOPE_BREADTH[b.scope];
  if (d) return d;
  if (!isSubtree(a.scope)) return 0;
  const da = a.maxDepth ?? Number.POSITIVE_INFINITY;
  const db = b.maxDepth ?? Number.POSITIVE_INFINITY;
  return da === db ? 0 : da > db ? 1 : -1;
}

/** Union of grants from the same actor (several roles holding one permission): the broadest. */
export function broadestGrant(grants: Iterable<ScopeGrant>): ScopeGrant | null {
  let out: ScopeGrant | null = null;
  for (const g of grants) if (!out || compareGrants(g, out) > 0) out = g;
  return out;
}

/** Intersection of grants (an action that needs several permissions): the narrowest. */
export function narrowestGrant(grants: Iterable<ScopeGrant>): ScopeGrant | null {
  let out: ScopeGrant | null = null;
  for (const g of grants) if (!out || compareGrants(g, out) < 0) out = g;
  return out;
}

/**
 * Scope of an action: `all` = the action needs every key (intersection → narrowest); `any` = any one of the keys
 * suffices (union → broadest of the held keys). A key that is not held contributes OWN (all) / nothing (any); with
 * nothing held the result is OWN — the safe default (the permission guard has already refused such requests).
 */
export function grantFor(
  scopes: ReadonlyMap<string, ScopeGrant> | undefined,
  keys: readonly string[],
  mode: 'all' | 'any' = 'all',
): ScopeGrant {
  if (!scopes || !keys.length) return OWN_GRANT;
  if (mode === 'all') return narrowestGrant(keys.map((k) => scopes.get(k) ?? OWN_GRANT)) ?? OWN_GRANT;
  return broadestGrant(keys.flatMap((k) => scopes.get(k) ?? [])) ?? OWN_GRANT;
}

/** Per-permission scope as JSON (`/auth/me`, user detail): key → { dataScope, maxDepth }, keys sorted. */
export function scopesView(scopes: ReadonlyMap<string, ScopeGrant>) {
  return Object.fromEntries(
    [...scopes.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, g]) => [k, { dataScope: g.scope, maxDepth: g.maxDepth }]),
  );
}
