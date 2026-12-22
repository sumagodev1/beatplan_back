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
  /** Capped surface (mobile tabs): the item always keeps its slot (Phase 10) */
  pinned?: boolean;
};
export type NavItem = {
  key: string;
  labels: Record<string, string>;
  icon: string | null;
  route: string | null;
  order: number;
  permissionKeys: string[];
  moduleKey: string | null;
  /** Present (true) only on pinned items of a capped surface (Phase 10) */
  pinned?: boolean;
  children: NavItem[];
};

/**
 * A key with `*` (Phase 10, e.g. `entity.*.view` = the view key of any organization entity) matches any held key of
 * that form; `*` stands for one key segment (no dots).
 */
const wildcard = new Map<string, RegExp>();
export function holdsKey(permissions: ReadonlySet<string>, key: string): boolean {
  if (!key.includes('*')) return permissions.has(key);
  let re = wildcard.get(key);
  if (!re) {
    re = new RegExp(
      `^${key
        .split('*')
        .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^.]+')}$`,
    );
    wildcard.set(key, re);
  }
  for (const p of permissions) if (re.test(p)) return true;
  return false;
}

export function buildNavigation(
  rows: readonly NavRow[],
  permissions: ReadonlySet<string>,
  modules: ReadonlySet<string>,
): NavItem[] {
  // No keys = open item, EXCEPT a gated item: an empty / unknown gate denies (fail closed, same as sync push / pull).
  const allowed = (r: NavRow) =>
    (r.gateKey
      ? r.permissionKeys.some((k) => holdsKey(permissions, k))
      : !r.permissionKeys.length || r.permissionKeys.some((k) => holdsKey(permissions, k))) &&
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
            ...(r.pinned ? { pinned: true } : {}),
            children: build(r.key, depth + 1),
          }))
          // a group (no route) without visible children is not shown
          .filter((i) => i.route !== null || i.children.length > 0);
  return build(null, 0);
}

/**
 * Mobile: at most `max` tabs (navigation_surfaces.max_items). Pinned tabs (Home, Sync) always keep their slot; the
 * other tabs fill the remaining slots in order and the rest moves to the top of the drawer. A drawer item with the key
 * of a shown tab is dropped (e.g. Approvals as a manager tab and as a drawer item).
 */
export function splitMobile(
  tabs: NavItem[],
  drawer: NavItem[],
  max = Number.POSITIVE_INFINITY,
): { tabs: NavItem[]; drawer: NavItem[] } {
  const pinned = tabs.filter((t) => t.pinned).slice(0, max);
  const free = tabs.filter((t) => !t.pinned);
  const room = Math.max(0, max - pinned.length);
  const kept = new Set([...pinned, ...free.slice(0, room)]);
  const shown = tabs.filter((t) => kept.has(t));
  const overflow = free.slice(room);
  const keys = new Set([...shown, ...overflow].map((t) => t.key));
  return { tabs: shown, drawer: [...overflow, ...drawer.filter((d) => !keys.has(d.key))] };
}
