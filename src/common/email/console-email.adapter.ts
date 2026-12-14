import { Injectable } from '@nestjs/common';
import { logger } from '../logging/logger.js';
import { EmailAdapter, type EmailMessage } from './email.adapter.js';

/** DEVELOPMENT ONLY: writes e-mails to the server log and keeps the last few in memory (used by tests). */
@Injectable()
export class ConsoleEmailAdapter extends EmailAdapter {
  readonly sent: EmailMessage[] = [];

  send(message: EmailMessage): Promise<void> {
    this.sent.push(message);
    if (this.sent.length > 50) this.sent.shift();
    logger.info(
      { to: message.to.replace(/^(.).*@/, '$1***@'), subject: message.subject, devBody: message.text },
      '[dev-email] sent',
    );
    return Promise.resolve();
  }
}
