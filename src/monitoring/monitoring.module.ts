import { Global, Module } from '@nestjs/common';
import { TrackingModule } from '../tracking/tracking.module.js';
import { TeamLiveAdminController, TeamLiveMobileController } from './monitoring.controller.js';
import { TeamLiveService } from './team-live.service.js';

/** Phase 9 module 10 (PHASE9_CONTRACT §10.1): team live tree + bootstrap team block. */
@Global()
@Module({
  imports: [TrackingModule],
  controllers: [TeamLiveAdminController, TeamLiveMobileController],
  providers: [TeamLiveService],
  exports: [TeamLiveService],
})
export class MonitoringModule {}
