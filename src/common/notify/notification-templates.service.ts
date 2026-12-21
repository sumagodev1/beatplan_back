import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';

export const DEFAULT_LOCALE = 'en';

/** Replaces `{{name}}` placeholders; unknown names are left empty. */
export function fillTemplate(text: string, vars: Record<string, string | number>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => (k in vars ? String(vars[k]) : ''));
}

/**
 * Notification texts are data (C-L6): notification_templates (key, locale) with `{{placeholder}}` variables; en / hi /
 * mr are seeded by migration. Falls back to the default locale when the organization's locale has no row.
 */
@Injectable()
export class NotificationTemplateService {
  constructor(private readonly prisma: PrismaService) {}

  async render(
    key: string,
    locale: string,
    vars: Record<string, string | number>,
  ): Promise<{ subject: string; text: string; locale: string } | null> {
    const rows = await this.prisma.client.notificationTemplate.findMany({
      where: { key, channel: 'EMAIL', locale: { in: [...new Set([locale, DEFAULT_LOCALE])] } },
    });
    const t = rows.find((r) => r.locale === locale) ?? rows.find((r) => r.locale === DEFAULT_LOCALE);
    if (!t) return null;
    return { subject: fillTemplate(t.subject, vars), text: fillTemplate(t.body, vars), locale: t.locale };
  }
}
