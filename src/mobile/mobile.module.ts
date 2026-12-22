import { Module } from '@nestjs/common';
import { EntitiesModule } from '../entities/entities.module.js';
import { FormsModule } from '../forms/forms.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';
import { BootstrapController } from './bootstrap.controller.js';
import { BootstrapService, LocationDisclosureService } from './bootstrap.service.js';
import { RecordsSyncService } from './records-sync.service.js';

@Module({
  imports: [TrackingModule, EntitiesModule, FormsModule, WorkflowsModule],
  controllers: [BootstrapController],
  providers: [BootstrapService, LocationDisclosureService, RecordsSyncService],
})
export class MobileModule {}
