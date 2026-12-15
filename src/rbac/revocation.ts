import type { LoginChannel } from '../contracts/auth.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { type Catalogue, calculateChannel } from './catalogue.service.js';
import { grantedChannel, unionChannels } from './channel.js';

/** Whose sessions to re-check after an authorization change (one SQL filter, never a per-user loop). */
export type RevokeTarget = { userIds: readonly string[] } | { roleIds: readonly string[] } | { allUsers: true };

/** Role states that grant (kept in SQL here; same list as GRANTING_ROLE_STATUSES). */
const GRANTING_SQL = Prisma.sql`('ACTIVE', 'RECONFIRMATION_REQUIRED')`;

function targetSql(t: RevokeTarget): Prisma.Sql {
  if ('allUsers' in t) return Prisma.sql`TRUE`;
  if ('userIds' in t) return Prisma.sql`s.user_id = ANY(${[...t.userIds]}::uuid[])`;
  return Prisma.sql`s.user_id IN (SELECT ur.user_id FROM user_roles ur WHERE ur.role_id = ANY(${[...t.roleIds]}::uuid[]))`;
}

/**
 * Batched lost-channel revocation (H2): ONE query loads the live sessions of the target, ONE query the granting roles
 * of their users; the channel union is computed in memory (confirmed ∩ calculated per role, F.6) and the sessions on a
 * channel the user no longer has are revoked with one UPDATE (+ their refresh tokens). Cost is bounded by the number
 * of live sessions, not by a per-user authorization resolve. Runs inside the change's tenant transaction (RLS).
 */
export async function revokeLostChannels(
  tx: Tx,
  cat: Catalogue,
  planModules: ReadonlySet<string>,
  target: RevokeTarget,
  now: Date,
): Promise<number> {
  if (('userIds' in target && !target.userIds.length) || ('roleIds' in target && !target.roleIds.length)) return 0;
  const sessions = await tx.$queryRaw<{ id: string; user_id: string; channel: string }[]>`
    SELECT s.id::text AS id, s.user_id::text AS user_id, s.channel
    FROM sessions s
    WHERE s.revoked_at IS NULL AND s.expires_at > ${now} AND ${targetSql(target)}`;
  if (!sessions.length) return 0;
  const users = [...new Set(sessions.map((s) => s.user_id))];
  const grants = await tx.$queryRaw<{ user_id: string; confirmed_channel: string | null; permission_keys: string[] }[]>`
    SELECT ur.user_id::text AS user_id, r.confirmed_channel, r.permission_keys
    FROM user_roles ur JOIN roles r ON r.id = ur.role_id
    WHERE ur.user_id = ANY(${users}::uuid[]) AND r.deleted_at IS NULL AND r.status::text IN ${GRANTING_SQL}`;
  const channels = new Map<string, (string | null)[]>();
  for (const g of grants) {
    const list = channels.get(g.user_id) ?? [];
    list.push(grantedChannel(g.confirmed_channel, calculateChannel(cat, g.permission_keys, planModules)));
    channels.set(g.user_id, list);
  }
  const allowed = new Map<string, LoginChannel[]>(users.map((u) => [u, unionChannels(channels.get(u) ?? [])]));
  const lost = sessions.filter((s) => !allowed.get(s.user_id)!.includes(s.channel as LoginChannel)).map((s) => s.id);
  if (!lost.length) return 0;
  await tx.$executeRaw`
    UPDATE sessions SET revoked_at = ${now}, revoke_reason = 'CHANNEL_REMOVED'
    WHERE id = ANY(${lost}::uuid[]) AND revoked_at IS NULL`;
  await tx.$executeRaw`
    UPDATE refresh_tokens SET revoked_at = ${now} WHERE session_id = ANY(${lost}::uuid[]) AND revoked_at IS NULL`;
  return lost.length;
}
