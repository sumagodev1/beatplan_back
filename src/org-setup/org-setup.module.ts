import { Global, Module } from '@nestjs/common';
import { HolidayImportHandler } from './holiday-import.handler.js';
import { OrgSetupController } from './org-setup.controller.js';
import { OrgSetupService } from './org-setup.service.js';
import { OrgModulesService } from './org-modules.service.js';

/** Organization settings, calendars, shifts, weekly offs, holidays (PHASE7_CONTRACT §1). */
@Global()
@Module({
  controllers: [OrgSetupController],
  providers: [OrgSetupService, OrgModulesService, HolidayImportHandler],
  exports: [OrgSetupService, HolidayImportHandler],
})
export class OrgSetupModule {}
