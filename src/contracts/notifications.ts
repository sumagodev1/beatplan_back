import { z } from 'zod';
import { IsoDateTime, LanguageLabels } from './common.js';

/** PHASE9_CONTRACT §2 / §11.2 — notifications engine. */
export const NOTIFY_CHANNELS = ['IN_APP', 'PUSH', 'EMAIL', 'SMS', 'WHATSAPP'] as const;
export const NotifyChannel = z.enum(NOTIFY_CHANNELS).meta({ id: 'NotifyChannel' });
export const DELIVERY_STATUSES = ['QUEUED', 'DEFERRED', 'SENT', 'DELIVERED', 'FAILED', 'SUPPRESSED', 'DEAD'] as const;
export const SUPPRESSED_REASONS = [
  'PREFERENCE',
  'DEDUPE',
  'EVENT_DISABLED',
  'CHANNEL_DISABLED',
  'NO_TOKEN',
  'NO_ADDRESS',
  /** simulator H1: the event was older than policy notification.staleAfterHours when drained (in-app only) */
  'SKIPPED_STALE',
] as const;
const Uuid = z.uuid();

export const NotificationLink = z
  .object({ route: z.string(), params: z.record(z.string(), z.string()) })
  .meta({ id: 'NotificationLink' });

export const NotificationItem = z
  .object({
    id: Uuid,
    eventCode: z.string(),
    eventLabels: LanguageLabels,
    templateKey: z.string(),
    title: z.string(),
    body: z.string(),
    /**
     * Simulator re-test: the title / body in every organization language (title / body = the person's language when
     * it was sent); clients show `titleLabels[current language] ?? title`. Older rows: {}.
     */
    titleLabels: LanguageLabels,
    bodyLabels: LanguageLabels,
    link: NotificationLink.nullable(),
    urgent: z.boolean(),
    mandatory: z.boolean(),
    readAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'NotificationItem' });
export type NotificationItem = z.infer<typeof NotificationItem>;

export const NotificationListQuery = z.object({
  status: z.enum(['unread', 'all']).default('all'),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const NotificationCount = z.object({ unread: z.number().int() }).meta({ id: 'NotificationCount' });
export const NotificationReadRequest = z
  .object({ ids: z.array(Uuid).min(1).max(500).optional(), all: z.literal(true).optional() })
  .strict()
  .refine((x) => !!x.ids !== !!x.all, { message: 'Give ids or all (not both)' })
  .meta({ id: 'NotificationReadRequest' });
export const NotificationReadResult = z.object({ updated: z.number().int() }).meta({ id: 'NotificationReadResult' });

export const NotificationPreferences = z
  .object({
    version: z.number().int(),
    quietHours: z.object({ start: z.string().nullable(), end: z.string().nullable(), editable: z.boolean() }),
    events: z.array(
      z.object({
        eventCode: z.string(),
        labels: LanguageLabels,
        mandatory: z.boolean(),
        channels: z.array(
          z.object({ channel: NotifyChannel, available: z.boolean(), enabled: z.boolean(), locked: z.boolean() }),
        ),
      }),
    ),
  })
  .meta({ id: 'NotificationPreferences' });
export const NotificationPreferencesUpdate = z
  .object({
    version: z.number().int().min(1),
    events: z
      .array(z.object({ eventCode: z.string().min(1).max(64), channel: NotifyChannel, enabled: z.boolean() }).strict())
      .max(500),
  })
  .strict()
  .meta({ id: 'NotificationPreferencesUpdate' });

export const MePreferencesUpdate = z
  .object({
    language: z
      .string()
      .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
      .nullable(),
  })
  .strict()
  .meta({ id: 'MePreferencesUpdate' });
export const MePreferences = z
  .object({
    language: z.string().nullable(),
    /** Languages the organization offers; PATCH accepts these, null, and the one already stored */
    languages: z.array(z.string()),
    defaultLanguage: z.string(),
  })
  .meta({ id: 'MePreferences' });

export const PushTokenRequest = z
  .object({ provider: z.enum(['FCM', 'APNS', 'EXPO', 'MOCK']), token: z.string().trim().min(8).max(4096) })
  .strict()
  .meta({ id: 'PushTokenRequest' });
export const PushTokenResult = z.object({ id: Uuid }).meta({ id: 'PushTokenResult' });

// ── administration ──
export const NotificationEventRow = z
  .object({
    eventCode: z.string(),
    labels: LanguageLabels,
    enabled: z.boolean(),
    urgent: z.boolean(),
    mandatory: z.boolean(),
    platformMandatory: z.boolean(),
    defaultChannels: z.array(NotifyChannel),
    templateKeys: z.array(z.string()),
    version: z.number().int(),
  })
  .meta({ id: 'NotificationEventRow' });
export const NotificationEventUpdate = z
  .object({
    version: z.number().int().min(1),
    enabled: z.boolean().optional(),
    urgent: z.boolean().optional(),
    defaultChannels: z.array(NotifyChannel).max(5).optional(),
  })
  .strict()
  .meta({ id: 'NotificationEventUpdate' });

export const NotificationTemplateQuery = z.object({
  templateKey: z.string().max(80).optional(),
  eventCode: z.string().max(64).optional(),
  channel: NotifyChannel.optional(),
  locale: z.string().max(8).optional(),
});
export const NotificationTemplateRow = z
  .object({
    templateKey: z.string(),
    eventCode: z.string(),
    channel: NotifyChannel,
    locale: z.string(),
    subject: z.string(),
    body: z.string(),
    source: z.enum(['PLATFORM', 'TENANT']),
    variables: z.array(z.string()),
    pushVariables: z.array(z.string()),
    version: z.number().int().nullable(),
  })
  .meta({ id: 'NotificationTemplateRow' });
export const NotificationTemplateUpdate = z
  .object({
    version: z.number().int().min(1).optional(),
    subject: z.string().max(300).optional(),
    body: z.string().trim().min(1).max(4000),
  })
  .strict()
  .meta({ id: 'NotificationTemplateUpdate' });
export const NotificationTemplatePreviewRequest = z
  .object({
    data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    /**
     * Web ask (§11.12): preview an unsaved draft — same variable allow-list as saving (400 UNKNOWN_VARIABLE /
     * PUSH_VARIABLE_NOT_ALLOWED); rendered in one pass (values are never re-rendered). Omitted = the stored text.
     */
    subject: z.string().max(300).optional(),
    body: z.string().max(4000).optional(),
  })
  .strict()
  .meta({ id: 'NotificationTemplatePreviewRequest' });
export const NotificationTemplatePreview = z
  .object({ subject: z.string(), body: z.string() })
  .meta({ id: 'NotificationTemplatePreview' });

export const NotificationChannelRow = z
  .object({
    channel: NotifyChannel,
    provider: z.string(),
    enabled: z.boolean(),
    configured: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'NotificationChannelRow' });
export const NotificationChannelUpdate = z
  .object({ enabled: z.boolean(), version: z.number().int().min(1).optional() })
  .strict()
  .meta({ id: 'NotificationChannelUpdate' });

export const DeliveryQuery = z.object({
  status: z.enum(DELIVERY_STATUSES).optional(),
  channel: NotifyChannel.optional(),
  eventCode: z.string().max(64).optional(),
  userId: Uuid.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
export const DeliveryRow = z
  .object({
    id: Uuid,
    notificationId: Uuid,
    userId: Uuid,
    userName: z.string().nullable(),
    templateKey: z.string(),
    eventCode: z.string(),
    channel: NotifyChannel,
    provider: z.string().nullable(),
    recipientMasked: z.string().nullable(),
    status: z.enum(DELIVERY_STATUSES),
    suppressedReason: z.enum(SUPPRESSED_REASONS).nullable(),
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    nextAttemptAt: z.string().nullable(),
    createdAt: z.string(),
    sentAt: z.string().nullable(),
  })
  .meta({ id: 'DeliveryRow' });
export const NotificationTestRequest = z
  .object({ eventCode: z.string().min(1).max(64), channel: NotifyChannel })
  .strict()
  .meta({ id: 'NotificationTestRequest' });
export const NotificationTestResult = z
  .object({ notificationId: Uuid, deliveries: z.array(z.object({ channel: NotifyChannel, status: z.string() })) })
  .meta({ id: 'NotificationTestResult' });

/** Body of an outbox `notification.requested` row (Phase 9 producers). */
export type NotificationRequest = {
  templateKey: string;
  recipients: string[] | { audience: 'ALL' | 'ADMINS' };
  data?: Record<string, unknown>;
  dedupeKey?: string;
  link?: { route: string; params: Record<string, string> };
  eventCode?: string;
};
