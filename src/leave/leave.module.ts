import { Module } from '@nestjs/common';
import { ApprovalsModule } from '../approvals/approvals.module.js';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { LeaveAdminService } from './leave-admin.service.js';
import { LeaveLedger } from './leave-ledger.js';
import { LeaveAdminController, MobileLeaveController, MyLeaveController } from './leave.controller.js';
import { LeaveService } from './leave.service.js';

/** Phase 9 module 4 (PHASE9_CONTRACT §4): leave requests, balances + ledger, accrual, absence triggers. */
@Module({
  imports: [ApprovalsModule, AttendanceModule],
  controllers: [MobileLeaveController, MyLeaveController, LeaveAdminController],
  providers: [LeaveLedger, LeaveService, LeaveAdminService],
  exports: [LeaveService, LeaveLedger],
})
export class LeaveModule {}
