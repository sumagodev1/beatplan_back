import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { AttendanceAdminService } from './attendance-admin.service.js';
import { AttendanceContext } from './attendance-context.js';
import { AttendanceCorrectionsService } from './attendance-corrections.service.js';
import {
  AttendanceAdminController,
  MobileAttendanceController,
  MyAttendanceController,
} from './attendance.controller.js';
import { AttendanceService } from './attendance.service.js';
import { DayCloseService } from './day-close.service.js';

/** Phase 9 module 3 (PHASE9_CONTRACT §3): attendance days, events, status, corrections, register. */
@Module({
  imports: [ApprovalsModule],
  controllers: [MobileAttendanceController, AttendanceAdminController, MyAttendanceController],
  providers: [
    AttendanceContext,
    AttendanceService,
    DayCloseService,
    AttendanceCorrectionsService,
    AttendanceAdminService,
  ],
  exports: [AttendanceContext, AttendanceService, AttendanceCorrectionsService],
})
export class AttendanceModule {}
