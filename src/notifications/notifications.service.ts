import { ORG_SETTINGS_DEFAULTS } from '../org-setup/org-defaults.js';
import { Inject, Injectable } from '@nestjs/common';
import { maskSecrets } from './channels.js';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { sha256Hex, type SecretBox } from '../common/crypto/secret-box.js';
import { AppError } from '../common/errors/app-error.js';

const notFound = (what: string) => new AppError('NOT_FOUND', `${what} not found`);
const stale = (what: string) =>
  new AppError('CONFLICT', `The ${what} was changed by someone else. Reload and try again.`, {
    reason: 'VERSION_CONFLICT',
  });
import { paged, Paginated } from '../common/http/envelope.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type {
  DeliveryQuery,
  NotificationChannelUpdate,
  NotificationEventUpdate,
  NotificationItem,
  NotificationListQuery,
  NotificationPreferencesUpdate,
  NotificationReadRequest,
  NotificationTemplateQuery,
  NotificationTemplateUpdate,
  PushTokenRequest,
} from '../contracts/notifications.js';
import { NOTIFY_CHANNELS } from '../contracts/notifications.js';
import { type Notification, Prisma } from '../generated/prisma/client.js';
import { ScopeService } from '../rbac/scope.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { PolicyService } from '../policy/policy.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { CATALOGUE_BY_KEY, NOTIFICATION_CATALOGUE, renderText, textVariables } from './catalogue.js';
import { ChannelRegistry } from './channel-registry.js';
import { channelSwitches, eventMetas, NotificationPipeline, pushBox } from './notification-pipeline.js';
import { NotificationsGateway } from './notifications.gateway.js';

type In<T extends z.ZodType> = z.infer<T>;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const invalid = (details: { path: string; code: string; params?: Record<string, unknown> }[], msg = 'Invalid input') =>
  new AppError('VALIDATION_FAILED', msg, details);

/** Cursor = `<createdAt ISO>|<id>` (newest first). */
const encodeCursor = (d: Date, id: string) => Buffer.from(`${d.toISOString()}|${id}`).toString('base64url');
function decodeCursor(c: string | undefined): { at: Date; id: string } | null {
  if (!c) return null;
  const [at, id] = Buffer.from(c, 'base64url').toString().split('|');
  const d = new Date(at ?? '');
  if (Number.isNaN(d.getTime()) || !id || !/^[0-9a-f-]{36}$/i.test(id))
    throw invalid([{ path: 'cursor', code: 'INVALID' }]);
  return { at: d, id };
}

/** PHASE9_CONTRACT §2 — own inbox, preferences, push tokens and the administration of events / templates / channels. */
@Injectable()
export class NotificationsService {
  private readonly box: SecretBox;
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly pipeline: NotificationPipeline,
    private readonly channels: ChannelRegistry,
    private readonly gateway: NotificationsGateway,
    private readonly policy: PolicyService,
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly scope: ScopeService,
  ) {
    this.box = pushBox(config);
  }

  // ───────────────────────────── inbox ─────────────────────────────

  async list(auth: AuthContext, q: In<typeof NotificationListQuery>) {
    const cur = decodeCursor(q.cursor);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.notification.findMany({
        where: {
          userId: auth.userId,
          ...(q.status === 'unread' ? { readAt: null } : {}),
          ...(cur ? { OR: [{ createdAt: { lt: cur.at } }, { createdAt: cur.at, id: { lt: cur.id } }] } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit + 1,
      });
      const metas = await eventMetas(tx);
      const items: NotificationItem[] = rows.slice(0, q.limit).map((n) => this.item(n, metas));
      const more = rows.length > q.limit;
      const last = items.at(-1);
      return new Paginated(items, more && last ? encodeCursor(new Date(last.createdAt), last.id) : null, more);
    });
  }

  /**
   * Phase 10 (§7.5): the phone opens a push / deep link → the notification (own only; another person's or unknown →
   * 404, never 403) and marks it read (idempotent: an already read one keeps its first readAt).
   */
  async openOne(auth: AuthContext, id: string): Promise<NotificationItem> {
    const now = new Date();
    const { item, changed } = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const n = await tx.notification.findFirst({ where: { id, userId: auth.userId } });
      if (!n) throw new AppError('NOT_FOUND', 'Notification not found');
      const done = n.readAt ? n : await tx.notification.update({ where: { id }, data: { readAt: now } });
      return { item: this.item(done, await eventMetas(tx)), changed: !n.readAt };
    });
    if (changed && this.gateway.hasListeners(auth.tenantId, auth.userId))
      this.gateway.emitTo(auth.tenantId, auth.userId, 'notification.count', {
        unread: await this.gateway.unread(auth.tenantId, auth.userId),
      });
    return item;
  }

  private item(n: Notification, metas: Awaited<ReturnType<typeof eventMetas>>): NotificationItem {
    return {
      id: n.id,
      eventCode: n.eventCode,
      eventLabels: metas.get(n.eventCode)?.labels ?? { en: n.eventCode },
      templateKey: n.templateKey,
      title: n.title,
      body: n.body,
      titleLabels: (n.titleLabels as NotificationItem['titleLabels']) ?? {},
      bodyLabels: (n.bodyLabels as NotificationItem['bodyLabels']) ?? {},
      link: (n.link as NotificationItem['link']) ?? null,
      urgent: n.urgent,
      mandatory: n.mandatory,
      readAt: iso(n.readAt),
      createdAt: n.createdAt.toISOString(),
    };
  }

  async count(auth: AuthContext) {
    return { unread: await this.gateway.unread(auth.tenantId, auth.userId) };
  }

  async markRead(auth: AuthContext, input: In<typeof NotificationReadRequest>) {
    const now = new Date();
    const r = await this.prisma.withTenant(auth.tenantId, (tx) =>
      tx.notification.updateMany({
        where: { userId: auth.userId, readAt: null, ...(input.ids ? { id: { in: input.ids } } : {}) },
        data: { readAt: now },
      }),
    );
    if (r.count && this.gateway.hasListeners(auth.tenantId, auth.userId))
      this.gateway.emitTo(auth.tenantId, auth.userId, 'notification.count', {
        unread: await this.gateway.unread(auth.tenantId, auth.userId),
      });
    return { updated: r.count };
  }

  // ───────────────────────────── preferences ─────────────────────────────

  async preferences(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.preferencesIn(tx, auth));
  }

  private async preferencesIn(tx: Tx, auth: AuthContext) {
    const [user, metas, switches, prefs, eff, fields] = await Promise.all([
      tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { notificationPrefsVersion: true } }),
      eventMetas(tx),
      channelSwitches(tx),
      tx.notificationPreference.findMany({ where: { userId: auth.userId } }),
      this.policy.effectiveFor(tx, auth.tenantId, auth.userId),
      this.policy.fields(),
    ]);
    const n = ((eff.effective as Record<string, Record<string, unknown>>).notification ?? {}) as Record<string, string>;
    const qf = fields.find((f) => f.path === 'notification.quietHoursStart');
    const pref = new Map(prefs.map((p) => [`${p.eventCode}|${p.channel}`, p.enabled]));
    const events = [...metas.values()]
      .filter((m) => m.enabled)
      .map((m) => ({
        eventCode: m.code,
        labels: m.labels,
        mandatory: m.mandatory,
        channels: NOTIFY_CHANNELS.map((ch) => {
          const available = !!switches[ch] && (ch === 'IN_APP' || !!this.channels.get(ch)?.configured);
          const locked = ch === 'IN_APP' || (m.mandatory && (ch === 'PUSH' || ch === 'EMAIL'));
          const own = pref.get(`${m.code}|${ch}`);
          return {
            channel: ch,
            available,
            enabled: available && (locked ? true : (own ?? m.defaultChannels.includes(ch))),
            locked,
          };
        }),
      }));
    return {
      version: user.notificationPrefsVersion,
      quietHours: { start: n.quietHoursStart ?? null, end: n.quietHoursEnd ?? null, editable: !qf?.orgOnly },
      events,
    };
  }

  async putPreferences(auth: AuthContext, input: In<typeof NotificationPreferencesUpdate>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const metas = await eventMetas(tx);
      for (const e of input.events) {
        const m = metas.get(e.eventCode);
        if (!m) throw invalid([{ path: 'events.eventCode', code: 'UNKNOWN', params: { eventCode: e.eventCode } }]);
        if (e.channel === 'IN_APP' && !e.enabled)
          throw new AppError('CONFLICT', 'In-app notifications cannot be switched off', {
            reason: 'MANDATORY_EVENT',
            eventCode: e.eventCode,
          });
        if (m.mandatory && !e.enabled && (e.channel === 'PUSH' || e.channel === 'EMAIL'))
          throw new AppError('CONFLICT', 'This notification is mandatory', {
            reason: 'MANDATORY_EVENT',
            eventCode: e.eventCode,
          });
      }
      const n = await tx.user.updateMany({
        where: { id: auth.userId, notificationPrefsVersion: input.version },
        data: { notificationPrefsVersion: { increment: 1 } },
      });
      if (!n.count) throw stale('preferences');
      for (const e of input.events)
        await tx.notificationPreference.upsert({
          where: {
            tenantId_userId_eventCode_channel: {
              tenantId: auth.tenantId,
              userId: auth.userId,
              eventCode: e.eventCode,
              channel: e.channel,
            },
          },
          create: {
            tenantId: auth.tenantId,
            userId: auth.userId,
            eventCode: e.eventCode,
            channel: e.channel,
            enabled: e.enabled,
          },
          update: { enabled: e.enabled, updatedAt: new Date() },
        });
      return this.preferencesIn(tx, auth);
    });
  }

  private async languagesOf(tx: Tx, tenantId: string) {
    const s = await tx.orgSettings.findUnique({
      where: { tenantId },
      select: { languages: true, defaultLanguage: true },
    });
    return {
      languages: s?.languages ?? [...ORG_SETTINGS_DEFAULTS.languages],
      defaultLanguage: s?.defaultLanguage ?? ORG_SETTINGS_DEFAULTS.defaultLanguage,
    };
  }
  async myLanguage(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => ({
      language: (await tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { language: true } })).language,
      ...(await this.languagesOf(tx, auth.tenantId)),
    }));
  }
  async setLanguage(auth: AuthContext, language: string | null) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const offered = await this.languagesOf(tx, auth.tenantId);
      if (language !== null && !offered.languages.includes(language)) {
        // a stored language the organization offers no longer may be sent back unchanged
        const u = await tx.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { language: true } });
        if (u.language !== language)
          throw invalid([{ path: 'language', code: 'NOT_IN_LANGUAGES', params: { languages: offered.languages } }]);
      }
      const u = await tx.user.update({ where: { id: auth.userId }, data: { language }, select: { language: true } });
      return { language: u.language, ...offered };
    });
  }

  // ───────────────────────────── push tokens ─────────────────────────────

  /** Idempotent per token (hash): re-registering moves it to the caller / device and revives it. */
  async registerPushToken(auth: AuthContext, deviceId: string | null, input: In<typeof PushTokenRequest>) {
    return this.prisma.withTenant(auth.tenantId, (tx) =>
      this.upsertPushToken(tx, auth.tenantId, auth.userId, deviceId, input.provider, input.token),
    );
  }

  async upsertPushToken(
    tx: Tx,
    tenantId: string,
    userId: string,
    deviceId: string | null,
    provider: string,
    token: string,
  ) {
    const hash = sha256Hex(token);
    const now = new Date();
    const t = await tx.pushToken.upsert({
      where: { tenantId_tokenHash: { tenantId, tokenHash: hash } },
      create: { tenantId, userId, deviceId, provider, tokenHash: hash, tokenEnc: this.box.seal(token) },
      update: { userId, deviceId, provider, lastSeenAt: now, invalidatedAt: null },
      select: { id: true },
    });
    // one live token per device
    if (deviceId)
      await tx.pushToken.updateMany({
        where: { deviceId, id: { not: t.id }, invalidatedAt: null },
        data: { invalidatedAt: now },
      });
    return { id: t.id };
  }

  async deletePushToken(auth: AuthContext, id: string) {
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const n = await tx.pushToken.updateMany({
        where: { id, userId: auth.userId, invalidatedAt: null },
        data: { invalidatedAt: new Date() },
      });
      if (!n.count) throw notFound('Push token');
    });
    return { id };
  }

  // ───────────────────────────── administration ─────────────────────────────

  async events(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const metas = await eventMetas(tx);
      return [...metas.values()].map((m) => ({
        eventCode: m.code,
        labels: m.labels,
        enabled: m.enabled,
        urgent: m.urgent,
        mandatory: m.mandatory,
        platformMandatory: m.mandatory,
        defaultChannels: m.defaultChannels.filter((c): c is (typeof NOTIFY_CHANNELS)[number] =>
          (NOTIFY_CHANNELS as readonly string[]).includes(c),
        ),
        templateKeys: NOTIFICATION_CATALOGUE.filter((c) => c.event === m.code).map((c) => c.key),
        version: m.version,
      }));
    });
  }

  async patchEvent(auth: AuthContext, code: string, input: In<typeof NotificationEventUpdate>) {
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; metadata: Record<string, unknown>; version: number }[]>`
        SELECT v.id::text, v.metadata, v.version FROM master_values v
          JOIN master_lists l ON l.id = v.list_id AND l.key = 'notification_event' AND l.deleted_at IS NULL
         WHERE v.code = ${code} AND v.deleted_at IS NULL FOR UPDATE OF v`;
      if (!row) throw notFound('Notification event');
      if (row.version !== input.version) throw stale('event');
      if (row.metadata.mandatory === true && input.enabled === false)
        throw new AppError('CONFLICT', 'A mandatory event cannot be disabled', {
          reason: 'MANDATORY_EVENT',
          eventCode: code,
        });
      const next = {
        ...row.metadata,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.urgent !== undefined ? { urgent: input.urgent } : {}),
        ...(input.defaultChannels ? { defaultChannels: [...new Set(['IN_APP', ...input.defaultChannels])] } : {}),
      };
      await tx.$executeRaw`UPDATE master_values SET metadata = ${JSON.stringify(next)}::jsonb, version = version + 1,
                             updated_at = now() WHERE id = ${row.id}::uuid`;
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'notification.event_updated',
        entity: 'notification_event',
        entityId: row.id,
        before: row.metadata,
        after: next,
      });
    });
    return (await this.events(auth)).find((e) => e.eventCode === code)!;
  }

  async templates(auth: AuthContext, q: In<typeof NotificationTemplateQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const keys = NOTIFICATION_CATALOGUE.filter(
        (c) => (!q.templateKey || c.key === q.templateKey) && (!q.eventCode || c.event === q.eventCode),
      );
      const keySet = keys.map((k) => k.key);
      const [platform, tenant] = await Promise.all([
        tx.notificationTemplate.findMany({ where: { key: { in: keySet } } }),
        tx.tenantNotificationTemplate.findMany({ where: { templateKey: { in: keySet } } }),
      ]);
      const out = [];
      for (const c of keys)
        for (const ch of NOTIFY_CHANNELS) {
          if (q.channel && q.channel !== ch) continue;
          for (const locale of ['en', 'hi', 'mr']) {
            if (q.locale && q.locale !== locale) continue;
            const t = tenant.find((x) => x.templateKey === c.key && x.channel === ch && x.locale === locale);
            const p =
              platform.find((x) => x.key === c.key && x.channel === ch && x.locale === locale) ??
              platform.find((x) => x.key === c.key && x.channel === 'IN_APP' && x.locale === locale);
            if (!t && !p) continue;
            out.push({
              templateKey: c.key,
              eventCode: c.event,
              channel: ch,
              locale,
              subject: t?.subject ?? p!.subject,
              body: t?.body ?? p!.body,
              source: t ? ('TENANT' as const) : ('PLATFORM' as const),
              variables: c.variables,
              pushVariables: c.pushVariables,
              version: t?.version ?? null,
            });
          }
        }
      return out;
    });
  }

  private checkText(key: string, channel: string, subject: string, body: string) {
    const c = CATALOGUE_BY_KEY.get(key);
    if (!c) throw notFound('Template');
    const allowed = new Set(channel === 'PUSH' ? c.pushVariables : c.variables);
    const known = new Set(c.variables);
    for (const v of [...textVariables(subject), ...textVariables(body)]) {
      if (!known.has(v)) throw invalid([{ path: 'body', code: 'UNKNOWN_VARIABLE', params: { variable: v } }]);
      if (!allowed.has(v))
        throw invalid([{ path: 'body', code: 'PUSH_VARIABLE_NOT_ALLOWED', params: { variable: v } }]);
    }
    return c;
  }

  async putTemplate(
    auth: AuthContext,
    key: string,
    channel: string,
    locale: string,
    input: In<typeof NotificationTemplateUpdate>,
  ) {
    if (!(NOTIFY_CHANNELS as readonly string[]).includes(channel)) throw notFound('Channel');
    if (!['en', 'hi', 'mr'].includes(locale)) throw notFound('Locale');
    this.checkText(key, channel, input.subject ?? '', input.body);
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const cur = await tx.tenantNotificationTemplate.findUnique({
        where: { tenantId_templateKey_channel_locale: { tenantId: auth.tenantId, templateKey: key, channel, locale } },
      });
      if (cur && input.version !== undefined && cur.version !== input.version) throw stale('template');
      const saved = cur
        ? await tx.tenantNotificationTemplate.update({
            where: { id: cur.id },
            data: {
              subject: input.subject ?? cur.subject,
              body: input.body,
              version: { increment: 1 },
              updatedBy: auth.userId,
              updatedAt: new Date(),
            },
          })
        : await tx.tenantNotificationTemplate.create({
            data: {
              tenantId: auth.tenantId,
              templateKey: key,
              channel,
              locale,
              subject: input.subject ?? '',
              body: input.body,
              updatedBy: auth.userId,
            },
          });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'notification.template_updated',
        entity: 'notification_template',
        entityId: saved.id,
        before: cur ? { subject: cur.subject, body: cur.body } : null,
        after: { templateKey: key, channel, locale, subject: saved.subject, body: saved.body },
      });
    });
    return (await this.templates(auth, { templateKey: key, channel: channel as 'PUSH', locale }))[0]!;
  }

  async deleteTemplate(auth: AuthContext, key: string, channel: string, locale: string) {
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const cur = await tx.tenantNotificationTemplate.findUnique({
        where: { tenantId_templateKey_channel_locale: { tenantId: auth.tenantId, templateKey: key, channel, locale } },
      });
      if (!cur) throw notFound('Template override');
      await tx.tenantNotificationTemplate.delete({ where: { id: cur.id } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'notification.template_reset',
        entity: 'notification_template',
        entityId: cur.id,
        before: { subject: cur.subject, body: cur.body },
      });
    });
    return (await this.templates(auth, { templateKey: key, channel: channel as 'PUSH', locale }))[0] ?? null;
  }

  async preview(
    auth: AuthContext,
    key: string,
    channel: string,
    locale: string,
    data: Record<string, unknown> = {},
    draft: { subject?: string; body?: string } = {},
  ) {
    const c = CATALOGUE_BY_KEY.get(key);
    if (!c) throw notFound('Template');
    const stored = (await this.templates(auth, { templateKey: key, channel: channel as 'PUSH', locale }))[0];
    if (!stored) throw notFound('Template');
    const row = { subject: draft.subject ?? stored.subject, body: draft.body ?? stored.body };
    if (draft.subject !== undefined || draft.body !== undefined)
      this.checkText(key, channel, row.subject ?? '', row.body);
    const sample = Object.fromEntries(c.variables.map((v) => [v, `‹${v}›`]));
    const vars = { ...sample, ...data };
    const used = channel === 'PUSH' ? Object.fromEntries(c.pushVariables.map((v) => [v, vars[v]])) : vars;
    const terms = await this.prisma.withTenant(auth.tenantId, (tx) => this.pipeline.terms(tx, locale));
    return { subject: renderText(row.subject, used, terms), body: renderText(row.body, used, terms) };
  }

  async channelRows(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = new Map((await tx.tenantNotificationChannel.findMany()).map((r) => [r.channel, r]));
      const sw = await channelSwitches(tx);
      return NOTIFY_CHANNELS.map((ch) => ({
        channel: ch,
        provider: ch === 'IN_APP' ? 'IN_APP' : (this.channels.get(ch)?.provider ?? 'NONE'),
        enabled: !!sw[ch],
        configured: ch === 'IN_APP' || !!this.channels.get(ch)?.configured,
        version: rows.get(ch)?.version ?? 0,
      }));
    });
  }

  async patchChannel(auth: AuthContext, channel: string, input: In<typeof NotificationChannelUpdate>) {
    // SEC9-L1: a channel switch acts on the whole organization → ORG scope of notify.channel.manage
    if (this.scope.grantOf(PERM.notifyChannelManage).scope !== 'ORG')
      throw new AppError('FORBIDDEN', 'You do not have access to this function', {
        permission: PERM.notifyChannelManage,
        reason: 'ORG_SCOPE_REQUIRED',
      });
    if (!(NOTIFY_CHANNELS as readonly string[]).includes(channel)) throw notFound('Channel');
    if (channel === 'IN_APP' && !input.enabled)
      throw new AppError('CONFLICT', 'In-app notifications cannot be switched off', { reason: 'MANDATORY_CHANNEL' });
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const cur = await tx.tenantNotificationChannel.findUnique({
        where: { tenantId_channel: { tenantId: auth.tenantId, channel } },
      });
      if (cur && input.version !== undefined && cur.version !== input.version) throw stale('channel');
      await tx.tenantNotificationChannel.upsert({
        where: { tenantId_channel: { tenantId: auth.tenantId, channel } },
        create: { tenantId: auth.tenantId, channel, enabled: input.enabled, updatedBy: auth.userId },
        update: { enabled: input.enabled, version: { increment: 1 }, updatedBy: auth.userId, updatedAt: new Date() },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'notification.channel_updated',
        entity: 'notification_channel',
        entityId: auth.tenantId,
        before: { channel, enabled: cur?.enabled ?? null },
        after: { channel, enabled: input.enabled },
      });
    });
    return (await this.channelRows(auth)).find((c) => c.channel === channel)!;
  }

  async deliveries(auth: AuthContext, q: In<typeof DeliveryQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // SEC9-L1: below ORG scope only the deliveries to people in my notify.channel.manage scope
      const v = this.scope.visible(auth, PERM.notifyChannelManage);
      const inScope =
        v.scope === 'ORG'
          ? null
          : (
              await tx.$queryRaw<{ id: string }[]>`
                SELECT u.id::text FROM users u WHERE ${this.scope.sql(v, Prisma.sql`u.id`)}`
            ).map((r) => r.id);
      const where: Prisma.NotificationDeliveryWhereInput = {
        ...(inScope ? { AND: [{ userId: { in: inScope } }] } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.channel ? { channel: q.channel } : {}),
        ...(q.eventCode ? { eventCode: q.eventCode } : {}),
        ...(q.userId ? { userId: q.userId } : {}),
        ...(q.from || q.to
          ? { createdAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lt: new Date(q.to) } : {}) } }
          : {}),
      };
      const [total, rows] = await Promise.all([
        tx.notificationDelivery.count({ where }),
        tx.notificationDelivery.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
      ]);
      const users = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
            select: { id: true, name: true },
          })
        ).map((u) => [u.id, u.name]),
      );
      return paged(
        rows.map((d) => ({
          id: d.id,
          notificationId: d.notificationId,
          userId: d.userId,
          userName: users.get(d.userId) ?? null,
          templateKey: d.templateKey,
          eventCode: d.eventCode,
          channel: d.channel as 'PUSH',
          provider: d.provider,
          recipientMasked: d.recipientMasked,
          status: d.status as 'SENT',
          suppressedReason: (d.suppressedReason as 'PREFERENCE' | null) ?? null,
          attempts: d.attempts,
          lastError: d.lastError ? maskSecrets(d.lastError) : null,
          nextAttemptAt: iso(d.nextAttemptAt),
          createdAt: d.createdAt.toISOString(),
          sentAt: iso(d.sentAt),
        })),
        q.page,
        q.pageSize,
        total,
      );
    });
  }

  /** Sends a sample of the event's first template to the caller on one channel (in-app always). */
  async test(auth: AuthContext, eventCode: string, channel: string) {
    const r = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const metas = await eventMetas(tx);
      if (!metas.has(eventCode)) throw invalid([{ path: 'eventCode', code: 'UNKNOWN' }]);
      const d = await this.pipeline.deliver(tx, auth.tenantId, {
        templateKey: 'notification.test',
        eventCode,
        recipients: [auth.userId],
        data: { channel, userId: auth.userId },
        channels: [channel],
      });
      const id = d.notificationIds[0];
      if (!id) throw new AppError('CONFLICT', 'The notification could not be created', { reason: 'EVENT_DISABLED' });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'notification.test_sent',
        entity: 'notification',
        entityId: id,
        after: { eventCode, channel },
      });
      const deliveries = await tx.notificationDelivery.findMany({
        where: { notificationId: id },
        select: { channel: true, status: true },
      });
      return { notificationId: id, deliveries: deliveries as { channel: 'PUSH'; status: string }[] };
    });
    await this.gateway.notifyUsers(auth.tenantId, [auth.userId], [r.notificationId]);
    return r;
  }
}
