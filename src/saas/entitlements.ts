/**
 * Effective entitlement resolution (I.1 Entitlements, S04-117, C-22). Pure functions — unit tested.
 *
 * Order: plan entitlements → active add-ons (enable a module/feature or add to a limit) → Super Admin tenant
 * overrides (win last). Keys not in the catalogue are ignored; catalogue keys missing from the plan are disabled
 * (MODULE / FEATURE) or 0 (LIMIT). A LIMIT value of null means unlimited.
 */
export const FEATURE_KINDS = ['MODULE', 'LIMIT', 'FEATURE'] as const;
export type FeatureKind = (typeof FEATURE_KINDS)[number];

/** Well-known limit keys (catalogue rows; the values are data). */
export const LIMIT_KEYS = {
  maxUsers: 'max_users',
  maxHierarchyLevels: 'max_hierarchy_levels',
  storageGb: 'storage_gb',
  maxDevicesPerUser: 'max_devices_per_user',
  exportRowsPerMonth: 'export_rows_per_month',
} as const;

export type CatalogueItem = { key: string; kind: string; isActive: boolean };
export type PlanGrant = { featureKey: string; enabled: boolean; limitValue: number | null };
export type AddonGrant = {
  featureKey: string;
  kind: string;
  limitIncrement: number | null;
  quantity: number;
};
export type OverrideGrant = {
  featureKey: string;
  enabled: boolean | null;
  limitValue: number | null;
  unlimited: boolean;
};

export type EffectiveEntitlements = {
  modules: Record<string, boolean>;
  features: Record<string, boolean>;
  /** null = unlimited */
  limits: Record<string, number | null>;
};

export function resolveEntitlements(
  catalogue: CatalogueItem[],
  plan: PlanGrant[],
  addons: AddonGrant[],
  overrides: OverrideGrant[],
): EffectiveEntitlements {
  const out: EffectiveEntitlements = { modules: {}, features: {}, limits: {} };
  const byKey = new Map(catalogue.filter((c) => c.isActive).map((c) => [c.key, c]));
  const planBy = new Map(plan.map((p) => [p.featureKey, p]));

  for (const item of byKey.values()) {
    const p = planBy.get(item.key);
    if (item.kind === 'LIMIT') out.limits[item.key] = p ? (p.enabled ? p.limitValue : 0) : 0;
    else if (item.kind === 'MODULE') out.modules[item.key] = p?.enabled ?? false;
    else out.features[item.key] = p?.enabled ?? false;
  }

  for (const a of addons) {
    const item = byKey.get(a.featureKey);
    if (!item) continue;
    if (item.kind === 'LIMIT') {
      const current = out.limits[a.featureKey];
      if (current === null || current === undefined) continue; // already unlimited (or unknown)
      out.limits[a.featureKey] = current + (a.limitIncrement ?? 0) * Math.max(1, a.quantity);
    } else if (item.kind === 'MODULE') out.modules[a.featureKey] = true;
    else out.features[a.featureKey] = true;
  }

  for (const o of overrides) {
    const item = byKey.get(o.featureKey);
    if (!item) continue;
    if (item.kind === 'LIMIT') {
      if (o.unlimited) out.limits[o.featureKey] = null;
      else if (o.limitValue !== null) out.limits[o.featureKey] = o.limitValue;
    } else if (o.enabled !== null) {
      if (item.kind === 'MODULE') out.modules[o.featureKey] = o.enabled;
      else out.features[o.featureKey] = o.enabled;
    }
  }
  return out;
}

/** Sorted list of enabled module keys (bootstrap / web menus). */
export function enabledModules(e: EffectiveEntitlements): string[] {
  return Object.entries(e.modules)
    .filter(([, on]) => on)
    .map(([k]) => k)
    .sort();
}

/** Is `used + adding` within `limit` (null = unlimited)? */
export function withinLimit(limit: number | null | undefined, used: number, adding = 1): boolean {
  if (limit === null) return true;
  if (limit === undefined) return false;
  return used + adding <= limit;
}
