import type { Geofence } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/**
 * Offices of an employee (PHASE9_CONTRACT §3.2): the office set on the profile, else every active geofence whose type
 * is an attendance anchor (master `geofence_type`, metadata `attendanceAnchor`) at `nodeId` — the primary territory
 * node — or one of its ancestors.
 */
export async function officeGeofences(tx: Tx, userId: string, nodeId: string | null): Promise<Geofence[]> {
  const prof = await tx.employeeProfile.findFirst({ where: { userId }, select: { officeGeofenceId: true } });
  const own = prof?.officeGeofenceId
    ? await tx.geofence.findMany({ where: { id: prof.officeGeofenceId, active: true, deletedAt: null } })
    : [];
  if (own.length || !nodeId) return own;
  const types = await tx.$queryRaw<{ code: string }[]>`
    SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
     WHERE l.key = 'geofence_type' AND l.deleted_at IS NULL AND v.deleted_at IS NULL AND v.active
       AND (v.metadata->>'attendanceAnchor')::boolean IS TRUE`;
  if (!types.length) return [];
  const anc = await tx.hierarchyClosure.findMany({ where: { descendantId: nodeId }, select: { ancestorId: true } });
  return tx.geofence.findMany({
    where: {
      active: true,
      deletedAt: null,
      typeCode: { in: types.map((t) => t.code) },
      territoryNodeId: { in: anc.map((a) => a.ancestorId) },
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}
