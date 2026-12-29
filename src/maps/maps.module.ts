import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { APP_CONFIG } from '../config/config.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { MapSettingsService } from './map-settings.service.js';
import { MapsController, MobileRouteSharingController, PlatformMapsController } from './maps.controller.js';
import { RoadsAdapter, roadsAdapterOf } from './roads-adapter.js';
import { RoadsService } from './roads.service.js';

/** Map keys and Google Roads (docs/generated/MAP_SETTINGS_CONTRACT.md). */
@Module({
  imports: [AttendanceModule, TrackingModule],
  controllers: [PlatformMapsController, MapsController, MobileRouteSharingController],
  providers: [
    MapSettingsService,
    RoadsService,
    { provide: RoadsAdapter, useFactory: roadsAdapterOf, inject: [APP_CONFIG] },
  ],
})
export class MapsModule {}
