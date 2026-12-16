import { dateToDay, type IsoDay } from '../common/dates.js';
import type { BeatRecord } from '../contracts/beats.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { z } from 'zod';
import { weekdayCodes } from './weekdays.js';

type Rec = z.output<typeof BeatRecord>;
export type MyBeat = { id: string; version: number; updatedAt: Date; deleted: boolean; record: Rec | null };

/**
 * The beats of one employee as the phone sees them (PHASE7_CONTRACT §5 / §11.6): every beat they were ever assigned
 * (directly or through a team they belong / belonged to, incl. memberships deleted before they started) is a candidate; it carries a record while an assignment runs on / after
 * `today` (or on `date` for the online read), otherwise a tombstone. Customers: live ones, in sequence order.
 */
export async function beatsOfUser(
  tx: Tx,
  userId: string,
  today: IsoDay,
  page: { after?: { ts: Date; id: string } | null; upTo?: Date; take?: number; onDate?: IsoDay } = {},
): Promise<MyBeat[]> {
  const after = page.after
    ? Prisma.sql`AND (b.updated_at > ${page.after.ts} OR (b.updated_at = ${page.after.ts} AND b.id > ${page.after.id}::uuid))`
    : Prisma.empty;
  const upTo = page.upTo ? Prisma.sql`AND b.updated_at <= ${page.upTo}` : Prisma.empty;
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
      deleted_at: Date | null;
    }[]
  >`
    SELECT b.id::text, b.code, b.name, b.labels, b.territory_node_id::text, n.name AS territory_name, b.preferred_days,
           b.frequency, b.priority, b.active, b.version, b.updated_at, b.deleted_at
      FROM beats b LEFT JOIN hierarchy_nodes n ON n.id = b.territory_node_id
     WHERE EXISTS (SELECT 1 FROM beat_assignments ba WHERE ba.beat_id = b.id
                     AND (ba.user_id = ${userId}::uuid
                          OR ba.team_id IN (SELECT tm.team_id FROM team_memberships tm WHERE tm.user_id = ${userId}::uuid)
                          OR ba.team_id IN (SELECT r.team_id FROM team_membership_removals r
                                             WHERE r.user_id = ${userId}::uuid)))
       ${upTo} ${after}
     ORDER BY b.updated_at ASC, b.id ASC ${limit}`;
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
  const members = await tx.$queryRaw<{ beat_id: string; customer_id: string; sequence: number }[]>`
    SELECT bc.beat_id::text, bc.customer_id::text, bc.sequence FROM beat_customers bc
      JOIN customers c ON c.id = bc.customer_id AND c.deleted_at IS NULL
     WHERE bc.beat_id = ANY(${ids}::uuid[]) ORDER BY bc.beat_id, bc.sequence`;
  const assignOf = new Map<string, (typeof assigns)[number]>();
  for (const a of assigns) {
    const cur = assignOf.get(a.beat_id);
    // the earliest start wins; a direct assignment wins over a team one starting the same day
    if (!cur || (cur.via === 'TEAM' && a.via === 'EMPLOYEE' && +cur.effective_from === +a.effective_from))
      assignOf.set(a.beat_id, a);
  }
  const custOf = new Map<string, { customerId: string; sequence: number }[]>();
  for (const m of members)
    custOf.set(m.beat_id, [...(custOf.get(m.beat_id) ?? []), { customerId: m.customer_id, sequence: m.sequence }]);
  return beats.map((b) => {
    const a = assignOf.get(b.id);
    const deleted = !!b.deleted_at || !a;
    if (deleted) return { id: b.id, version: b.version, updatedAt: b.updated_at, deleted: true, record: null };
    const customers = custOf.get(b.id) ?? [];
    const assignment = {
      effectiveFrom: dateToDay(a.effective_from),
      effectiveTo: a.effective_to ? dateToDay(a.effective_to) : null,
      via: a.via,
    };
    return {
      id: b.id,
      version: b.version,
      updatedAt: b.updated_at,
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
        effectiveFrom: assignment.effectiveFrom,
        effectiveTo: assignment.effectiveTo,
        version: b.version,
      },
    };
  });
}
