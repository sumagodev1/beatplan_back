import type { IsoDay } from '../common/dates.js';
import type { Tx } from '../prisma/prisma.service.js';

type Db = Pick<Tx, '$queryRaw' | '$executeRaw'>;

/** Why a node's change starts later than the day asked (PHASE11_CONTRACT §13.B2, P11-B17). */
export type BackDateReason =
  /** the node itself did not exist yet on the day asked */
  | 'NODE_LATER'
  /** its new parent did not exist yet (the old parent holds until the new one exists) */
  | 'PARENT_LATER'
  /** it is removed, but other nodes were still below it on those days (until they left or were deleted) */
  | 'CHILDREN_REMAIN'
  /** on those days the new parent was below the node (the old structure holds until that ended) */
  | 'CYCLE'
  /**
   * the node really had another parent (or did not exist) after the day asked: its change starts on the first day of
   * its last unbroken run under the parent this change replaces — a later real move is never overwritten
   */
  | 'MOVED_LATER';

export type BackDatePlan = {
  /** per touched node: the day its new state starts (>= the day asked) */
  cuts: Map<string, IsoDay>;
  /** touched nodes whose day is later than the day asked */
  later: { nodeId: string; code: string | null; from: IsoDay; reason: BackDateReason }[];
};

type Period = { parent: string | null; lo: IsoDay; hi: IsoDay | null };

/**
 * A back-dated structure change (restructure with `effectiveFrom` = F before today) restates only what it changes:
 * every touched node gets its live state (parent, or removed) from day F on — but never before the first day of its last
 * unbroken run under the parent this change replaces, nor before the run of a replaced parent that this change removes
 * (a real later move or a deletion and restore is kept, also for the nodes below a removed node: MOVED_LATER), and never on a day where that would leave a node without its ancestors or make a cycle with the
 * history of the nodes it does not change. On such a day
 * the node's old history holds, and its change starts on the first later day where the structure is whole. Nodes
 * the change does not touch keep their history (a node deleted after F keeps its place until its deletion day).
 *
 * Read-only: loads the structure history of the touched nodes, of the nodes that were ever above them or above their
 * new parents, and of the nodes below a removed node on or after F; then pushes days forward until every day from F
 * to today is a tree. Days are the organization's days; a structure row covers [start day, end day) as in
 * `hierarchy_closure_history_rebuild`.
 */
export async function planBackDated(
  db: Db,
  tenantId: string,
  treeKey: string,
  touched: string[],
  F: IsoDay,
  today: IsoDay,
): Promise<BackDatePlan> {
  const rows = await db.$queryRaw<
    { node_id: string; parent_id: string | null; lo: string; hi: string | null; seed: boolean }[]
  >`
    WITH RECURSIVE tz AS (
      SELECT COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = ${tenantId}::uuid), 'UTC') AS z
    ), seed(id) AS (
      SELECT x FROM unnest(${touched}::uuid[]) x
      UNION
      SELECT n.parent_id FROM hierarchy_nodes n
       WHERE n.tenant_id = ${tenantId}::uuid AND n.id = ANY(${touched}::uuid[]) AND n.parent_id IS NOT NULL
      UNION
      -- below a node this change removes, on or after F
      SELECT h.node_id FROM hierarchy_node_history h, tz, hierarchy_nodes x
       WHERE h.tenant_id = ${tenantId}::uuid AND h.tree_key = ${treeKey}
         AND x.tenant_id = ${tenantId}::uuid AND x.id = h.parent_id AND x.deleted_at IS NOT NULL
         AND h.parent_id = ANY(${touched}::uuid[])
         AND (h.valid_to IS NULL OR (h.valid_to AT TIME ZONE tz.z)::date > ${F}::date)
    ), rel(id) AS (
      SELECT id FROM seed
      UNION
      SELECT e.parent_id FROM rel
        JOIN (SELECT h.node_id, h.parent_id FROM hierarchy_node_history h
               WHERE h.tenant_id = ${tenantId}::uuid AND h.tree_key = ${treeKey}
              UNION ALL
              SELECT n.id, n.parent_id FROM hierarchy_nodes n
               WHERE n.tenant_id = ${tenantId}::uuid AND n.tree_key = ${treeKey}) e ON e.node_id = rel.id
       WHERE e.parent_id IS NOT NULL
    )
    SELECT x.node_id::text, x.parent_id::text, x.lo::text, x.hi::text, false AS seed FROM (
      SELECT h.node_id, h.parent_id, (h.valid_from AT TIME ZONE tz.z)::date AS lo,
             (h.valid_to AT TIME ZONE tz.z)::date AS hi
        FROM hierarchy_node_history h, tz
       WHERE h.tenant_id = ${tenantId}::uuid AND h.tree_key = ${treeKey} AND h.node_id IN (SELECT id FROM rel)) x
     WHERE x.hi IS NULL OR x.hi > x.lo
    UNION ALL
    SELECT r.id::text, NULL, '', NULL, true FROM rel r`;
  const live = await db.$queryRaw<{ id: string; parent_id: string | null; deleted: boolean; code: string }[]>`
    SELECT n.id::text, n.parent_id::text, n.deleted_at IS NOT NULL AS deleted, n.code FROM hierarchy_nodes n
     WHERE n.tenant_id = ${tenantId}::uuid AND n.id = ANY(${touched}::uuid[])`;

  const periods = new Map<string, Period[]>();
  for (const r of rows) {
    if (!periods.has(r.node_id)) periods.set(r.node_id, []);
    if (!r.seed) periods.get(r.node_id)!.push({ parent: r.parent_id, lo: r.lo, hi: r.hi });
  }
  const liveOf = new Map(live.map((l) => [l.id, l]));
  const firstDay = (n: string) => {
    let min: IsoDay | null = null;
    for (const p of periods.get(n) ?? []) if (!min || p.lo < min) min = p.lo;
    return min;
  };
  const cuts = new Map<string, IsoDay>();
  const reason = new Map<string, BackDateReason>();
  const runStart = (n: string): IsoDay | null => runStartOf(periods.get(n) ?? []);
  /** Parent before this change (its open structure row). */
  const openParent = (n: string) => (periods.get(n) ?? []).find((p) => p.hi === null)?.parent ?? null;
  const isRemoved = (n: string) => !!liveOf.get(n)?.deleted;
  const existedOn = (n: string, d: IsoDay) =>
    (periods.get(n) ?? []).some((p) => p.lo <= d && (p.hi === null || p.hi > d));
  for (const n of touched) {
    const l = liveOf.get(n);
    const removed = !l || l.deleted;
    // a node keeps its real history until the structure this change replaces was really true: its own last unbroken
    // run under its parent, and — when that parent is removed by this change — the parent's run (and so on up through
    // every removed node: a move of a removed node is never overwritten for the nodes below it). Removed nodes the
    // same way (their children keep them while they remain, CHILDREN_REMAIN); nodes without history (new ones): from F
    let e = removed ? (removedChainStart(n, periods, isRemoved) ?? firstDay(n)) : runStart(n);
    if (!removed) {
      const up = openParent(n);
      const r = up && isRemoved(up) ? removedChainStart(up, periods, isRemoved) : null;
      if (r && (!e || r > e)) e = r;
    }
    if (e && e > F) {
      cuts.set(n, e > today ? today : e);
      reason.set(n, !existedOn(n, F) ? 'NODE_LATER' : 'MOVED_LATER');
    } else cuts.set(n, F);
  }
  type State = { exists: boolean; parent: string | null };
  const stateOf = (v: string, d: IsoDay): State => {
    const c = cuts.get(v);
    if (c !== undefined && d >= c) {
      const l = liveOf.get(v);
      return { exists: !!l && !l.deleted, parent: l?.parent_id ?? null };
    }
    for (const p of periods.get(v) ?? [])
      if (p.lo <= d && (p.hi === null || p.hi > d)) return { exists: true, parent: p.parent };
    return { exists: false, parent: null };
  };
  const push = (v: string, day: IsoDay, why: BackDateReason) => {
    if (day > cuts.get(v)!) {
      cuts.set(v, day);
      reason.set(v, why);
      return true;
    }
    return false;
  };
  const nodes = [...periods.keys()];
  for (let round = 0; round < 10_000; round++) {
    const marks = new Set<IsoDay>([F, today]);
    for (const ps of periods.values())
      for (const p of ps) {
        if (p.lo > F && p.lo < today) marks.add(p.lo);
        if (p.hi && p.hi > F && p.hi < today) marks.add(p.hi);
      }
    for (const c of cuts.values()) if (c > F && c < today) marks.add(c);
    const days = [...marks].sort();
    let changed = false;
    for (let i = 0; i < days.length - 1; i++) {
      const d = days[i]!;
      const next = days[i + 1]!;
      const state = new Map(nodes.map((v) => [v, stateOf(v, d)]));
      for (const v of nodes) {
        const s = state.get(v)!;
        if (!s.exists || !s.parent) continue;
        const ps = state.get(s.parent);
        if (ps?.exists) continue;
        if (cuts.has(v) && d >= cuts.get(v)!) changed = push(v, next, 'PARENT_LATER') || changed;
        else if (cuts.has(s.parent) && d >= cuts.get(s.parent)!)
          changed = push(s.parent, next, 'CHILDREN_REMAIN') || changed;
      }
      // cycles: walk up from every node once (0 = unseen, 1 = on the current path, 2 = done)
      const color = new Map<string, number>();
      for (const v of nodes) {
        if (color.get(v) || !state.get(v)!.exists) continue;
        const path: string[] = [];
        let x: string | null = v;
        while (x && state.get(x)?.exists && !color.get(x)) {
          color.set(x, 1);
          path.push(x);
          x = state.get(x)!.parent;
        }
        if (x && color.get(x) === 1) {
          const cycle = path.slice(path.indexOf(x));
          for (const t of cycle) if (cuts.has(t) && d >= cuts.get(t)!) changed = push(t, next, 'CYCLE') || changed;
        }
        for (const p of path) color.set(p, 2);
      }
    }
    if (!changed) break;
  }
  const later: BackDatePlan['later'] = [];
  for (const [n, c] of cuts)
    if (c > F) later.push({ nodeId: n, code: liveOf.get(n)?.code ?? null, from: c, reason: reason.get(n)! });
  later.sort((a, b) => (a.from === b.from ? a.nodeId.localeCompare(b.nodeId) : a.from.localeCompare(b.from)));
  return { cuts, later };
}

/**
 * First day of the last unbroken run with the parent of the open structure row (walking back over touching periods
 * with the same parent). Null without an open row (a node without history).
 */
function runStartOf(ps: readonly Period[]): IsoDay | null {
  let cur: Period | undefined = ps.find((p) => p.hi === null);
  if (!cur) return null;
  const parent = cur.parent;
  for (;;) {
    const lo: IsoDay = cur.lo;
    const prev: Period | undefined = ps.find((p) => p.hi === lo && p.parent === parent);
    if (!prev) return lo;
    cur = prev;
  }
}

/**
 * Latest run start of `n` and of every node above it (by open structure rows) that this change removes: the day from
 * which the structure a removal replaces was really true.
 */
function removedChainStart(
  n: string,
  periods: ReadonlyMap<string, Period[]>,
  isRemoved: (x: string) => boolean,
): IsoDay | null {
  let best: IsoDay | null = null;
  const seen = new Set<string>();
  for (let x: string | null = n; x && isRemoved(x) && !seen.has(x);) {
    seen.add(x);
    const ps: Period[] = periods.get(x) ?? [];
    const r = runStartOf(ps);
    if (r && (!best || r > best)) best = r;
    x = ps.find((p: Period) => p.hi === null)?.parent ?? null;
  }
  return best;
}

/**
 * People on nodes a back-dated collapse / level removal takes away (coordinator decision 2026-12-24, P11-B29): their
 * new place counts from the later of F and the day from which the structure it replaces was really true (the removed
 * node's run under its parent, through every removed node above it); days before stay with the real place. Read before
 * the change is written (the structure rows of the removed nodes are still open). Per removed node: that day (>= F,
 * <= today).
 */
export async function removedNodeStarts(
  db: Db,
  tenantId: string,
  treeKey: string,
  removed: string[],
  F: IsoDay,
  today: IsoDay,
): Promise<Map<string, IsoDay>> {
  const out = new Map<string, IsoDay>();
  if (!removed.length) return out;
  const rows = await db.$queryRaw<{ node_id: string; parent_id: string | null; lo: string; hi: string | null }[]>`
    WITH tz AS (SELECT COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = ${tenantId}::uuid), 'UTC') AS z)
    SELECT x.node_id::text, x.parent_id::text, x.lo::text, x.hi::text FROM (
      SELECT h.node_id, h.parent_id, (h.valid_from AT TIME ZONE tz.z)::date AS lo, (h.valid_to AT TIME ZONE tz.z)::date AS hi
        FROM hierarchy_node_history h, tz
       WHERE h.tenant_id = ${tenantId}::uuid AND h.tree_key = ${treeKey} AND h.node_id = ANY(${removed}::uuid[])) x
     WHERE x.hi IS NULL OR x.hi > x.lo`;
  const periods = new Map<string, Period[]>();
  for (const r of rows) {
    if (!periods.has(r.node_id)) periods.set(r.node_id, []);
    periods.get(r.node_id)!.push({ parent: r.parent_id, lo: r.lo, hi: r.hi });
  }
  const set = new Set(removed);
  for (const n of removed) {
    const r = removedChainStart(n, periods, (x) => set.has(x));
    const d = r && r > F ? r : F;
    out.set(n, d > today ? today : d);
  }
  return out;
}

/**
 * Writes the structure history of a back-dated change: node by node from its own day (start of that day in the
 * organization's time zone, never before the node existed). Rows that began before end there; rows that began at or
 * after it become empty; the live state starts there (removed nodes get no new row).
 */
export async function historizeFrom(db: Db, tenantId: string, cuts: Map<string, IsoDay>): Promise<void> {
  if (!cuts.size) return;
  const ids = [...cuts.keys()];
  const days = ids.map((n) => cuts.get(n)!);
  await db.$executeRaw`
    WITH tz AS (SELECT COALESCE((SELECT t.timezone FROM tenants t WHERE t.id = ${tenantId}::uuid), 'UTC') AS z),
    cut AS (
      SELECT x.id AS node_id, GREATEST(x.d::timestamp AT TIME ZONE tz.z, COALESCE(
        (SELECT min(h.valid_from) FROM hierarchy_node_history h
          WHERE h.tenant_id = ${tenantId}::uuid AND h.node_id = x.id AND (h.valid_to IS NULL OR h.valid_to > h.valid_from)),
        x.d::timestamp AT TIME ZONE tz.z)) AS at
        FROM unnest(${ids}::uuid[], ${days}::date[]) x(id, d), tz
    ), closed AS (
      UPDATE hierarchy_node_history h
         SET valid_to = CASE WHEN h.valid_from < cut.at THEN cut.at ELSE h.valid_from END
        FROM cut
       WHERE h.tenant_id = ${tenantId}::uuid AND h.node_id = cut.node_id
         AND (h.valid_to IS NULL OR (h.valid_to > cut.at AND h.valid_to > h.valid_from))
    )
    INSERT INTO hierarchy_node_history (id, tenant_id, tree_key, node_id, parent_id, level_id, code, name, status, valid_from)
    SELECT gen_random_uuid(), ${tenantId}::uuid, n.tree_key, n.id, n.parent_id, n.level_id, n.code, n.name, n.status, cut.at
      FROM hierarchy_nodes n JOIN cut ON cut.node_id = n.id
     WHERE n.tenant_id = ${tenantId}::uuid AND n.deleted_at IS NULL`;
}

/**
 * The nodes whose closure history a back-dated change can alter from `from` on: every node below a touched node,
 * now or in the closure history on or after that day (the touched nodes included).
 */
export async function nodesBelow(db: Db, tenantId: string, treeKey: string, touched: string[], from: IsoDay) {
  const r = await db.$queryRaw<{ id: string }[]>`
    SELECT c.descendant_id::text AS id FROM hierarchy_closure c
     WHERE c.tenant_id = ${tenantId}::uuid AND c.tree_key = ${treeKey} AND c.ancestor_id = ANY(${touched}::uuid[])
    UNION
    SELECT h.descendant_id::text FROM hierarchy_closure_history h
     WHERE h.tenant_id = ${tenantId}::uuid AND h.tree_key = ${treeKey} AND h.ancestor_id = ANY(${touched}::uuid[])
       AND (h.valid_to IS NULL OR (h.valid_to > ${from}::date AND h.valid_to > h.valid_from))
    UNION
    SELECT x::text FROM unnest(${touched}::uuid[]) x`;
  return r.map((x) => x.id);
}
