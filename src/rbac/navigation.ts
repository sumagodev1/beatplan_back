/** Pure navigation filter (unit tested): permission any-of (gated: empty set denies) + enabled module, nested; empty groups are dropped. */
export type NavRow = {
  key: string;
  parentKey: string | null;
  labels: unknown;
  icon: string | null;
  route: string | null;
  order: number;
  permissionKeys: string[];
  moduleKey: string | null;
  /** Set when the item is bound to a gate: its permissionKeys are the gate's any-of set (empty = nobody passes). */
  gateKey?: string | null;
};
export type NavItem = {
  key: string;
  labels: Record<string, string>;
  icon: string | null;
  route: string | null;
  order: number;
  permissionKeys: string[];
  moduleKey: string | null;
  children: NavItem[];
};

export function buildNavigation(
  rows: readonly NavRow[],
  permissions: ReadonlySet<string>,
  modules: ReadonlySet<string>,
): NavItem[] {
  // No keys = open item, EXCEPT a gated item: an empty / unknown gate denies (fail closed, same as sync push / pull).
  const allowed = (r: NavRow) =>
    (r.gateKey
      ? r.permissionKeys.some((k) => permissions.has(k))
      : !r.permissionKeys.length || r.permissionKeys.some((k) => permissions.has(k))) &&
    (!r.moduleKey || modules.has(r.moduleKey));
  const byParent = new Map<string | null, NavRow[]>();
  for (const r of rows) {
    const list = byParent.get(r.parentKey) ?? [];
    list.push(r);
    byParent.set(r.parentKey, list);
  }
  const build = (parent: string | null, depth: number): NavItem[] =>
    depth > 4
      ? []
      : (byParent.get(parent) ?? [])
          .filter(allowed)
          .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
          .map((r) => ({
            key: r.key,
            labels: (r.labels && typeof r.labels === 'object' ? r.labels : {}) as Record<string, string>,
            icon: r.icon,
            route: r.route,
            order: r.order,
            permissionKeys: [...r.permissionKeys],
            moduleKey: r.moduleKey,
            children: build(r.key, depth + 1),
          }))
          // a group (no route) without visible children is not shown
          .filter((i) => i.route !== null || i.children.length > 0);
  return build(null, 0);
}

/** Mobile: at most `max` tabs (navigation_surfaces.max_items); extra tabs move to the top of the drawer. */
export function splitMobile(
  tabs: NavItem[],
  drawer: NavItem[],
  max = Number.POSITIVE_INFINITY,
): { tabs: NavItem[]; drawer: NavItem[] } {
  return { tabs: tabs.slice(0, max), drawer: [...tabs.slice(max), ...drawer] };
}
