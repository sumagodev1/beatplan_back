export type EmailMessage = { to: string; subject: string; text: string };

/**
 * E-mail channel adapter. Dev: ConsoleEmailAdapter (config refuses it in production). An SMTP adapter (Mailpit in
 * docker-compose for dev, provider SMTP in production) implements the same interface — see docs/GAPS.md.
 */
export abstract class EmailAdapter {
  abstract send(message: EmailMessage): Promise<void>;
}
