import { Global, Module } from '@nestjs/common';
import { ExportsModule } from '../insights/exports/exports.module.js';
import { CustomerExportSource } from './customer-export.source.js';
import { CustomerImportHandler } from './customer-import.handler.js';
import { CustomerWriter } from './customer-writer.service.js';
import { CustomersController, MobileCustomersController } from './customers.controller.js';
import { CustomersService } from './customers.service.js';

/** Customers (PHASE7_CONTRACT §4): the shared writer is used by the admin API, the sync push and imports. */
@Global()
@Module({
  imports: [ExportsModule],
  controllers: [CustomersController, MobileCustomersController],
  providers: [CustomerWriter, CustomersService, CustomerImportHandler, CustomerExportSource],
  exports: [CustomerWriter, CustomersService, CustomerImportHandler],
})
export class CustomersModule {}
