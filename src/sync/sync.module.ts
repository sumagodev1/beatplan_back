import { Module } from '@nestjs/common';
import { DevicesModule } from '../devices/devices.module.js';
import { PrismaSyncUnitOfWork } from './prisma-sync.store.js';
import { SyncController } from './sync.controller.js';
import { SyncPullService } from './sync-pull.service.js';
import { SyncPushService } from './sync-push.service.js';
import { SyncUnitOfWork } from './sync.types.js';

@Module({
  imports: [DevicesModule],
  controllers: [SyncController],
  providers: [SyncPushService, SyncPullService, { provide: SyncUnitOfWork, useClass: PrismaSyncUnitOfWork }],
})
export class SyncModule {}
