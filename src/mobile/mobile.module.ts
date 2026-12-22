import { Module } from '@nestjs/common';
import { TrackingModule } from '../tracking/tracking.module.js';
import { BootstrapController } from './bootstrap.controller.js';
import { BootstrapService, LocationDisclosureService } from './bootstrap.service.js';

@Module({
  imports: [TrackingModule],
  controllers: [BootstrapController],
  providers: [BootstrapService, LocationDisclosureService],
})
export class MobileModule {}
