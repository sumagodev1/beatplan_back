import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ChannelRegistry } from './channel-registry.js';
import { ConsoleEmailChannel, MockPushAdapter, MockSmsAdapter, MockWhatsAppAdapter } from './channels.js';
import { ApnsPushAdapter, ExpoPushAdapter, FcmPushAdapter, PushRouter } from './push/push-adapters.js';
import { PushHints } from './push/push-hints.js';
import { PushReceipts } from './push/push-receipts.js';
import { NotificationPipeline } from './notification-pipeline.js';
import { MeNotificationsController, NotificationsAdminController } from './notifications.controller.js';
import { NotificationsGateway } from './notifications.gateway.js';
import { NotificationsService } from './notifications.service.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';
import { PlatformNotifier } from './platform-notifier.js';

/**
 * PHASE9_CONTRACT §2 — notifications engine: catalogue + templates, pipeline (preferences, quiet hours, dedupe),
 * in-app inbox, deliveries with retries, mock channel adapters (real providers = owner keys, GAPS), outbox
 * dispatcher, Socket.IO gateway at /ws.
 */
@Global()
@Module({
  imports: [AuthModule],
  controllers: [MeNotificationsController, NotificationsAdminController],
  providers: [
    MockPushAdapter,
    ExpoPushAdapter,
    FcmPushAdapter,
    ApnsPushAdapter,
    PushRouter,
    PushHints,
    PushReceipts,
    MockSmsAdapter,
    MockWhatsAppAdapter,
    ConsoleEmailChannel,
    ChannelRegistry,
    NotificationPipeline,
    NotificationsGateway,
    NotificationsService,
    OutboxDispatcher,
    PlatformNotifier,
  ],
  exports: [
    PlatformNotifier,
    NotificationPipeline,
    NotificationsGateway,
    NotificationsService,
    OutboxDispatcher,
    ChannelRegistry,
    MockPushAdapter,
    PushRouter,
    PushHints,
  ],
})
export class NotificationsModule {}
