import { Injectable } from '@nestjs/common';
import type { PermissionCatalogueResponse } from '../contracts/rbac.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { isTenantPermission, PermissionCatalogueService, unavailableReason } from './catalogue.service.js';

/** GET /admin/permissions — the catalogue grouped, with selectability for the caller's organization (F.6). */
@Injectable()
export class PermissionsService {
  constructor(
    private readonly catalogue: PermissionCatalogueService,
    private readonly entitlements: EntitlementService,
  ) {}

  /**
   * Modules of the organization's subscription (empty while it is inactive). The organization's own module switches
   * (P7-B2) do not change what a role may hold: a switched-off module's permissions stay selectable and simply grant
   * nothing until it is on again.
   */
  async modules(tenantId: string): Promise<ReadonlySet<string>> {
    return new Set(await this.entitlements.subscriptionModules(tenantId));
  }

  async list(tenantId: string): Promise<PermissionCatalogueResponse> {
    const [cat, modules] = await Promise.all([this.catalogue.load(tenantId), this.modules(tenantId)]);
    const groups = cat.groups
      .map((g) => ({
        key: g.key,
        labels: g.labels,
        sortOrder: g.sortOrder,
        permissions: cat.entries
          .filter((e) => e.groupKey === g.key && isTenantPermission(e))
          .map((e) => {
            const reason = unavailableReason(e, modules);
            return {
              key: e.key,
              labels: e.labels,
              descriptionLabels: e.descriptionLabels,
              channel: e.channel,
              sensitive: e.sensitive,
              moduleKey: e.moduleKey,
              selectable: reason === null,
              unavailableReason: reason,
            };
          }),
      }))
      .filter((g) => g.permissions.length > 0);
    return { catalogueVersion: cat.version, groups };
  }
}
