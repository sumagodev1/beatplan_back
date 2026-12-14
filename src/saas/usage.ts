import type { Tx } from '../prisma/prisma.service.js';
import { LIMIT_KEYS } from './entitlements.js';

/**
 * Hierarchy level source (BUILD_GUIDE Phase 3 "quotas per tree and level"). The dynamic hierarchy (nodes, closure
 * table, node-user assignments) arrives in Phase 5; until then the level of a user is recorded in
 * interim_user_levels when the user is created and the "used depth" is the deepest level that has users or a quota
 * row. Phase 5 replaces this implementation with node assignments (DECISIONS_LOG / GAPS).
 */
export interface HierarchyLevelSource {
  usersAtLevel(tx: Tx, treeKey: string, levelOrder: number): Promise<number>;
  depthUsed(tx: Tx): Promise<number>;
}

export const interimLevelSource: HierarchyLevelSource = {
  async usersAtLevel(tx, treeKey, levelOrder) {
    const rows = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM interim_user_levels l JOIN users u ON u.tenant_id = l.tenant_id AND u.id = l.user_id
      WHERE l.tree_key = ${treeKey} AND l.level_order = ${levelOrder} AND u.status = 'ACTIVE'`;
    return Number(rows[0]?.n ?? 0);
  },
  async depthUsed(tx) {
    const rows = await tx.$queryRaw<{ d: number | null }[]>`
      SELECT GREATEST(
        (SELECT max(level_order) FROM interim_user_levels),
        (SELECT max(level_order) FROM tenant_hierarchy_quotas)
      ) AS d`;
    return Number(rows[0]?.d ?? 0);
  },
};

/** Module → number of stored business records (for downgrade preflight "affected records"). Technical mapping. */
async function moduleData(tx: Tx): Promise<Record<string, number>> {
  const [visits, attendance, customers] = await Promise.all([
    tx.visit.count({ where: { deletedAt: null } }),
    tx.attendanceDay.count({ where: { deletedAt: null } }),
    tx.customer.count({ where: { deletedAt: null } }),
  ]);
  return { visits, attendance, customers, beat_planning: visits };
}

export type TenantUsage = {
  activeUsers: number;
  totalUsers: number;
  hierarchyDepthUsed: number;
  maxDevicesOfOneUser: number;
  storageGb: number;
  moduleRecords: Record<string, number>;
};

/** Current usage of one organization (runs in its withTenant transaction). */
export async function currentUsage(tx: Tx, levels: HierarchyLevelSource = interimLevelSource): Promise<TenantUsage> {
  const [activeUsers, totalUsers, devices, depth, moduleRecords] = await Promise.all([
    tx.user.count({ where: { status: 'ACTIVE' } }),
    tx.user.count(),
    tx.device.groupBy({ by: ['userId'], where: { status: 'ACTIVE' }, _count: { _all: true } }),
    levels.depthUsed(tx),
    moduleData(tx),
  ]);
  return {
    activeUsers,
    totalUsers,
    hierarchyDepthUsed: depth,
    maxDevicesOfOneUser: devices.reduce((m, d) => Math.max(m, d._count._all), 0),
    // File storage (S3) arrives with Phase 6/9 evidence uploads — GAPS.
    storageGb: 0,
    moduleRecords,
  };
}

/** Usage figure that a LIMIT key is compared with. */
export function usedFor(key: string, u: TenantUsage): number | null {
  switch (key) {
    case LIMIT_KEYS.maxUsers:
      return u.activeUsers;
    case LIMIT_KEYS.maxHierarchyLevels:
      return u.hierarchyDepthUsed;
    case LIMIT_KEYS.maxDevicesPerUser:
      return u.maxDevicesOfOneUser;
    case LIMIT_KEYS.storageGb:
      return u.storageGb;
    default:
      return null;
  }
}
