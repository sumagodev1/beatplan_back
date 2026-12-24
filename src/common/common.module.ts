import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit/audit.service.js';
import { ClientRequests } from './idempotency/client-requests.js';
import { ConsoleEmailAdapter } from './email/console-email.adapter.js';
import { EmailAdapter } from './email/email.adapter.js';
import { ConsoleNotificationAdapter } from './notify/console-notification.adapter.js';
import { NotificationAdapter } from './notify/notification.adapter.js';
import { UserLifecycleHooks } from './lifecycle/user-lifecycle.js';
import { OutboxService } from './outbox/outbox.service.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PlatformExportService } from '../platform/platform-export.service.js';

@Global()
@Module({
  providers: [
    AuditService,
    ClientRequests,
    OutboxService,
    // Only the console adapter exists today; config validation forbids it in production (see GAPS).
    { provide: EmailAdapter, useClass: ConsoleEmailAdapter },
    // Mock notification channel (invitations, renewal reminders, support-access notices) — see GAPS.
    { provide: NotificationAdapter, useClass: ConsoleNotificationAdapter },
    PlatformAuditService,
    PlatformExportService,
    UserLifecycleHooks,
  ],
  exports: [
    AuditService,
    ClientRequests,
    OutboxService,
    EmailAdapter,
    NotificationAdapter,
    PlatformAuditService,
    PlatformExportService,
    UserLifecycleHooks,
  ],
})
export class CommonModule {}
