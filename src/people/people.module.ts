import { Global, Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module.js';
import { EmployeeImportHandler } from './employee-import.handler.js';
import { EmployeesService } from './employees.service.js';
import { PeopleController } from './people.controller.js';
import { TeamsService } from './teams.service.js';
import { TransferService } from './transfer.service.js';

/** Employees, teams, employee territories, employee import (PHASE7_CONTRACT §2). */
@Global()
@Module({
  imports: [AdminModule],
  controllers: [PeopleController],
  providers: [EmployeesService, TeamsService, TransferService, EmployeeImportHandler],
  exports: [EmployeesService, TeamsService, TransferService, EmployeeImportHandler],
})
export class PeopleModule {}
