import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { EntitiesModule } from '../entities/entities.module.js';
import { FilesModule } from '../files/files.module.js';
import { PlanningModule } from '../planning/planning.module.js';
import { MobileTasksController, TasksController } from './tasks.controller.js';
import { TasksService } from './tasks.service.js';

/** Phase 9 module 7: tasks (PHASE9_CONTRACT §7). */
@Module({
  imports: [ApprovalsModule, EntitiesModule, FilesModule, PlanningModule],
  controllers: [TasksController, MobileTasksController],
  providers: [TasksService],
  exports: [TasksService],
})
export class TasksModule {}
