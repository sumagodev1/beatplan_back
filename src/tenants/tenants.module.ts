import { Module } from '@nestjs/common';
import { PlatformTenantsController } from './platform-tenants.controller.js';
import { TenantLifecycleService } from './tenant-lifecycle.service.js';
import { TenantOnboardingService } from './tenant-onboarding.service.js';
import { TenantsService } from './tenants.service.js';
import { TemplatesService } from './templates.service.js';

@Module({
  controllers: [PlatformTenantsController],
  providers: [TenantsService, TenantOnboardingService, TenantLifecycleService, TemplatesService],
  exports: [TenantsService, TenantLifecycleService, TenantOnboardingService, TemplatesService],
})
export class TenantsModule {}
