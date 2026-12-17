import type { Tx } from '../prisma/prisma.service.js';

/**
 * Dated role grants (A2.8 `role_assignment_history`, P7-B1). The table is written by a database trigger on
 * `user_roles` (INSERT opens a period, DELETE closes it), so every path that changes a person's roles — role edit on a
 * user, create, import, onboarding, role deactivation with reassignment, seeds — is recorded. The API names the actor,
 * reason and source of the change for the current transaction with {@link roleChangeContext}; unset = SYSTEM.
 */
export type RoleChangeSource = 'USER_ROLES' | 'USER_CREATE' | 'IMPORT' | 'ROLE_REASSIGN' | 'EXIT' | 'ONBOARDING';

export async function roleChangeContext(
  tx: Tx,
  c: { actorUserId: string | null; reason: string | null; source: RoleChangeSource },
): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.role_actor_id', ${c.actorUserId ?? ''}, true),
                              set_config('app.role_reason', ${(c.reason ?? '').slice(0, 1000)}, true),
                              set_config('app.role_source', ${c.source}, true)`;
}

/**
 * Exit (P7-B1): every open grant of the person ends at `at` (the end of the last working day); the user_roles rows stay
 * (an EXITED account signs in nowhere) so the history is the only dated record. Security SEC2-L2: the API role cannot
 * write the history table; the periods are closed by the SECURITY DEFINER function `role_assignment_history_end`,
 * which accepts only a person already EXITED in the transaction's organization. Returns the number of periods closed.
 */
export async function endRoleGrants(
  tx: Tx,
  userId: string,
  at: Date,
  c: { actorUserId: string | null; reason: string | null },
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT role_assignment_history_end(${userId}::uuid, ${at}::timestamptz, ${c.actorUserId}::uuid, ${c.reason}) AS n`;
  return Number(row?.n ?? 0);
}

export type RoleGrantRow = {
  id: string;
  roleId: string;
  key: string;
  name: string;
  validFrom: Date;
  validTo: Date | null;
  source: string;
  reason: string | null;
  actorUserId: string | null;
  endedSource: string | null;
  endedReason: string | null;
  endedByUserId: string | null;
};

/** Grants held at any moment in [from, to) — a role taken away during the day still counts for that day. */
export async function rolesBetween(tx: Tx, userId: string, from: Date, to: Date): Promise<RoleGrantRow[]> {
  return tx.$queryRaw<RoleGrantRow[]>`
    SELECT h.id::text AS id, h.role_id::text AS "roleId", r.key, r.name, h.valid_from AS "validFrom",
           h.valid_to AS "validTo", h.source, h.reason, h.actor_user_id::text AS "actorUserId",
           h.ended_source AS "endedSource", h.ended_reason AS "endedReason", h.ended_by_user_id::text AS "endedByUserId"
      FROM role_assignment_history h JOIN roles r ON r.id = h.role_id
     WHERE h.user_id = ${userId}::uuid AND h.valid_from < ${to}
       AND (h.valid_to IS NULL OR h.valid_to > ${from})
       -- a zero-length period (granted and taken away in the same instant / exit before the grant) held nothing
       AND (h.valid_to IS NULL OR h.valid_to > h.valid_from)
     ORDER BY r.key, h.valid_from`;
}

/** Every period of the person, newest first. */
export async function roleHistoryOf(tx: Tx, userId: string): Promise<RoleGrantRow[]> {
  return tx.$queryRaw<RoleGrantRow[]>`
    SELECT h.id::text AS id, h.role_id::text AS "roleId", r.key, r.name, h.valid_from AS "validFrom",
           h.valid_to AS "validTo", h.source, h.reason, h.actor_user_id::text AS "actorUserId",
           h.ended_source AS "endedSource", h.ended_reason AS "endedReason", h.ended_by_user_id::text AS "endedByUserId"
      FROM role_assignment_history h JOIN roles r ON r.id = h.role_id
     WHERE h.user_id = ${userId}::uuid
     ORDER BY h.valid_from DESC, h.created_at DESC, h.id
     LIMIT 1000`;
}
