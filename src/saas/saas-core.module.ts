import { Global, Module } from '@nestjs/common';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { EntitlementSyncService } from './entitlement-sync.service.js';
import { EntitlementService } from './entitlement.service.js';

/**
 * Entitlement engine + tenant configuration versioning, used by the guard chain (EntitlementGuard), the platform
 * services and the tenant modules (quotas on user creation, bootstrap modules).
 */
@Global()
@Module({
  providers: [EntitlementService, EntitlementSyncService, TenantConfigService],
  exports: [EntitlementService, EntitlementSyncService, TenantConfigService],
})
export class SaasCoreModule {}
