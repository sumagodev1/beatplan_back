import { Module } from '@nestjs/common';
import { HolidayImportHandler } from '../org-setup/holiday-import.handler.js';
import { EmployeeImportHandler } from '../people/employee-import.handler.js';
import { CustomerImportHandler } from '../customers/customer-import.handler.js';
import { BeatImportHandler } from '../beats/beat-import.handler.js';
import { IMPORT_HANDLERS, type ImportHandler } from './import-handler.js';
import { ImportRunner } from './import-runner.js';
import { ImportsController } from './imports.controller.js';
import { ImportsService } from './imports.service.js';

/**
 * Shared bulk import framework (PHASE7_CONTRACT §2). Each kind's handler lives in its own module (exported, global
 * modules) and is listed in the IMPORT_HANDLERS factory below.
 */
@Module({
  controllers: [ImportsController],
  providers: [
    ImportsService,
    ImportRunner,
    {
      provide: IMPORT_HANDLERS,
      useFactory: (...handlers: ImportHandler[]) => handlers,
      inject: [HolidayImportHandler, EmployeeImportHandler, CustomerImportHandler, BeatImportHandler],
    },
  ],
  exports: [ImportsService, ImportRunner],
})
export class ImportsModule {}
