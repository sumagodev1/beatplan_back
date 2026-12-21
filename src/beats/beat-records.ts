import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import type { BeatRecord } from '../contracts/beats.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { z } from 'zod';
import { weekdayCodes } from './weekdays.js';

type Rec = z.output<typeof BeatRecord>;
type Window = { effectiveFrom: IsoDay; effectiveTo: IsoDay | null; via: 'EMPLOYEE' | 'TEAM' };

/**
 * Overlapping or adjacent periods → covering windows, sorted by start. `via` is EMPLOYEE when any direct period is part
 * of the window (a direct assignment is the stronger tie), TEAM otherwise.
 */
export function mergeWindows(periods: Window[]): Window[] {
  const sorted = [...periods].sort((a, b) =>
    a.effectiveFrom < b.effectiveFrom ? -1 : a.effectiveFrom > b.effectiveFrom ? 1 : 0,
  );
  const out: Window[] = [];
  for (const p of sorted) {
    const cur = out[out.length - 1];
    if (cur && (cur.effectiveTo === null || addDays(cur.effectiveTo, 1) >= p.effectiveFrom)) {
      if (cur.effectiveTo !== null && (p.effectiveTo === null || p.effectiveTo > cur.effectiveTo))
        cur.effectiveTo = p.effectiveTo;
      if (p.via === 'EMPLOYEE') cur.via = 'EMPLOYEE';
    } else out.push({ ...p });
  }
  return out;
}
export type MyBeat = {
  id: string;
  version: number;
  updatedAt: Date;
  /** commit-ordered sync position (bigint as text) */
  syncXid: string;
  deleted: boolean;
  record: Rec | null;
};

/**
 * The beats of one employee as the phone sees them (PHASE7_CONTRACT §5 / §11.6): every beat they were ever assigned
 * (directly or through a team they belong / belonged to, incl. memberships deleted before they started) is a candidate; it carries a record while an assignment runs on / after
 * `today` (or on `date` for the online read), otherwise a tombstone. Customers: live ones, in sequence order.
 */
export async function beatsOfUser(
  tx: Tx,
  userId: string,
  today: IsoDay,
  page: { after?: { x: string; id: string } | null; committedOnly?: boolean; take?: number; onDate?: IsoDay } = {},
): Promise<MyBeat[]> {
  const after = page.after
    ? Prisma.sql`AND (b.sync_xid > ${page.after.x}::bigint OR (b.sync_xid = ${page.after.x}::bigint AND b.id > ${page.after.id}::uuid))`
    : Prisma.empty;
  const upTo = page.committedOnly
    ? Prisma.sql`AND b.sync_xid < pg_snapshot_xmin(pg_current_snapshot())::text::bigint`
    : Prisma.empty;
  const limit = page.take ? Prisma.sql`LIMIT ${page.take}` : Prisma.empty;
  const beats = await tx.$queryRaw<
    {
      id: string;
      code: string;
      name: string;
      labels: unknown;
      territory_node_id: string | null;
      territory_name: string | null;
      preferred_days: number[];
      frequency: string | null;
      priority: string | null;
      active: boolean;
      version: number;
      updated_at: Date;
      sync_xid: string;
      deleted_at: Date | null;
    }[]
  >`
    SELECT b.id::text, b.code, b.name, b.labels, b.territory_node_id::text, n.name AS territory_name, b.preferred_days,
           b.frequency, b.priority, b.active, b.version, b.updated_at, b.sync_xid::text, b.deleted_at
      FROM beats b LEFT JOIN hierarchy_nodes n ON n.id = b.territory_node_id
     WHERE EXISTS (SELECT 1 FROM beat_assignments ba WHERE ba.beat_id = b.id
                     AND (ba.user_id = ${userId}::uuid
                          OR ba.team_id IN (SELECT tm.team_id FROM team_memberships tm WHERE tm.user_id = ${userId}::uuid)
                          OR ba.team_id IN (SELECT r.team_id FROM team_membership_removals r
                                             WHERE r.user_id = ${userId}::uuid)))
       ${upTo} ${after}
     ORDER BY b.sync_xid ASC, b.id ASC ${limit}`;
  if (!beats.length) return [];
  const ids = beats.map((b) => b.id);
  // Running assignments of the user: direct, or through a team membership that overlaps it.
  const day = page.onDate ?? today;
  const exact = page.onDate !== undefined;
  const assigns = await tx.$queryRaw<
    { beat_id: string; effective_from: Date; effective_to: Date | null; via: 'EMPLOYEE' | 'TEAM' }[]
  >`
    SELECT ba.beat_id::text, ba.effective_from, ba.effective_to, 'EMPLOYEE' AS via FROM beat_assignments ba
     WHERE ba.beat_id = ANY(${ids}::uuid[]) AND ba.user_id = ${userId}::uuid
       AND (ba.effective_to IS NULL OR ba.effective_to >= ${day}::date)
       AND ba.effective_to IS DISTINCT FROM ba.effective_from - 1
       ${exact ? Prisma.sql`AND ba.effective_from <= ${day}::date` : Prisma.empty}
    UNION ALL
    SELECT ba.beat_id::text, greatest(ba.effective_from, tm.effective_from),
           CASE WHEN ba.effective_to IS NULL THEN tm.effective_to WHEN tm.effective_to IS NULL THEN ba.effective_to
                ELSE least(ba.effective_to, tm.effective_to) END, 'TEAM'
      FROM beat_assignments ba JOIN team_memberships tm ON tm.team_id = ba.team_id AND tm.user_id = ${userId}::uuid
     WHERE ba.beat_id = ANY(${ids}::uuid[]) AND ba.kind = 'TEAM'
       AND (ba.effective_to IS NULL OR ba.effective_to >= ${day}::date)
       AND (tm.effective_to IS NULL OR tm.effective_to >= ${day}::date)
       AND ba.effective_to IS DISTINCT FROM ba.effective_from - 1
       ${exact ? Prisma.sql`AND ba.effective_from <= ${day}::date AND tm.effective_from <= ${day}::date` : Prisma.empty}
     ORDER BY 2`;
  // P7-S2: inactive customers (customer_status metadata.active ≠ true) drop out of future work: not in the record
  const members = await tx.$queryRaw<{ beat_id: string; customer_id: string; sequence: number }[]>`
    SELECT bc.beat_id::text, bc.customer_id::text, bc.sequence FROM beat_customers bc
      JOIN customers c ON c.id = bc.customer_id AND c.deleted_at IS NULL
     WHERE bc.beat_id = ANY(${ids}::uuid[]) AND ${customerActiveSql(Prisma.sql`c`)}
     ORDER BY bc.beat_id, bc.sequence`;
  // Review M8: every period (direct and through teams) merged into covering windows — a direct assignment until the
  // 10th followed by a team one from the 11th is ONE window; `assignment` is the window running on `day` (else the
  // next one), `assignments` lists them all.
  const periodsOf = new Map<string, Window[]>();
  for (const a of assigns) {
    const l = periodsOf.get(a.beat_id);
    const w: Window = {
      effectiveFrom: dateToDay(a.effective_from),
      effectiveTo: a.effective_to ? dateToDay(a.effective_to) : null,
      via: a.via,
    };
    if (l) l.push(w);
    else periodsOf.set(a.beat_id, [w]);
  }
  const custOf = new Map<string, { customerId: string; sequence: number }[]>();
  for (const m of members) {
    const l = custOf.get(m.beat_id);
    const item = { customerId: m.customer_id, sequence: m.sequence };
    if (l) l.push(item);
    else custOf.set(m.beat_id, [item]);
  }
  return beats.map((b) => {
    const windows = mergeWindows(periodsOf.get(b.id) ?? []);
    const deleted = !!b.deleted_at || !windows.length;
    if (deleted)
      return {
        id: b.id,
        version: b.version,
        updatedAt: b.updated_at,
        syncXid: b.sync_xid,
        deleted: true,
        record: null,
      };
    const customers = custOf.get(b.id) ?? [];
    const assignment =
      windows.find((w) => w.effectiveFrom <= day && (w.effectiveTo === null || w.effectiveTo >= day)) ?? windows[0]!;
    return {
      id: b.id,
      version: b.version,
      updatedAt: b.updated_at,
      syncXid: b.sync_xid,
      deleted: false,
      record: {
        id: b.id,
        code: b.code,
        name: b.name,
        labels: (b.labels ?? {}) as Record<string, string>,
        territoryNodeId: b.territory_node_id,
        territoryName: b.territory_name,
        preferredDays: weekdayCodes(b.preferred_days),
        frequency: b.frequency,
        frequencyCode: b.frequency,
        priority: b.priority,
        priorityCode: b.priority,
        active: b.active,
        customers,
        customerIds: customers.map((c) => c.customerId),
        assignment,
        assignments: windows,
        effectiveFrom: assignment.effectiveFrom,
        effectiveTo: assignment.effectiveTo,
        version: b.version,
      },
    };
  });
}

/**
 * SQL predicate "customer `alias` has a status that counts as active" (customer_status metadata.active — data; P7-S2).
 */
export function customerActiveSql(alias: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM master_values sv JOIN master_lists sl ON sl.id = sv.list_id
     WHERE sl.key = 'customer_status' AND sl.deleted_at IS NULL AND sv.deleted_at IS NULL
       AND sv.code = ${alias}.status AND sv.metadata ->> 'active' = 'true')`;
}

/**
 * SQL "beat `beatCol` is assigned to the user on `day`" — directly or through a team membership running that day
 * (cancelled windows, effective_to = effective_from − 1, never count). One rule for generation, checks and candidates.
 */
export function userOnBeatSql(beatCol: Prisma.Sql, userId: string | Prisma.Sql, day: IsoDay | Prisma.Sql): Prisma.Sql {
  const d = typeof day === 'string' ? Prisma.sql`${day}::date` : day;
  const u = typeof userId === 'string' ? Prisma.sql`${userId}::uuid` : userId;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM beat_assignments ba
     WHERE ba.beat_id = ${beatCol}
       AND ba.effective_to IS DISTINCT FROM ba.effective_from - 1
       AND ba.effective_from <= ${d} AND (ba.effective_to IS NULL OR ba.effective_to >= ${d})
       AND (ba.user_id = ${u}
            OR (ba.kind = 'TEAM' AND EXISTS (
                  SELECT 1 FROM team_memberships tm
                   WHERE tm.team_id = ba.team_id AND tm.user_id = ${u}
                     AND tm.effective_to IS DISTINCT FROM tm.effective_from - 1
                     AND tm.effective_from <= ${d}
                     AND (tm.effective_to IS NULL OR tm.effective_to >= ${d})))))`;
}

/** SQL "customer `customerCol` is on one of the user's active beats on `day`". */
export function onUsersBeatSql(
  customerCol: Prisma.Sql,
  userId: string | Prisma.Sql,
  day: IsoDay | Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM beat_customers bc
      JOIN beats b ON b.id = bc.beat_id AND b.deleted_at IS NULL AND b.active
     WHERE bc.customer_id = ${customerCol} AND ${userOnBeatSql(Prisma.sql`bc.beat_id`, userId, day)})`;
}
