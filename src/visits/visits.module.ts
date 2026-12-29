import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { EntitiesModule } from '../entities/entities.module.js';
import { FilesModule } from '../files/files.module.js';
import { FormsModule } from '../forms/forms.module.js';
import { PlanningModule } from '../planning/planning.module.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { VisitExecutionService } from './visit-execution.service.js';
import { VisitHandoverService } from './visit-handover.service.js';
import { MobileVisitsController, VisitsAdminController } from './visits.controller.js';
import { VisitsAdminService } from './visits-admin.service.js';

/** Phase 9 module 6: visit execution rules (sync push hooks) + web reads (PHASE9_CONTRACT §6). */
@Module({
  imports: [
    ApprovalsModule,
    AttendanceModule,
    EntitiesModule,
    FilesModule,
    FormsModule,
    PlanningModule,
    TasksModule,
    TrackingModule,
  ],
  controllers: [VisitsAdminController, MobileVisitsController],
  providers: [VisitExecutionService, VisitHandoverService, VisitsAdminService],
  exports: [VisitExecutionService],
})
export class VisitsModule {}
