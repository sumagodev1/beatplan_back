import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import type { EffectiveAuthz } from './authz.service.js';
import { buildNavigation, type NavItem, type NavRow, splitMobile } from './navigation.js';
import { NAV_SURFACE_ACCESS } from './permission-keys.js';

const TTL_MS = 30_000;

/** Navigation as data (PHASE4_CONTRACT §8): platform rows filtered by the caller's permissions and enabled modules. */
@Injectable()
export class NavigationService {
  private cache: { at: number; rows: (NavRow & { surface: string })[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
  ) {}

  private async rows() {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.rows;
    const rows = await this.prisma.client.navigationItem.findMany({ where: { isActive: true } });
    this.cache = { at: Date.now(), rows };
    return rows;
  }

  private async modules(tenantId: string): Promise<ReadonlySet<string>> {
    const s = await this.entitlements.snapshot(tenantId);
    return new Set(s.subscriptionActive ? enabledModules(s.entitlements) : []);
  }

  async surface(tenantId: string, authz: Pick<EffectiveAuthz, 'permissions'>, surface: string): Promise<NavItem[]> {
    const access = NAV_SURFACE_ACCESS[surface];
    if (!access || !authz.permissions.has(access)) return [];
    const [rows, modules] = await Promise.all([this.rows(), this.modules(tenantId)]);
    return buildNavigation(
      rows.filter((r) => r.surface === surface),
      authz.permissions,
      modules,
    );
  }

  async mobile(tenantId: string, authz: Pick<EffectiveAuthz, 'permissions'>) {
    const [tabs, drawer] = await Promise.all([
      this.surface(tenantId, authz, 'MOBILE_TAB'),
      this.surface(tenantId, authz, 'MOBILE_DRAWER'),
    ]);
    return splitMobile(tabs, drawer);
  }
}
