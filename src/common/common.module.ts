import { Global, Module } from '@nestjs/common';
import { AuditService } from './audit/audit.service.js';
import { ConsoleEmailAdapter } from './email/console-email.adapter.js';
import { EmailAdapter } from './email/email.adapter.js';
import { OutboxService } from './outbox/outbox.service.js';

@Global()
@Module({
  providers: [
    AuditService,
    OutboxService,
    // Only the console adapter exists today; config validation forbids it in production (see GAPS).
    { provide: EmailAdapter, useClass: ConsoleEmailAdapter },
  ],
  exports: [AuditService, OutboxService, EmailAdapter],
})
export class CommonModule {}
