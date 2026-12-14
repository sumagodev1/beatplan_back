import { Injectable } from '@nestjs/common';
import { type BootstrapResponse, TenantPolicies } from '../contracts/bootstrap.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import { readBranding } from '../tenants/branding.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { loadPublishedWorkflow } from './workflow.js';

@Injectable()
export class BootstrapService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly entitlements: EntitlementService,
  ) {}

  async get(auth: AuthContext): Promise<BootstrapResponse> {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    const policies = TenantPolicies.safeParse(tenant.policyDefaults);
    if (!policies.success) throw new AppError('INTERNAL_ERROR', 'Organization policies are not configured');
    // Inactive subscription (expired / cancelled / missing / past end + grace) → no modules; the flag lets the phone
    // show "subscription expired" instead of "module not enabled" (Phase 3 review Da / D7).
    const snapshot = await this.entitlements.snapshot(tenant);
    const subscriptionActive = snapshot.subscriptionActive;
    const modules = subscriptionActive ? enabledModules(snapshot.entitlements) : [];

    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw new AppError('UNAUTHENTICATED', 'User not found');
      const roles = await tx.userRole.findMany({ where: { userId: user.id }, select: { roleId: true } });
      const roleRows = await tx.role.findMany({ where: { id: { in: roles.map((r) => r.roleId) }, deletedAt: null } });
      const permissions = [...new Set(roleRows.flatMap((r) => r.permissionKeys))].sort();
      const visit = await loadPublishedWorkflow(tx, 'visit');
      if (!visit) throw new AppError('INTERNAL_ERROR', 'Visit workflow is not configured');
      return {
        user: { id: user.id, name: user.name, mobile: user.mobile, employeeCode: user.employeeCode },
        tenant: {
          id: tenant.id,
          name: tenant.name,
          code: tenant.code,
          branding: readBranding(tenant.branding),
          configVersion: tenant.configVersion,
          subscriptionActive,
        },
        modules,
        permissions,
        policies: policies.data,
        workflows: { visit: visit.definition },
      };
    });
  }
}
