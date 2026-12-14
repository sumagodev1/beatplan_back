import { Module } from '@nestjs/common';
import { PlatformTenantsController } from './platform-tenants.controller.js';
import { TenantConfigService } from './tenant-config.service.js';
import { TenantLifecycleService } from './tenant-lifecycle.service.js';
import { TenantOnboardingService } from './tenant-onboarding.service.js';
import { TenantsService } from './tenants.service.js';
import { TemplatesService } from './templates.service.js';

@Module({
  controllers: [PlatformTenantsController],
  providers: [TenantsService, TenantOnboardingService, TenantLifecycleService, TemplatesService, TenantConfigService],
  exports: [TenantsService, TenantLifecycleService, TenantConfigService, TenantOnboardingService],
})
export class TenantsModule {}
