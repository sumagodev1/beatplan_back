import type { Request } from 'express';
import { AppError } from '../common/errors/app-error.js';
import type { GuardedRequest } from '../common/guards/guard-utils.js';
import type { EffectiveAuthz } from './authz.service.js';
import { holdsKey } from './navigation.js';

/** Effective authorization of the request (set by TenantGuard); FORBIDDEN when absent. */
export function authzOf(req: Request): EffectiveAuthz {
  const a = (req as GuardedRequest).beatplan?.authz;
  if (!a) throw new AppError('FORBIDDEN', 'You do not have access to this function');
  return a;
}

/** Body-dependent permission check inside a handler (e.g. revoke WITH wipe needs device.record.wipe). */
export function assertHeld(req: Request, key: string): void {
  if (!authzOf(req).permissions.has(key)) {
    throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: key });
  }
}

/** Any-of check inside a handler (dataset- / body-dependent) → 403 FORBIDDEN details.permission (first key). */
export function assertAnyHeld(req: Request, anyOf: readonly string[]): void {
  const held = authzOf(req).permissions;
  // Phase 10: a key with `*` (entity.*.view) matches one key segment of a held key
  if (!anyOf.some((k) => holdsKey(held, k))) {
    throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: anyOf[0], anyOf });
  }
}
