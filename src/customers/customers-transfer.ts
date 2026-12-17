import { CUSTOMERS_GROUP, type DependentGroupDef } from '../people/transfer.service.js';

/**
 * Transfer / exit dependent group `customers` with assignment history (PHASE7_CONTRACT §2, §4; replaces the Phase 7
 * module-2 built-in): REASSIGN / UNASSIGN close each customer's open assignment row, open a new one (who + the same
 * territory node), bump the version and write a REASSIGNED history row — reads for an earlier date still find the
 * previous employee.
 */
export const customersTransferGroup: DependentGroupDef = {
  ...CUSTOMERS_GROUP,
  apply: async (tx, ctx, userId, _mode, toUserId) => {
    const moved = await tx.$queryRaw<{ id: string; version: number; territory_node_id: string | null }[]>`
      UPDATE customers SET assigned_user_id = ${toUserId}::uuid, version = version + 1,
             updated_by = ${ctx.actorUserId}::uuid, updated_at = now()
       WHERE assigned_user_id = ${userId}::uuid AND deleted_at IS NULL
       RETURNING id::text, version, territory_node_id::text`;
    if (!moved.length) return 0;
    const ids = moved.map((m) => m.id);
    // the transfer's effective moment (local midnight of a past effective day, review M5); the real time stays in
    // created_at
    const at = ctx.at;
    // never before the row's own start (a row opened after the back-dated moment closes at its start)
    await tx.$executeRaw`UPDATE customer_assignments SET valid_to = greatest(valid_from, ${at})
                          WHERE customer_id = ANY(${ids}::uuid[]) AND valid_to IS NULL`;
    await tx.$executeRaw`
      INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, territory_node_id, valid_from, reason, created_by)
      SELECT gen_random_uuid(), ${ctx.tenantId}::uuid, m.id, ${toUserId}::uuid, m.node, ${at}, ${ctx.reason}, ${ctx.actorUserId}::uuid
        FROM unnest(${ids}::uuid[], ${moved.map((m) => m.territory_node_id)}::uuid[]) AS m(id, node)
       WHERE ${toUserId}::uuid IS NOT NULL OR m.node IS NOT NULL`;
    const changes = JSON.stringify([{ field: 'assignedUserId', from: userId, to: toUserId }]);
    await tx.$executeRaw`
      INSERT INTO customer_history (id, tenant_id, customer_id, version, action, changes, reason, source, actor_user_id)
      SELECT gen_random_uuid(), ${ctx.tenantId}::uuid, m.id, m.v, 'REASSIGNED', ${changes}::jsonb, ${ctx.reason}, 'SYSTEM',
             ${ctx.actorUserId}::uuid
        FROM unnest(${ids}::uuid[], ${moved.map((m) => m.version)}::int[]) AS m(id, v)`;
    return moved.length;
  },
};
