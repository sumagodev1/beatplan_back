import { Module } from '@nestjs/common';
import { DomainVerifier, MockDomainVerifier } from './domain-verifier.js';
import { PlatformSettingsController } from './platform-settings.controller.js';
import { PlatformTenantsController } from './platform-tenants.controller.js';
import { TenantSettingsService } from './tenant-settings.service.js';
import { TenantLifecycleService } from './tenant-lifecycle.service.js';
import { TenantOnboardingService } from './tenant-onboarding.service.js';
import { TenantsService } from './tenants.service.js';
import { TemplatesService } from './templates.service.js';

@Module({
  controllers: [PlatformTenantsController, PlatformSettingsController],
  providers: [
    TenantsService,
    TenantOnboardingService,
    TenantLifecycleService,
    TemplatesService,
    TenantSettingsService,
    { provide: DomainVerifier, useClass: MockDomainVerifier },
  ],
  exports: [TenantsService, TenantLifecycleService, TenantOnboardingService, TemplatesService],
})
export class TenantsModule {}
