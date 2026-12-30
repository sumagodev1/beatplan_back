import type { MAP_LAYERS } from '../../contracts/insights.js';
import { PERM } from '../../rbac/permission-keys.js';

export type MapLayerKey = (typeof MAP_LAYERS)[number];

/**
 * A layer of the map (PHASE11_CONTRACT §7.2): the view key whose scope it uses and the module it needs (null: no module
 * of its own, as the screens of the territory tree and geofences).
 */
export const MAP_LAYER_ACCESS: Record<MapLayerKey, { key: string; module: string | null }> = {
  customers: { key: PERM.customerView, module: 'customers' },
  visits_planned: { key: PERM.planView, module: 'beat_planning' },
  visits_completed: { key: PERM.visitView, module: 'visits' },
  visits_pending: { key: PERM.planView, module: 'beat_planning' },
  territories: { key: PERM.territoryView, module: null },
  beats: { key: PERM.beatView, module: 'beat_planning' },
  geofences: { key: PERM.geofenceView, module: null },
};
