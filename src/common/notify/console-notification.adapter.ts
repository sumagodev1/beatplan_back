import { Injectable } from '@nestjs/common';
import { logger } from '../logging/logger.js';
import { NotificationAdapter, type NotificationMessage } from './notification.adapter.js';

/** DEVELOPMENT / TEST: writes notifications to the log and keeps the last 100 in memory (tests inspect `sent`). */
@Injectable()
export class ConsoleNotificationAdapter extends NotificationAdapter {
  readonly sent: NotificationMessage[] = [];

  send(message: NotificationMessage): Promise<void> {
    this.sent.push(message);
    if (this.sent.length > 100) this.sent.shift();
    logger.info(
      {
        tenantId: message.tenantId,
        template: message.template,
        to: message.to.replace(/^(.).*@/, '$1***@'),
        subject: message.subject,
      },
      '[dev-notification] sent',
    );
    return Promise.resolve();
  }
}
