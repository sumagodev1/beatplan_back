import { addDays, type IsoDay } from '../common/dates.js';
import type { DependentGroupDef } from '../people/transfer.service.js';

/**
 * Transfer / exit dependent group `beats` (PHASE7_CONTRACT §2, §5): the person's direct beat assignments that are
 * still running on the effective day. KEEP leaves them; REASSIGN ends each the day before and opens the same period
 * for the new employee (an assignment that has not started yet simply changes hands); UNASSIGN ends them (or cancels a
 * future one). The beat's version and history record every change — the past stays readable by date.
 */
export const beatsTransferGroup: DependentGroupDef = {
  key: 'beats',
  modes: ['KEEP', 'REASSIGN', 'UNASSIGN'],
  defaultTransferMode: 'KEEP',
  defaultExitMode: 'UNASSIGN',
  count: async (tx, userId, from) => {
    const [r] = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM beat_assignments ba JOIN beats b ON b.id = ba.beat_id
       WHERE ba.user_id = ${userId}::uuid AND b.deleted_at IS NULL
         AND (ba.effective_to IS NULL OR ba.effective_to >= ${from}::date)`;
    return Number(r?.n ?? 0);
  },
  sample: async (tx, userId, from) =>
    (
      await tx.$queryRaw<{ id: string; code: string; name: string }[]>`
        SELECT b.id::text, b.code, b.name FROM beat_assignments ba JOIN beats b ON b.id = ba.beat_id
         WHERE ba.user_id = ${userId}::uuid AND b.deleted_at IS NULL
           AND (ba.effective_to IS NULL OR ba.effective_to >= ${from}::date)
         ORDER BY b.name LIMIT 5`
    ).map((b) => ({ id: b.id, label: `${b.code} ${b.name}` })),
  apply: async (tx, ctx, userId, mode, toUserId, from: IsoDay) => {
    const rows = await tx.$queryRaw<{ id: string; beat_id: string; effective_from: Date; effective_to: Date | null }[]>`
      SELECT ba.id::text, ba.beat_id::text, ba.effective_from, ba.effective_to
        FROM beat_assignments ba JOIN beats b ON b.id = ba.beat_id
       WHERE ba.user_id = ${userId}::uuid AND b.deleted_at IS NULL
         AND (ba.effective_to IS NULL OR ba.effective_to >= ${from}::date)
       FOR UPDATE OF ba`;
    const dayBefore = addDays(from, -1);
    for (const a of rows) {
      const starts = a.effective_from.toISOString().slice(0, 10);
      const future = starts >= from;
      const endOld = future ? addDays(starts, -1) : dayBefore;
      await tx.$executeRaw`UPDATE beat_assignments SET effective_to = ${endOld}::date, ended_by = ${ctx.actorUserId}::uuid,
                                  ended_at = now() WHERE id = ${a.id}::uuid`;
      if (mode === 'REASSIGN' && toUserId)
        await tx.$executeRaw`
          INSERT INTO beat_assignments (id, tenant_id, beat_id, kind, user_id, effective_from, effective_to, reason, created_by)
          VALUES (gen_random_uuid(), ${ctx.tenantId}::uuid, ${a.beat_id}::uuid, 'USER', ${toUserId}::uuid,
                  ${future ? starts : from}::date, ${a.effective_to}::date, ${ctx.reason}, ${ctx.actorUserId}::uuid)`;
      await tx.$executeRaw`UPDATE beats SET version = version + 1, updated_by = ${ctx.actorUserId}::uuid, updated_at = now()
                            WHERE id = ${a.beat_id}::uuid`;
      await tx.$executeRaw`
        INSERT INTO beat_history (id, tenant_id, beat_id, version, action, changes, reason, actor_user_id)
        SELECT gen_random_uuid(), ${ctx.tenantId}::uuid, b.id, b.version,
               ${mode === 'REASSIGN' ? 'REASSIGNED' : 'UNASSIGNED'},
               ${JSON.stringify({ assignmentId: a.id, fromUserId: userId, toUserId: mode === 'REASSIGN' ? toUserId : null, effectiveFrom: from, transfer: true })}::jsonb,
               ${ctx.reason}, ${ctx.actorUserId}::uuid
          FROM beats b WHERE b.id = ${a.beat_id}::uuid`;
    }
    return rows.length;
  },
};
