import { AppError } from '../common/errors/app-error.js';
import type { Tx } from '../prisma/prisma.service.js';
import { PERM } from './permission-keys.js';

/** Who can still manage roles: ACTIVE users holding role.record.manage through a granting role. */
export type RoleManagerState = { total: number; actorHolds: boolean };

export async function roleManagerState(tx: Tx, actorUserId: string): Promise<RoleManagerState> {
  const [row] = await tx.$queryRaw<{ total: number; actor: boolean | null }[]>`
    SELECT count(DISTINCT u.id)::int AS total, bool_or(u.id = ${actorUserId}::uuid) AS actor
    FROM users u
    JOIN user_roles ur ON ur.user_id = u.id
    JOIN roles r ON r.id = ur.role_id
    WHERE u.status::text = 'ACTIVE' AND r.deleted_at IS NULL
      AND r.status::text IN ('ACTIVE', 'RECONFIRMATION_REQUIRED')
      AND ${PERM.roleManage} = ANY(r.permission_keys)`;
  return { total: row?.total ?? 0, actorHolds: row?.actor === true };
}

/**
 * The ONE last-role-manager / self-lockout guard (roles update / deactivate + reassign, user roles, user deactivation):
 * runs `change` inside the caller's transaction and re-counts afterwards. The actor losing role.record.manage →
 * 409 CONFLICT details.reason SELF_LOCKOUT; the organization left without any ACTIVE user holding it → 409 CONFLICT
 * details.reason LAST_ROLE_MANAGER. Throwing rolls the whole change back.
 */
export async function keepRoleManagers<T>(tx: Tx, actorUserId: string, change: () => Promise<T>): Promise<T> {
  const before = await roleManagerState(tx, actorUserId);
  const out = await change();
  const after = await roleManagerState(tx, actorUserId);
  if (before.actorHolds && !after.actorHolds) {
    throw new AppError('CONFLICT', 'This change would remove your own access to manage roles', {
      reason: 'SELF_LOCKOUT',
      permission: PERM.roleManage,
    });
  }
  if (before.total > 0 && after.total === 0) {
    throw new AppError('CONFLICT', 'This change would leave the organization without anyone who can manage roles', {
      reason: 'LAST_ROLE_MANAGER',
      permission: PERM.roleManage,
    });
  }
  return out;
}
