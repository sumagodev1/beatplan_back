import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import type { EffectiveAuthz } from './authz.service.js';
import { GatesService } from './gates.service.js';
import { buildNavigation, type NavItem, type NavRow, splitMobile } from './navigation.js';

const TTL_MS = 30_000;
type Row = NavRow & { surface: string; gateKey: string | null };

/**
 * Navigation as data (PHASE4_CONTRACT §8): platform rows filtered by the caller's permissions and enabled modules.
 * Surfaces (portal permission, item cap) and the any-of gates shared with sync are data too (review M5).
 */
@Injectable()
export class NavigationService {
  private cache: { at: number; rows: Row[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly gates: GatesService,
  ) {}

  private async rows(): Promise<Row[]> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.rows;
    const [rows, gates] = await Promise.all([
      this.prisma.client.navigationItem.findMany({ where: { isActive: true } }),
      this.gates.gates(),
    ]);
    // An item bound to a gate takes the gate's any-of set (single source with sync push / pull).
    const resolved = rows.map((r) => ({
      ...r,
      permissionKeys: r.gateKey ? [...(gates.get(r.gateKey) ?? [])] : r.permissionKeys,
    }));
    this.cache = { at: Date.now(), rows: resolved };
    return resolved;
  }

  async surface(tenantId: string, authz: Pick<EffectiveAuthz, 'permissions'>, surface: string): Promise<NavItem[]> {
    const def = await this.gates.surface(surface);
    if (!def || !authz.permissions.has(def.accessPermissionKey)) return [];
    const [rows, modules, entityRows] = await Promise.all([
      this.rows(),
      this.entitlements.enabledModules(tenantId),
      this.entityRows(tenantId, surface),
    ]);
    return buildNavigation(
      [...rows.filter((r) => r.surface === surface), ...entityRows],
      authz.permissions,
      new Set(modules),
    );
  }

  /**
   * Phase 6: one item per ACTIVE organization entity (PHASE6_CONTRACT §2 "a generic Records item per active entity"):
   * WEB_ORG under the `org.records` group (/org/records/<key>), MOBILE_DRAWER at the top level (records/<key>). Visible
   * with entity.<key>.view and module dynamic_entities, like any item.
   */
  private async entityRows(tenantId: string, surface: string): Promise<Row[]> {
    if (surface !== 'WEB_ORG' && surface !== 'MOBILE_DRAWER') return [];
    const entities = await this.prisma.withTenant(tenantId, (tx) =>
      tx.dynamicEntity.findMany({
        where: { status: 'ACTIVE' },
        select: { key: true, pluralLabels: true, icon: true },
        orderBy: { key: 'asc' },
      }),
    );
    return entities.map((e, i) => ({
      key: surface === 'WEB_ORG' ? `org-records-${e.key}` : `records-${e.key}`,
      surface,
      parentKey: surface === 'WEB_ORG' ? 'org.records' : null,
      labels: e.pluralLabels,
      icon: e.icon ?? 'Database',
      route: surface === 'WEB_ORG' ? `/org/records/${e.key}` : `records/${e.key}`,
      order: 1000 + (i + 1) * 10,
      permissionKeys: [`entity.${e.key}.view`],
      moduleKey: 'dynamic_entities',
      gateKey: null,
    }));
  }

  /** Mobile tabs (capped by the surface's max_items; extra tabs move to the top of the drawer). */
  async mobile(tenantId: string, authz: Pick<EffectiveAuthz, 'permissions'>) {
    const tabSurface = await this.gates.surface('MOBILE_TAB');
    const [tabs, drawer] = await Promise.all([
      this.surface(tenantId, authz, 'MOBILE_TAB'),
      this.surface(tenantId, authz, tabSurface?.overflowSurface ?? 'MOBILE_DRAWER'),
    ]);
    return splitMobile(tabs, drawer, tabSurface?.maxItems ?? undefined);
  }
}
