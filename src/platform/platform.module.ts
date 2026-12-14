import { Module } from '@nestjs/common';
import { AppVersionsAdminService } from './app-versions.service.js';
import { MaintenanceAdminService } from './maintenance-admin.service.js';
import { PlatformAdminController } from './platform-admin.controller.js';
import { PlatformAuthController } from './platform-auth.controller.js';
import { NotConfiguredMfaVerifier, PlatformAuthService, PlatformMfaVerifier } from './platform-auth.service.js';
import { PlatformSettingsService } from './platform-settings.service.js';

@Module({
  controllers: [PlatformAuthController, PlatformAdminController],
  providers: [
    PlatformAuthService,
    PlatformSettingsService,
    AppVersionsAdminService,
    MaintenanceAdminService,
    // MFA hook (flag `platform.mfa`, off). No provider yet — see GAPS.
    { provide: PlatformMfaVerifier, useClass: NotConfiguredMfaVerifier },
  ],
})
export class PlatformModule {}
