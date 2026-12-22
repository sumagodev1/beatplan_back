import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { EntitiesModule } from '../entities/entities.module.js';
import { FilesModule } from '../files/files.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { ExpenseAdminService } from './expense-admin.service.js';
import { ExpensesAdminController, MobileExpensesController } from './expenses.controller.js';
import { ExpensesService } from './expenses.service.js';

/** Phase 9 module 8: expenses and claims (PHASE9_CONTRACT §8). */
@Module({
  imports: [ApprovalsModule, EntitiesModule, FilesModule, TrackingModule],
  controllers: [MobileExpensesController, ExpensesAdminController],
  providers: [ExpensesService, ExpenseAdminService],
  exports: [ExpensesService],
})
export class ExpensesModule {}
