import type { IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { Prisma } from '../generated/prisma/client.js';
import { type Db, liveLevels, validOn } from './hierarchy-sql.js';

/**
 * Hierarchy quotas (PHASE5_CONTRACT §5): per tree and level position (`tenant_hierarchy_quotas.level_order` = the
 * 1-based position of a live level) `maxUsersInLevel`, `maxUsersPerNode`, `maxChildNodes`, plus the level setting
 * `directReportLimit`; and the plan's max levels per tree. Only ACTIVE users count. All limits are data.
 *
 * Every write runs inside `guard()`: violations are computed before and after the change in the same transaction and
 * the write is refused (409 QUOTA_EXCEEDED) when it creates a violation or makes an existing one worse. Pre-existing
 * violations (a Super Admin lowered a quota, migrated data) never block unrelated writes.
 */
export type QuotaKind = 'maxUsersInLevel' | 'maxUsersPerNode' | 'maxChildNodes' | 'directReportLimit';
export type Violation = {
  quota: QuotaKind;
  limit: number;
  current: number;
  treeKey: string;
  /** Stable level id (survives level inserts / removals, unlike the position or a renamed key) */
  levelId: string | null;
  levelKey: string | null;
  nodeId: string | null;
  /** Day the violation exists on (assignments valid that day; the structure is today's) */
  day: IsoDay;
};

/** Stable identity of a violation (code review H6): quota + level id + node + day — never the level position / key. */
const keyOf = (v: Violation) => `${v.quota}:${v.levelId ?? ''}:${v.nodeId ?? ''}:${v.day}`;

/**
 * Days a quota can change on (security audit M4): today, the given days (back-dated or future starts of the write) and
 * every distinct future start day of the tree's assignments — people only ADD to a count on their start day, so the
 * maximum over the future is reached on one of these days.
 */
export async function quotaDays(db: Db, treeKey: string, extra: (IsoDay | null | undefined)[] = []): Promise<IsoDay[]> {
  const given = extra.filter((d): d is IsoDay => !!d);
  const rows = await db.$queryRaw<{ d: string }[]>`
    SELECT hierarchy_today()::text AS d
    UNION SELECT unnest(${given}::date[])::text
    UNION SELECT DISTINCT a.effective_from::text FROM node_user_assignments a
     WHERE a.tree_key = ${treeKey} AND a.effective_from > hierarchy_today()
       AND (a.effective_to IS NULL OR a.effective_to >= a.effective_from)
    ORDER BY 1`;
  return rows.map((r) => r.d);
}

/**
 * All quota violations of a tree on each of `days` (default today) — assignments valid that day against today's
 * structure. One round trip for every day.
 */
export async function treeViolations(db: Db, treeKey: string, days?: IsoDay[] | null): Promise<Violation[]> {
  const dayList = days?.length
    ? Prisma.sql`SELECT unnest(${days}::date[]) AS day`
    : Prisma.sql`SELECT hierarchy_today() AS day`;
  const rows = await db.$queryRaw<
    {
      quota: QuotaKind;
      lim: number;
      cur: number;
      level_id: string | null;
      level_key: string | null;
      node_id: string | null;
      day: string;
    }[]
  >`
    WITH d AS (${dayList}), lv AS (
      SELECT l.id, l.key, l.settings, (row_number() OVER (ORDER BY l.level_order))::int AS position
        FROM hierarchy_levels l WHERE l.tree_key = ${treeKey} AND l.removed_at IS NULL
    ), q AS (
      SELECT lv.id AS level_id, lv.key, qt.max_users_in_level, qt.max_users_per_node, qt.max_child_nodes,
             NULLIF(lv.settings ->> 'directReportLimit', '')::int AS direct_limit
        FROM lv LEFT JOIN tenant_hierarchy_quotas qt ON qt.tree_key = ${treeKey} AND qt.level_order = lv.position
    ), nodes AS (
      SELECT n.id, n.level_id, n.parent_id FROM hierarchy_nodes n WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL
    ), asg AS (
      SELECT d.day, a.node_id, a.user_id, a.is_primary FROM d
        JOIN node_user_assignments a ON a.tree_key = ${treeKey} AND a.effective_from <= d.day
             AND (a.effective_to IS NULL OR a.effective_to >= d.day)
        JOIN users u ON u.id = a.user_id AND u.status = 'ACTIVE'
    )
    SELECT 'maxUsersInLevel' AS quota, q.max_users_in_level AS lim, x.cur, q.level_id::text, q.key AS level_key,
           NULL::text AS node_id, x.day::text
      FROM q JOIN (SELECT s.day, n.level_id, count(DISTINCT s.user_id)::int AS cur FROM asg s JOIN nodes n ON n.id = s.node_id
                    WHERE s.is_primary GROUP BY s.day, n.level_id) x ON x.level_id = q.level_id
     WHERE q.max_users_in_level IS NOT NULL AND x.cur > q.max_users_in_level
    UNION ALL
    SELECT 'maxUsersPerNode', q.max_users_per_node, x.cur, q.level_id::text, q.key, x.node_id::text, x.day::text
      FROM (SELECT s.day, n.id AS node_id, n.level_id, count(DISTINCT s.user_id)::int AS cur
              FROM asg s JOIN nodes n ON n.id = s.node_id GROUP BY s.day, n.id, n.level_id) x
      JOIN q ON q.level_id = x.level_id
     WHERE q.max_users_per_node IS NOT NULL AND x.cur > q.max_users_per_node
    UNION ALL
    SELECT 'maxChildNodes', q.max_child_nodes, x.cur, q.level_id::text, q.key, x.node_id::text, d.day::text
      FROM (SELECT p.id AS node_id, p.level_id, count(*)::int AS cur
              FROM nodes c JOIN nodes p ON p.id = c.parent_id GROUP BY p.id, p.level_id) x
      JOIN q ON q.level_id = x.level_id CROSS JOIN d
     WHERE q.max_child_nodes IS NOT NULL AND x.cur > q.max_child_nodes
    UNION ALL
    SELECT 'directReportLimit', q.direct_limit, x.cur, q.level_id::text, q.key, x.node_id::text, x.day::text
      FROM (SELECT s.day, p.id AS node_id, p.level_id, count(DISTINCT s.user_id)::int AS cur
              FROM asg s JOIN nodes c ON c.id = s.node_id JOIN nodes p ON p.id = c.parent_id
             WHERE s.is_primary GROUP BY s.day, p.id, p.level_id) x
      JOIN q ON q.level_id = x.level_id
     WHERE q.direct_limit IS NOT NULL AND x.cur > q.direct_limit`;
  return rows.map((r) => ({
    quota: r.quota,
    limit: r.lim,
    current: r.cur,
    treeKey,
    levelId: r.level_id,
    levelKey: r.level_key,
    nodeId: r.node_id,
    day: r.day,
  }));
}

/** Violations in `after` that are new or worse than in `before` (stable keys: see keyOf). */
export function newViolations(before: Violation[], after: Violation[]): Violation[] {
  const b = new Map(before.map((v) => [keyOf(v), v]));
  return after.filter((v) => {
    const old = b.get(keyOf(v));
    return !old || v.current > old.current || v.limit < old.limit;
  });
}

export function quotaError(v: Violation): AppError {
  return new AppError('QUOTA_EXCEEDED', `The ${v.quota} quota of this level is reached (${v.current} > ${v.limit})`, {
    quota: v.quota,
    limit: v.limit,
    current: v.current,
    treeKey: v.treeKey,
    levelId: v.levelId,
    levelKey: v.levelKey,
    nodeId: v.nodeId,
    day: v.day,
    upgradeHint: v.quota !== 'directReportLimit',
  });
}

/**
 * Runs `fn` and refuses (throws → the transaction rolls back) when it adds or worsens a quota violation on today, on
 * any of `extraDays` (the write's own start day) or on any future start day of the tree (security audit M4).
 */
export async function guardQuotas<T>(
  db: Db,
  treeKey: string,
  extraDays: (IsoDay | null | undefined)[],
  fn: () => Promise<T>,
): Promise<T> {
  const days = await quotaDays(db, treeKey, extraDays);
  const before = await treeViolations(db, treeKey, days);
  const out = await fn();
  const added = newViolations(before, await treeViolations(db, treeKey, days));
  if (added.length) throw quotaError(added[0]!);
  return out;
}

/** Plan limit of live levels per tree → 409 HIERARCHY_LIMIT_EXCEEDED { limit, current, treeKey, upgradeHint }. */
export async function assertLevelCount(db: Db, treeKey: string, limit: number | null, adding: number): Promise<void> {
  if (limit == null) return;
  const current = (await liveLevels(db, treeKey)).length;
  if (current + adding > limit) {
    throw new AppError('HIERARCHY_LIMIT_EXCEEDED', 'The plan allows no more levels in this tree', {
      limit,
      current,
      treeKey,
      upgradeHint: true,
    });
  }
}

/**
 * Per tree / level: used vs limit (web quota panel). `nodeFilter` (predicate on `n.id`) limits nodes, people,
 * busiest / widest node to the caller's node scope (security audit M3): non-ORG viewers never see organization-wide
 * counts or the names of nodes outside their scope. Limits are not scoped (they are the organization's plan).
 */
export async function quotaUsage(db: Db, treeKey: string, nodeFilter: Prisma.Sql = Prisma.sql`TRUE`) {
  const rows = await db.$queryRaw<
    {
      id: string;
      key: string;
      labels: Record<string, string>;
      position: number;
      nodes: number;
      users: number;
      max_users_in_level: number | null;
      max_users_per_node: number | null;
      max_child_nodes: number | null;
      direct_limit: number | null;
      busiest_id: string | null;
      busiest_name: string | null;
      busiest_users: number | null;
      widest_id: string | null;
      widest_name: string | null;
      widest_children: number | null;
      direct_id: string | null;
      direct_name: string | null;
      direct_count: number | null;
    }[]
  >`
    WITH lv AS (
      SELECT l.id, l.key, l.labels, l.settings, (row_number() OVER (ORDER BY l.level_order))::int AS position
        FROM hierarchy_levels l WHERE l.tree_key = ${treeKey} AND l.removed_at IS NULL
    ), nodes AS (
      SELECT n.id, n.name, n.level_id, n.parent_id FROM hierarchy_nodes n
       WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL AND ${nodeFilter}
    ), asg AS (
      SELECT a.node_id, a.user_id, a.is_primary FROM node_user_assignments a
        JOIN users u ON u.id = a.user_id AND u.status = 'ACTIVE'
       WHERE a.tree_key = ${treeKey} AND ${validOn('a')}
    ), per_node AS (
      SELECT n.id, n.name, n.level_id, count(DISTINCT s.user_id)::int AS users
        FROM nodes n JOIN asg s ON s.node_id = n.id GROUP BY n.id, n.name, n.level_id
    ), kids AS (
      SELECT p.id, p.name, p.level_id, count(*)::int AS children
        FROM nodes c JOIN nodes p ON p.id = c.parent_id GROUP BY p.id, p.name, p.level_id
    ), direct AS (
      SELECT p.id, p.name, p.level_id, count(DISTINCT s.user_id)::int AS reports
        FROM asg s JOIN nodes c ON c.id = s.node_id JOIN nodes p ON p.id = c.parent_id
       WHERE s.is_primary GROUP BY p.id, p.name, p.level_id
    )
    SELECT lv.id::text, lv.key, lv.labels, lv.position,
           (SELECT count(*)::int FROM nodes n WHERE n.level_id = lv.id) AS nodes,
           (SELECT count(DISTINCT s.user_id)::int FROM asg s JOIN nodes n ON n.id = s.node_id
             WHERE n.level_id = lv.id AND s.is_primary) AS users,
           q.max_users_in_level, q.max_users_per_node, q.max_child_nodes,
           NULLIF(lv.settings ->> 'directReportLimit', '')::int AS direct_limit,
           b.id::text AS busiest_id, b.name AS busiest_name, b.users AS busiest_users,
           w.id::text AS widest_id, w.name AS widest_name, w.children AS widest_children,
           d.id::text AS direct_id, d.name AS direct_name, d.reports AS direct_count
      FROM lv
      LEFT JOIN tenant_hierarchy_quotas q ON q.tree_key = ${treeKey} AND q.level_order = lv.position
      LEFT JOIN LATERAL (SELECT * FROM per_node p WHERE p.level_id = lv.id ORDER BY p.users DESC, p.id LIMIT 1) b ON true
      LEFT JOIN LATERAL (SELECT * FROM kids k WHERE k.level_id = lv.id ORDER BY k.children DESC, k.id LIMIT 1) w ON true
      LEFT JOIN LATERAL (SELECT * FROM direct x WHERE x.level_id = lv.id ORDER BY x.reports DESC, x.id LIMIT 1) d ON true
     ORDER BY lv.position`;
  return rows.map((r) => ({
    levelId: r.id,
    levelKey: r.key,
    labels: r.labels ?? {},
    position: r.position,
    nodes: r.nodes,
    users: r.users,
    maxUsersInLevel: r.max_users_in_level,
    maxUsersPerNode: r.max_users_per_node,
    maxChildNodes: r.max_child_nodes,
    directReportLimit: r.direct_limit,
    busiestNode: r.busiest_id ? { id: r.busiest_id, name: r.busiest_name!, users: r.busiest_users! } : null,
    widestNode: r.widest_id ? { id: r.widest_id, name: r.widest_name!, children: r.widest_children! } : null,
    /** Node of this level with the most direct reports (primary people on its child nodes) — directReportLimit */
    mostDirectReports: r.direct_id ? { id: r.direct_id, name: r.direct_name!, count: r.direct_count! } : null,
  }));
}
