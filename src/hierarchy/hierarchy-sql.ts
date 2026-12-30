import { Prisma } from '../generated/prisma/client.js';
import type { IsoDay } from '../common/dates.js';
import type { Tx } from '../prisma/prisma.service.js';
import { type BackDatePlan, historizeFrom, nodesBelow, planBackDated } from './back-dated.js';

/**
 * SQL building blocks of the hierarchy engine (PHASE5_CONTRACT §2–§4). Every statement runs in the caller's tenant
 * transaction (RLS) so the closure table, the structure history and the business change commit together. `Db` is
 * the transaction client (or the owner client in seeds / tests).
 */
export type Db = Pick<Tx, '$executeRaw' | '$queryRaw'>;

export const REPORTING_TREE = 'ORG_REPORTING';
export const TERRITORY_TREE = 'TERRITORY';

/**
 * The path of `node` on `day` in the structure of that day, the top node first and `node` itself last (NULL without a
 * node). A closed week keeps it in its CLOSED facts (§2.7), so a structure corrected backwards later cannot change it.
 */
export const pathOn = (tree: string, node: Prisma.Sql, day: Prisma.Sql): Prisma.Sql => Prisma.sql`(
  SELECT array_agg(h.ancestor_id ORDER BY h.depth DESC) FROM hierarchy_closure_history h
   WHERE h.tree_key = ${tree} AND h.descendant_id = ${node}
     AND h.valid_from <= ${day} AND (h.valid_to IS NULL OR h.valid_to > ${day}))`;

/** SQL date expression: the given day, or today in the organization's timezone. */
export function dayExpr(day?: IsoDay | null): Prisma.Sql {
  return day ? Prisma.sql`${day}::date` : Prisma.sql`hierarchy_today()`;
}

/** Assignment alias `a` valid on `day` (today when omitted). */
export function validOn(alias: string, day?: IsoDay | null): Prisma.Sql {
  const a = Prisma.raw(alias);
  const d = dayExpr(day);
  return Prisma.sql`(${a}.effective_from <= ${d} AND (${a}.effective_to IS NULL OR ${a}.effective_to >= ${d}))`;
}

// ───────────────────────────── closure maintenance ─────────────────────────────

/** New node: its self row + one row per ancestor of the parent. */
export async function closureInsertNode(
  db: Db,
  tenantId: string,
  treeKey: string,
  nodeId: string,
  parentId: string | null,
): Promise<void> {
  await db.$executeRaw`
    INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
    SELECT ${tenantId}::uuid, ${treeKey}, ${nodeId}::uuid, ${nodeId}::uuid, 0
    ${
      parentId
        ? Prisma.sql`UNION ALL
      SELECT ${tenantId}::uuid, ${treeKey}, c.ancestor_id, ${nodeId}::uuid, c.depth + 1
        FROM hierarchy_closure c WHERE c.descendant_id = ${parentId}::uuid`
        : Prisma.empty
    }`;
  await closureHistorySync(db, tenantId, treeKey, Prisma.sql`SELECT ${nodeId}::uuid`);
}

/**
 * Re-parents the subtree of `nodeId`: rows linking the subtree to its old ancestors are deleted, rows to the new
 * ancestors inserted (rows inside the subtree are untouched — "rewritten for the subtree only").
 */
export async function closureMoveSubtree(
  db: Db,
  tenantId: string,
  treeKey: string,
  nodeId: string,
  newParentId: string | null,
): Promise<void> {
  await db.$executeRaw`
    DELETE FROM hierarchy_closure
     WHERE descendant_id IN (SELECT descendant_id FROM hierarchy_closure WHERE ancestor_id = ${nodeId}::uuid)
       AND ancestor_id IN (SELECT ancestor_id FROM hierarchy_closure
                            WHERE descendant_id = ${nodeId}::uuid AND ancestor_id <> ${nodeId}::uuid)`;
  if (newParentId) {
    await db.$executeRaw`
      INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
      SELECT ${tenantId}::uuid, ${treeKey}, sup.ancestor_id, sub.descendant_id, sup.depth + sub.depth + 1
        FROM hierarchy_closure sup CROSS JOIN hierarchy_closure sub
       WHERE sup.descendant_id = ${newParentId}::uuid AND sub.ancestor_id = ${nodeId}::uuid`;
  }
  await closureHistorySync(
    db,
    tenantId,
    treeKey,
    Prisma.sql`SELECT descendant_id FROM hierarchy_closure WHERE ancestor_id = ${nodeId}::uuid`,
  );
}

/** Removes a (leaf / soft-deleted) node from the closure table; its closure history ends today. */
export async function closureRemoveNode(db: Db, tenantId: string, treeKey: string, nodeId: string): Promise<void> {
  await db.$executeRaw`
    DELETE FROM hierarchy_closure WHERE descendant_id = ${nodeId}::uuid OR ancestor_id = ${nodeId}::uuid`;
  await closureHistorySync(db, tenantId, treeKey, Prisma.sql`SELECT ${nodeId}::uuid`);
}

/**
 * Expected closure of the live nodes of a tree, recomputed from the parent links (cycle-guarded). Walks UP from every
 * node through primary-key lookups (robust plan on large trees even with stale statistics).
 */
function expectedClosure(treeKey: string): Prisma.Sql {
  return Prisma.sql`WITH RECURSIVE r(anc, des, depth, up) AS (
      SELECT n.id, n.id, 0, n.parent_id FROM hierarchy_nodes n WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL
      UNION ALL
      SELECT p.id, r.des, r.depth + 1, p.parent_id
        FROM r JOIN hierarchy_nodes p ON p.id = r.up AND p.deleted_at IS NULL AND p.tree_key = ${treeKey}
       WHERE r.depth < 1000
    )`;
}

/**
 * Whole-tree rebuild in SQL (restructure apply, repair job). Returns the number of closure rows. The closure history
 * follows as of today, unless `history: false` (a back-dated restructure rebuilds it from its day afterwards).
 */
export async function closureRebuildTree(
  db: Db,
  tenantId: string,
  treeKey: string,
  opts: { history?: boolean } = {},
): Promise<number> {
  await db.$executeRaw`DELETE FROM hierarchy_closure WHERE tree_key = ${treeKey}`;
  const rows = await db.$executeRaw`
    INSERT INTO hierarchy_closure (tenant_id, tree_key, ancestor_id, descendant_id, depth)
    ${expectedClosure(treeKey)}
    SELECT ${tenantId}::uuid, ${treeKey}, anc, des, depth FROM r`;
  if (opts.history !== false) await closureHistorySync(db, tenantId, treeKey);
  return rows;
}

export type IntegrityCounts = {
  nodes: number;
  closureRows: number;
  missingRows: number;
  extraRows: number;
  wrongDepth: number;
  orphans: number;
};

/**
 * Closure == transitive closure of the parent links (no missing / extra rows, correct depths) and no orphans (a
 * live node whose parent is missing, deleted, in another tree, or not on a level above its own).
 */
export async function closureCheck(db: Db, treeKey: string): Promise<IntegrityCounts> {
  const [row] = await db.$queryRaw<
    {
      nodes: number;
      closure_rows: number;
      missing: number;
      extra: number;
      wrong: number;
      orphans: number;
    }[]
  >`
    ${expectedClosure(treeKey)}
    SELECT
      (SELECT count(*)::int FROM hierarchy_nodes n WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL) AS nodes,
      (SELECT count(*)::int FROM hierarchy_closure c WHERE c.tree_key = ${treeKey}) AS closure_rows,
      (SELECT count(*)::int FROM r WHERE NOT EXISTS (
         SELECT 1 FROM hierarchy_closure c WHERE c.ancestor_id = r.anc AND c.descendant_id = r.des)) AS missing,
      (SELECT count(*)::int FROM hierarchy_closure c WHERE c.tree_key = ${treeKey} AND NOT EXISTS (
         SELECT 1 FROM r WHERE r.anc = c.ancestor_id AND r.des = c.descendant_id)) AS extra,
      (SELECT count(*)::int FROM r JOIN hierarchy_closure c ON c.ancestor_id = r.anc AND c.descendant_id = r.des
        WHERE c.depth <> r.depth) AS wrong,
      (SELECT count(*)::int FROM hierarchy_nodes n
         JOIN hierarchy_levels l ON l.id = n.level_id
         LEFT JOIN hierarchy_nodes p ON p.id = n.parent_id
         LEFT JOIN hierarchy_levels pl ON pl.id = p.level_id
        WHERE n.tree_key = ${treeKey} AND n.deleted_at IS NULL
          AND (l.removed_at IS NOT NULL
               OR (n.parent_id IS NOT NULL AND (p.id IS NULL OR p.deleted_at IS NOT NULL OR p.tree_key <> n.tree_key
                                                OR pl.level_order >= l.level_order)))) AS orphans`;
  return {
    nodes: row?.nodes ?? 0,
    closureRows: row?.closure_rows ?? 0,
    missingRows: row?.missing ?? 0,
    extraRows: row?.extra ?? 0,
    wrongDepth: row?.wrong ?? 0,
    orphans: row?.orphans ?? 0,
  };
}

// ───────────────────────────── structure history ─────────────────────────────

/**
 * Closes the open history row of every node matching `where` (alias `n` on hierarchy_nodes) and opens one with the
 * node's current state (deleted nodes: closed only). Run AFTER the change, in the same transaction.
 */
export async function historize(db: Db, tenantId: string, where: Prisma.Sql): Promise<void> {
  await db.$executeRaw`
    UPDATE hierarchy_node_history h SET valid_to = now()
     WHERE h.valid_to IS NULL AND h.node_id IN (SELECT n.id FROM hierarchy_nodes n WHERE ${where})`;
  await db.$executeRaw`
    INSERT INTO hierarchy_node_history (id, tenant_id, tree_key, node_id, parent_id, level_id, code, name, status, valid_from)
    SELECT gen_random_uuid(), ${tenantId}::uuid, n.tree_key, n.id, n.parent_id, n.level_id, n.code, n.name, n.status, now()
      FROM hierarchy_nodes n WHERE (${where}) AND n.deleted_at IS NULL`;
}

// ───────────────────────────── closure per day (PHASE11_CONTRACT §2.8) ─────────────────────────────

/**
 * Brings the open closure-history rows of `treeKey` in line with the live closure as of today (organization time
 * zone), in the caller's transaction: an open row the live closure no longer has (same pair and depth) ends today —
 * or becomes an empty period when it began today; a live row without an open one starts today (an empty period of
 * the same pair, depth and day is reopened). `descendants` (a SELECT of node ids) limits the work to the rows of
 * those descendants (insert, move, remove of a node); omitted = the whole tree (rebuilds).
 */
export async function closureHistorySync(
  db: Db,
  tenantId: string,
  treeKey: string,
  descendants?: Prisma.Sql,
): Promise<void> {
  const onO = descendants ? Prisma.sql`AND o.descendant_id IN (${descendants})` : Prisma.empty;
  const onC = descendants ? Prisma.sql`AND c.descendant_id IN (${descendants})` : Prisma.empty;
  // ONE day for every closing and opening of this call: the later of the organization's today and the latest day the
  // tree's day-to-day writes used (hierarchy_closure_history_day; under the hierarchy lock like every structure write).
  // After a change of the time zone to the west, or a transaction that began before midnight writing after one that
  // began after it, "today" can be earlier than a day already written: closing at one day and opening at another left
  // a node with two parents on the days between (code review B2 round 2, point 3).
  const [row] = await db.$queryRaw<{ day: string }[]>`
    INSERT INTO hierarchy_closure_history_day AS d (tenant_id, tree_key, last_day)
    VALUES (${tenantId}::uuid, ${treeKey}, hierarchy_today())
    ON CONFLICT (tenant_id, tree_key) DO UPDATE SET last_day = GREATEST(d.last_day, EXCLUDED.last_day)
    RETURNING last_day::text AS day`;
  const day = row!.day;
  // EXCEPT (not NOT EXISTS): the set difference reads both sides completely before a row is written. A NOT EXISTS
  // anti-join can be planned as a nested loop over the open rows of the whole tree — on fresh statistics (right after
  // the migration) it did, and then re-read the rows this same INSERT had already added: quadratic, minutes on a
  // 10 000-node tree.
  await db.$executeRaw`
    UPDATE hierarchy_closure_history h SET valid_to = GREATEST(h.valid_from, ${day}::date)
      FROM (SELECT o.ancestor_id, o.descendant_id, o.depth FROM hierarchy_closure_history o
             WHERE o.tenant_id = ${tenantId}::uuid AND o.tree_key = ${treeKey} AND o.valid_to IS NULL ${onO}
            EXCEPT
            SELECT c.ancestor_id, c.descendant_id, c.depth FROM hierarchy_closure c
             WHERE c.tenant_id = ${tenantId}::uuid AND c.tree_key = ${treeKey} ${onC}) gone
     WHERE h.tenant_id = ${tenantId}::uuid AND h.tree_key = ${treeKey} AND h.valid_to IS NULL
       AND h.descendant_id = gone.descendant_id AND h.ancestor_id = gone.ancestor_id AND h.depth = gone.depth`;
  await db.$executeRaw`
    INSERT INTO hierarchy_closure_history (tenant_id, tree_key, ancestor_id, descendant_id, depth, valid_from)
    SELECT ${tenantId}::uuid, ${treeKey}, n.ancestor_id, n.descendant_id, n.depth, ${day}::date
      FROM (SELECT c.ancestor_id, c.descendant_id, c.depth FROM hierarchy_closure c
             WHERE c.tenant_id = ${tenantId}::uuid AND c.tree_key = ${treeKey} ${onC}
            EXCEPT
            SELECT o.ancestor_id, o.descendant_id, o.depth FROM hierarchy_closure_history o
             WHERE o.tenant_id = ${tenantId}::uuid AND o.tree_key = ${treeKey} AND o.valid_to IS NULL ${onO}) n
    ON CONFLICT (tenant_id, tree_key, ancestor_id, descendant_id, valid_from, depth) DO UPDATE SET valid_to = NULL`;
}

/**
 * Back-dated change from `from` on: the closure history of the tree is rebuilt from the structure history (SQL
 * function of migration 20270207200000_phase11_closure_history; RLS of the caller's organization). With `nodes`, only
 * their rows, and above a node that is not among them its stored rows hold (the nodes below and their parent keep the
 * same days, also after a change of the time zone).
 */
export async function closureHistoryRebuildFrom(
  db: Db,
  treeKey: string,
  from: IsoDay | null,
  nodes: string[] | null = null,
): Promise<void> {
  await db.$queryRaw`SELECT hierarchy_closure_history_rebuild(${treeKey}, ${from}::date, ${nodes}::uuid[], ${!!nodes})`;
}

/**
 * After a whole-tree structure change (restructure): closure rebuilt, structure history of the touched nodes written
 * and the closure history following — as of today, or, when `backDatedFrom` is a past day, restated from that day for
 * what the change touches only (planBackDated: a node's change starts later where the day asked would leave a node
 * without its ancestors or make a cycle; those nodes are returned for the preview), then the closure history of the
 * nodes below them rebuilt from the earliest such day (PHASE11_CONTRACT §13.B2, P11-B17). Same transaction as the
 * change. `dryRun` (the preview, rolled back) plans but writes no history.
 */
export async function restructureHistory(
  db: Db,
  tenantId: string,
  treeKey: string,
  touchedNodes: string[],
  backDatedFrom: IsoDay | null,
  opts: { dryRun?: boolean; today?: IsoDay } = {},
): Promise<{ later: BackDatePlan['later'] }> {
  const backDated = !!backDatedFrom && touchedNodes.length > 0;
  await closureRebuildTree(db, tenantId, treeKey, { history: !backDated && !opts.dryRun });
  if (!touchedNodes.length) return { later: [] };
  if (!backDated) {
    if (!opts.dryRun) await historize(db, tenantId, Prisma.sql`n.id = ANY(${touchedNodes}::uuid[])`);
    return { later: [] };
  }
  const today = opts.today ?? (await hierarchyToday(db));
  const plan = await planBackDated(db, tenantId, treeKey, touchedNodes, backDatedFrom, today);
  if (opts.dryRun) return { later: plan.later };
  // the nodes below, before the structure history changes (old and new places both count)
  const from = [...plan.cuts.values()].reduce((m, d) => (d < m ? d : m), today);
  const below = await nodesBelow(db, tenantId, treeKey, touchedNodes, from);
  await historizeFrom(db, tenantId, plan.cuts);
  const after = await nodesBelow(db, tenantId, treeKey, touchedNodes, from);
  await closureHistoryRebuildFrom(db, treeKey, from, [...new Set([...below, ...after])]);
  return { later: plan.later };
}

async function hierarchyToday(db: Db): Promise<IsoDay> {
  const [r] = await db.$queryRaw<{ d: string }[]>`SELECT hierarchy_today()::text AS d`;
  return r!.d;
}

/** Closure-history rows (alias c) valid on `day`: the state at the end of that day; empty periods never match. */
export function closureOn(alias: string, day: IsoDay): Prisma.Sql {
  const c = Prisma.raw(alias);
  return Prisma.sql`(${c}.valid_from <= ${day}::date AND (${c}.valid_to IS NULL OR ${c}.valid_to > ${day}::date))`;
}

/**
 * Instant at the END of `day` in the organization's timezone ("as of" a date = the state at the close of that day).
 * Computed ONCE per request (one round trip) and passed to historyOn() as a parameter, so the tenants lookup is never
 * re-evaluated per row (code review H5).
 */
export async function endOfDay(db: Db, day: IsoDay): Promise<Date> {
  const [r] = await db.$queryRaw<{ t: Date }[]>`
    SELECT ((${day}::date + 1)::timestamp AT TIME ZONE COALESCE(
      (SELECT t.timezone FROM tenants t WHERE t.id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid),
      'UTC')) AS t`;
  return r!.t;
}

/** History rows (alias h) valid at the instant `at` (see endOfDay). */
export function historyOn(alias: string, at: Date): Prisma.Sql {
  const h = Prisma.raw(alias);
  return Prisma.sql`(${h}.valid_from < ${at}::timestamptz AND (${h}.valid_to IS NULL OR ${h}.valid_to >= ${at}::timestamptz))`;
}

// ───────────────────────────── derived data ─────────────────────────────

/**
 * users.reports_to_user_id is DERIVED (PHASE5_CONTRACT §3): the primary ORG_REPORTING assignee (valid today) of the
 * nearest strict ancestor node that has one (earliest start, then id). Set-based. `affected` limits the recompute to
 * the given people plus everyone placed (today) on a closure descendant-or-self of the given nodes — the only people
 * whose answer a single write can change (code review M3). Omitted = whole organization (nightly job, restructure).
 */
export async function recomputeReportsTo(
  db: Db,
  affected?: { nodeIds?: string[]; userIds?: string[] },
): Promise<number> {
  const nodeIds = affected?.nodeIds ?? [];
  const userIds = affected?.userIds ?? [];
  if (affected && !nodeIds.length && !userIds.length) return 0;
  const targets = affected
    ? Prisma.sql`SELECT u.id FROM users u WHERE u.id = ANY(${userIds}::uuid[])
        UNION
        SELECT a.user_id FROM node_user_assignments a JOIN hierarchy_closure hc ON hc.descendant_id = a.node_id
         WHERE hc.ancestor_id = ANY(${nodeIds}::uuid[]) AND a.tree_key = ${REPORTING_TREE} AND a.is_primary
           AND ${validOn('a')}`
    : Prisma.sql`SELECT u.id FROM users u`;
  return db.$executeRaw`
    WITH tgt AS (${targets}), cur AS (
      SELECT a.user_id, a.node_id, a.effective_from FROM node_user_assignments a
       WHERE a.tree_key = ${REPORTING_TREE} AND a.is_primary AND ${validOn('a')}
    ), mgr AS (
      SELECT DISTINCT ON (c.user_id) c.user_id, m.user_id AS manager_id
        FROM cur c
        JOIN hierarchy_closure hc ON hc.descendant_id = c.node_id AND hc.depth >= 1
        JOIN cur m ON m.node_id = hc.ancestor_id AND m.user_id <> c.user_id
       WHERE c.user_id IN (SELECT id FROM tgt)
       ORDER BY c.user_id, hc.depth, m.effective_from, m.user_id
    ), target AS (
      SELECT t.id, mgr.manager_id FROM tgt t LEFT JOIN mgr ON mgr.user_id = t.id
    )
    UPDATE users u SET reports_to_user_id = t.manager_id
      FROM target t
     WHERE u.id = t.id AND u.reports_to_user_id IS DISTINCT FROM t.manager_id`;
}

/**
 * The organization-wide hierarchy lock (transaction advisory lock). EVERY structural write of any tree, the nightly
 * job and quota-relevant user reactivations take it FIRST, before reading the rows they change (code review H1 / H2 /
 * M4): writes of one organization are serialized, reads after the lock see the committed state, and two trees can
 * never deadlock on the users / tenants rows they both update. Writes of different organizations never wait.
 */
export async function lockHierarchy(db: Db, tenantId: string): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`hierarchy:${tenantId}`}, 0))`;
}

/**
 * Do the users of `userIds` (a SELECT of ids) own scoped records (customers, visits, attendance) — or did they, until
 * the records were handed over (possibly in this very step)? Phones above them may still hold those.
 */
export async function ownScopedRecords(db: Db, userIds: Prisma.Sql): Promise<boolean> {
  const [r] = await db.$queryRaw<{ ok: boolean }[]>`
    WITH ids AS (${userIds})
    SELECT (
      EXISTS (SELECT 1 FROM customers c WHERE c.assigned_user_id IN (SELECT * FROM ids))
      OR EXISTS (SELECT 1 FROM visits v WHERE v.user_id IN (SELECT * FROM ids))
      OR EXISTS (SELECT 1 FROM attendance_days a WHERE a.user_id IN (SELECT * FROM ids))
      OR EXISTS (SELECT 1 FROM customer_assignments ca WHERE ca.user_id IN (SELECT * FROM ids))
      OR EXISTS (SELECT 1 FROM visit_events e WHERE e.kind IN ('HANDED_OVER', 'HANDED_BACK')
                    AND e.data ->> 'fromUserId' IN (SELECT i.id::text FROM ids i(id)))
    ) AS ok`;
  return r?.ok === true;
}

/**
 * Sync-cursor binding: +1 scope_version for everyone anchored (any valid assignment of the tree) on an ancestor-or-self
 * of the nodes in `nodeIds` (a SELECT of node ids) — their visible subtree changed. Returns the users bumped.
 */
export async function bumpAnchorsAbove(db: Db, treeKey: string, nodeIds: Prisma.Sql): Promise<number> {
  return db.$executeRaw`
    UPDATE users SET scope_version = scope_version + 1
     WHERE id IN (
       SELECT a.user_id FROM node_user_assignments a
         JOIN hierarchy_closure c ON c.ancestor_id = a.node_id
        WHERE a.tree_key = ${treeKey} AND ${validOn('a')}
          AND c.descendant_id IN (${nodeIds}))`;
}

/** +1 scope_version for the given users (a SELECT of ids). */
export async function bumpUsers(db: Db, userIds: Prisma.Sql): Promise<number> {
  return db.$executeRaw`UPDATE users SET scope_version = scope_version + 1 WHERE id IN (${userIds})`;
}

/** Live levels of a tree with their 1-based position (= tenant_hierarchy_quotas.level_order). */
export async function liveLevels(db: Db, treeKey: string) {
  return db.$queryRaw<
    {
      id: string;
      key: string;
      level_order: number;
      labels: Record<string, string>;
      settings: Record<string, unknown>;
      active: boolean;
      position: number;
    }[]
  >`
    SELECT l.id::text, l.key, l.level_order, l.labels, l.settings, l.active,
           (row_number() OVER (ORDER BY l.level_order))::int AS position
      FROM hierarchy_levels l WHERE l.tree_key = ${treeKey} AND l.removed_at IS NULL
     ORDER BY l.level_order`;
}
