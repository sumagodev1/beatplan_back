import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { LIMIT_KEYS } from './entitlements.js';

/**
 * Hierarchy level source (BUILD_GUIDE Phase 3 "quotas per tree and level"). Since Phase 5 it reads the dynamic
 * hierarchy: a user is "at level N" when their primary assignment valid today (organization timezone) is on a live
 * node of the N-th live level (1 = top) of the tree; the "used depth" is the largest live level count of a tree (or the
 * deepest quota row, whichever is larger).
 */
export interface HierarchyLevelSource {
  usersAtLevel(tx: Tx, treeKey: string, levelOrder: number): Promise<number>;
  /** Active users per `${treeKey}:${levelOrder}` in one query */
  usersPerLevel(tx: Tx): Promise<Map<string, number>>;
  depthUsed(tx: Tx): Promise<number>;
}

const LEVEL_POSITIONS = Prisma.sql`
  SELECT l.id, l.tree_key, (row_number() OVER (PARTITION BY l.tree_key ORDER BY l.level_order))::int AS position
    FROM hierarchy_levels l WHERE l.removed_at IS NULL`;

export const treeLevelSource: HierarchyLevelSource = {
  async usersAtLevel(tx, treeKey, levelOrder) {
    return (await treeLevelSource.usersPerLevel(tx)).get(`${treeKey}:${levelOrder}`) ?? 0;
  },
  async usersPerLevel(tx) {
    const rows = await tx.$queryRaw<{ tree_key: string; position: number; n: bigint }[]>`
      WITH lv AS (${LEVEL_POSITIONS})
      SELECT lv.tree_key, lv.position, count(DISTINCT a.user_id)::bigint AS n
        FROM node_user_assignments a
        JOIN hierarchy_nodes n ON n.id = a.node_id AND n.deleted_at IS NULL
        JOIN lv ON lv.id = n.level_id
        JOIN users u ON u.id = a.user_id AND u.status = 'ACTIVE'
       WHERE a.is_primary AND a.effective_from <= hierarchy_today()
         AND (a.effective_to IS NULL OR a.effective_to >= hierarchy_today())
       GROUP BY lv.tree_key, lv.position`;
    return new Map(rows.map((r) => [`${r.tree_key}:${r.position}`, Number(r.n)]));
  },
  async depthUsed(tx) {
    const rows = await tx.$queryRaw<{ d: number | null }[]>`
      SELECT GREATEST(
        (SELECT max(c) FROM (SELECT count(*)::int AS c FROM hierarchy_levels WHERE removed_at IS NULL GROUP BY tree_key) x),
        (SELECT max(level_order) FROM tenant_hierarchy_quotas)
      ) AS d`;
    return Number(rows[0]?.d ?? 0);
  },
};

/** Stored business records per metric (technical: the metric set is closed — one per business table). */
async function recordMetrics(tx: Tx): Promise<Record<string, number>> {
  const [visits, attendance, customers] = await Promise.all([
    tx.visit.count({ where: { deletedAt: null } }),
    tx.attendanceDay.count({ where: { deletedAt: null } }),
    tx.customer.count({ where: { deletedAt: null } }),
  ]);
  return { visits, attendance, customers };
}

/**
 * Module → number of stored business records (downgrade preflight "affected records"). Which metric belongs to which
 * module is data: feature_catalogue.usage_metric (C-L6; e.g. beat_planning → visits).
 */
async function moduleData(tx: Tx): Promise<Record<string, number>> {
  const [metrics, modules] = await Promise.all([
    recordMetrics(tx),
    tx.featureCatalogue.findMany({
      where: { kind: 'MODULE', usageMetric: { not: null } },
      select: { key: true, usageMetric: true },
    }),
  ]);
  return Object.fromEntries(modules.map((m) => [m.key, metrics[m.usageMetric!] ?? 0]));
}

/**
 * Stored file bytes of the organization (Phase 9 files service; quota + usage metering). Export files are deleted after
 * a week and have their own monthly limit, so they do not use up the storage of the plan (PHASE11_CONTRACT §6.5).
 */
export async function storedBytes(tx: Tx): Promise<number> {
  const [r] = await tx.$queryRaw<{ n: bigint | null }[]>`
    SELECT sum(size_bytes)::bigint AS n FROM file_metadata
     WHERE status IN ('PENDING_UPLOAD', 'READY', 'QUARANTINED') AND purged_at IS NULL AND purpose <> 'EXPORT'`;
  return Number(r?.n ?? 0);
}

/** Rows of the exports finished in the organization's current month (jobs of the export runner). */
export async function exportRowsThisMonth(tx: Tx): Promise<number> {
  const [r] = await tx.$queryRaw<{ n: bigint | null }[]>`
    SELECT sum(j.row_count)::bigint AS n FROM export_jobs j JOIN tenants t ON t.id = j.tenant_id
     WHERE j.source IS NOT NULL AND j.status IN ('READY', 'EXPIRED')
       AND j.finished_at >= date_trunc('month', now() AT TIME ZONE t.timezone) AT TIME ZONE t.timezone`;
  return Number(r?.n ?? 0);
}

export type TenantUsage = {
  activeUsers: number;
  totalUsers: number;
  hierarchyDepthUsed: number;
  maxDevicesOfOneUser: number;
  storageGb: number;
  exportRowsThisMonth: number;
  moduleRecords: Record<string, number>;
};

/** Current usage of one organization (runs in its withTenant transaction). */
export async function currentUsage(tx: Tx, levels: HierarchyLevelSource = treeLevelSource): Promise<TenantUsage> {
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
    // Phase 9 files: stored bytes of READY / QUARANTINED / waiting files (file_metadata, not purged)
    storageGb: (await storedBytes(tx)) / 1024 ** 3,
    exportRowsThisMonth: await exportRowsThisMonth(tx),
    moduleRecords,
  };
}

/**
 * Usage figure as the answers show it (P10-T5): an integer, as every quota contract says. Counts are exact; storage is
 * whole GB rounded UP (a started GB counts, so a shown figure never hides an overrun). Limits are always compared with
 * the exact figure (`usedFor`, bytes for uploads) — never with this one.
 */
export function shownUsed(key: string, u: TenantUsage): number | null {
  if (key === LIMIT_KEYS.exportRowsPerMonth) return u.exportRowsThisMonth;
  const v = usedFor(key, u);
  return v === null ? null : Math.ceil(v);
}

/**
 * Usage figure that a LIMIT key is compared with (exact; storage in fractional GB). The export rows of a month are not
 * here: what was exported is no stock that a smaller plan would have to hold, so it never blocks a change of the plan;
 * the export itself compares them.
 */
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
