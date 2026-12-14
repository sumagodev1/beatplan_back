import { Module } from '@nestjs/common';
import { AdminSupportController } from './admin-support.controller.js';
import { PlatformLogsService } from './platform-logs.service.js';
import { PlatformSupportController } from './platform-support.controller.js';
import { SupportAccessService } from './support-access.service.js';

/** Support access (platform + Org Admin sides), platform audit log and security events. */
@Module({
  controllers: [PlatformSupportController, AdminSupportController],
  providers: [SupportAccessService, PlatformLogsService],
})
export class SupportModule {}
