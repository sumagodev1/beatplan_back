import { Module } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { DomainVerifier, domainVerifierFor } from './domain-verifier.js';
import { PlatformSettingsController } from './platform-settings.controller.js';
import { PlatformTenantsController } from './platform-tenants.controller.js';
import { PlatformTenantViewsService } from './platform-tenant-views.service.js';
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
    PlatformTenantViewsService,
    {
      provide: DomainVerifier,
      useFactory: (config: AppConfig) => domainVerifierFor(config),
      inject: [APP_CONFIG],
    },
  ],
  exports: [TenantsService, TenantLifecycleService, TenantOnboardingService, TemplatesService],
})
export class TenantsModule {}
