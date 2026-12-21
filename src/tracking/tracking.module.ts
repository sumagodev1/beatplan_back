import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { TrackingAdminService } from './tracking-admin.service.js';
import { TrackingLive } from './tracking-live.js';
import { MobileTrackingController, TrackingAdminController } from './tracking.controller.js';
import { TrackingService } from './tracking.service.js';

/** Phase 9 module 5 (PHASE9_CONTRACT §5): GPS tracking. */
@Module({
  imports: [AttendanceModule, NotificationsModule],
  controllers: [MobileTrackingController, TrackingAdminController],
  providers: [TrackingLive, TrackingService, TrackingAdminService],
  exports: [TrackingService, TrackingAdminService],
})
export class TrackingModule {}
