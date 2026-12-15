import type { Harness } from './harness.js';

/**
 * Test shortcut for "the Org Admin changed the role so its confirmed channel is now X": writes the confirmed channel
 * and bumps tenants.authz_version exactly like every API role change does (the authorization cache key).
 */
export async function setRoleChannel(h: Harness, tenantId: string, roleId: string, channel: 'WEB' | 'MOBILE' | 'BOTH') {
  await h.owner.role.update({ where: { id: roleId }, data: { confirmedChannel: channel, calculatedChannel: channel } });
  await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
}

/** Test shortcut: add permission keys to a tenant role (same channel) and bump authz_version like the API does. */
export async function grantToRole(h: Harness, tenantId: string, roleKey: string, keys: string[]) {
  const r = await h.owner.role.findFirstOrThrow({ where: { tenantId, key: roleKey, deletedAt: null } });
  await h.owner.role.update({
    where: { id: r.id },
    data: { permissionKeys: [...new Set([...r.permissionKeys, ...keys])], version: { increment: 1 } },
  });
  await h.owner.tenant.update({ where: { id: tenantId }, data: { authzVersion: { increment: 1 } } });
}
