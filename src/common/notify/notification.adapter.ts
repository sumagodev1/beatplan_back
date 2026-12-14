export type NotificationMessage = {
  /** Organization the message is about (null = platform message) */
  tenantId: string | null;
  channel: 'EMAIL';
  to: string;
  /** Template key, e.g. tenant.admin_invitation, subscription.renewal_reminder */
  template: string;
  subject: string;
  text: string;
  data?: Record<string, unknown>;
};

/**
 * Outbound notification channel used by the platform (org admin invitations, renewal reminders, support-access
 * notices). Dev / test: ConsoleNotificationAdapter. Production adapters (SMTP, SMS, WhatsApp, push — C.2 #45) implement
 * the same interface; see docs/GAPS.md.
 */
export abstract class NotificationAdapter {
  abstract send(message: NotificationMessage): Promise<void>;
}
