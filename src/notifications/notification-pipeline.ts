import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import { SecretBox } from '../common/crypto/secret-box.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { NotificationRequest } from '../contracts/notifications.js';
import { Prisma } from '../generated/prisma/client.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { ORG_ADMIN_MARKER } from '../rbac/permission-keys.js';
import {
  CATALOGUE_BY_KEY,
  type CatalogueEntry,
  DELIVERY_BACKOFF_MS,
  maskRecipient,
  quietUntil,
  renderText,
  resolveTemplateKey,
  scalar,
} from './catalogue.js';
import { ChannelRegistry } from './channel-registry.js';
import { type ChannelMessage, maskSecrets, type SendResult } from './channels.js';
import { pushUid } from './push/push-adapters.js';
import { type FormatContext, formatVars, type LabelLookup, type Labels, labelCodes } from './notification-format.js';

export type EventMeta = {
  code: string;
  labels: Record<string, string>;
  enabled: boolean;
  urgent: boolean;
  mandatory: boolean;
  defaultChannels: string[];
  version: number;
};
type Recipient = { id: string; name: string; email: string | null; mobile: string; language: string | null };
/** A delivery leased by `claimDue`, ready to send outside any transaction. */
export type ClaimedDelivery = { id: string; attempts: number; tokenId: string | null; message: ChannelMessage };

/**
 * Lease of a claimed delivery (review H1). Longer than one send round can take (200 messages, 8 in flight per
 * adapter, 15 s timeout each ≈ 6 min worst case). Delivery guarantee: at least once — a worker that dies after the
 * provider accepted a message and before step 3 recorded it leaves the lease to expire, and the message is sent again
 * (rare: only a crash or a lost database connection in that window).
 */
export const DELIVERY_LEASE_MS = 10 * 60_000;

export type Delivered = { notificationIds: string[]; userIds: string[]; skipped: { dedupe: number; disabled: number } };

const DEDUPE_WINDOW_MS = 24 * 3_600_000;
/** Channels the quiet hours delay (in-app and e-mail are immediate, A2.5 / S05-316). */
const DEFERRABLE = new Set(['PUSH', 'SMS', 'WHATSAPP']);
/** Default organization channel switches (absent row). */
export const DEFAULT_CHANNEL_ON: Record<string, boolean> = {
  IN_APP: true,
  PUSH: true,
  EMAIL: true,
  SMS: false,
  WHATSAPP: false,
};

export function pushBox(config: AppConfig): SecretBox {
  return new SecretBox(config.FILES_SIGNING_SECRET ?? `push-tokens:${config.JWT_ACCESS_SECRET}`);
}

/** Notification event metadata of the organization (master `notification_event`), by code. */
export async function eventMetas(tx: Tx): Promise<Map<string, EventMeta>> {
  const rows = await tx.$queryRaw<
    {
      code: string;
      labels: Record<string, string>;
      metadata: Record<string, unknown>;
      active: boolean;
      version: number;
    }[]
  >`
    SELECT v.code, v.labels, v.metadata, v.active, v.version FROM master_values v
      JOIN master_lists l ON l.id = v.list_id AND l.key = 'notification_event' AND l.deleted_at IS NULL
     WHERE v.deleted_at IS NULL`;
  return new Map(
    rows.map((r) => {
      const m = r.metadata ?? {};
      const mandatory = m.mandatory === true;
      return [
        r.code,
        {
          code: r.code,
          labels: r.labels,
          enabled: mandatory || (r.active && m.enabled !== false),
          urgent: m.urgent === true,
          mandatory,
          defaultChannels: Array.isArray(m.defaultChannels) ? (m.defaultChannels as string[]) : ['IN_APP', 'PUSH'],
          version: r.version,
        },
      ];
    }),
  );
}

export async function channelSwitches(tx: Tx): Promise<Record<string, boolean>> {
  const rows = await tx.tenantNotificationChannel.findMany();
  const out = { ...DEFAULT_CHANNEL_ON };
  for (const r of rows) out[r.channel] = r.enabled;
  out.IN_APP = true;
  return out;
}

/**
 * PHASE9_CONTRACT §2 pipeline: request → recipients (active, same tenant) → event enabled → dedupe → in-app row →
 * per channel: organization switch, preference (mandatory locked), quiet hours (non-urgent PUSH / SMS / WhatsApp),
 * delivery row; `sendDue` sends with retries (1 m, 5 m, 30 m, 2 h, 6 h → DEAD).
 */
/** Review L6: data values given as labels (`{ en, hi, mr }`) render in the recipient's language (else English). */
export function localizeVars(data: Record<string, unknown>, locale: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    const l = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    out[k] = l && typeof l.en === 'string' ? (typeof l[locale] === 'string' ? l[locale] : l.en) : v;
  }
  return out;
}

/** Fallback when the policy field is missing (same as its seeded default). */
const STALE_AFTER_HOURS_DEFAULT = 24;

@Injectable()
export class NotificationPipeline {
  private readonly log = new Logger('NotificationPipeline');
  private readonly box: SecretBox;
  constructor(
    private readonly channels: ChannelRegistry,
    private readonly orgSetup: OrgSetupService,
    private readonly policy: PolicyService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.box = pushBox(config);
  }

  async deliver(
    tx: Tx,
    tenantId: string,
    req: NotificationRequest & { sourceEventId?: string; channels?: string[]; eventAt?: Date },
    now = new Date(),
  ): Promise<Delivered> {
    const out: Delivered = { notificationIds: [], userIds: [], skipped: { dedupe: 0, disabled: 0 } };
    const key = resolveTemplateKey(req.templateKey);
    const entry = key ? CATALOGUE_BY_KEY.get(key) : undefined;
    if (!entry) {
      this.log.warn({ tenantId, templateKey: req.templateKey }, 'unknown notification template key: dropped');
      return out;
    }
    const recipients = await this.recipients(tx, req.recipients);
    if (!recipients.length) return out;
    const stale = !!req.eventAt && now.getTime() - req.eventAt.getTime() > (await this.staleAfterMs(tx, tenantId));
    const metas = await eventMetas(tx);
    const eventCode = req.eventCode ?? entry.event;
    const meta: EventMeta = metas.get(eventCode) ?? {
      code: eventCode,
      labels: { en: eventCode },
      enabled: true,
      urgent: false,
      mandatory: false,
      defaultChannels: ['IN_APP', 'PUSH'],
      version: 0,
    };
    const mandatory = meta.mandatory || entry.mandatory === true;
    const urgent = meta.urgent || entry.urgent === true;
    if (!meta.enabled && !mandatory) {
      out.skipped.disabled += recipients.length;
      return out;
    }
    const settings = await this.orgSetup.settingsOf(tx, tenantId);
    const data = await this.enrich(tx, req.data ?? {});
    // simulator re-test: codes → organization labels once; per language below → words + organization formats
    const labelled = labelCodes(data, await this.labelLookup(tx, data));
    const languages = [...new Set(['en', ...(settings.languages ?? [])])];
    const fmt = (locale: string): FormatContext => ({
      locale,
      dateFormat: settings.dateFormat,
      timeFormat: settings.timeFormat,
      timezone: settings.timezone,
      currency: settings.currency,
    });
    const templates = await this.templates(tx, entry.key);
    const switches = await channelSwitches(tx);
    const termsByLocale = new Map<string, Record<string, string>>();
    const link = req.link ?? this.link(entry, data);
    const ids = recipients.map((r) => r.id);
    const prefs = await tx.notificationPreference.findMany({ where: { userId: { in: ids }, eventCode } });
    const tokens = await tx.pushToken.findMany({ where: { userId: { in: ids }, invalidatedAt: null } });
    const deferrable =
      meta.defaultChannels.some((c) => DEFERRABLE.has(c)) || prefs.some((p) => DEFERRABLE.has(p.channel));
    const notifRows: Prisma.NotificationCreateManyInput[] = [];
    const deliveryRows: Prisma.NotificationDeliveryCreateManyInput[] = [];

    for (const r of recipients) {
      if (req.dedupeKey && !(await this.claimDedupe(tx, tenantId, `${entry.key}|${r.id}|${req.dedupeKey}`, now))) {
        out.skipped.dedupe++;
        continue;
      }
      const locale = r.language ?? settings.defaultLanguage ?? 'en';
      // review L6 + simulator re-test: the in-app text in every organization language (the phone shows the one of
      // its current language without a refetch); title / body = the recipient's language
      const texts: Record<string, { subject: string; body: string; vars: Record<string, unknown> }> = {};
      for (const l of new Set([...languages, locale])) {
        let t = termsByLocale.get(l);
        if (!t) termsByLocale.set(l, (t = await this.terms(tx, l)));
        const tpl = this.pick(templates, 'IN_APP', l) ?? {
          subject: (entry.title as Record<string, string>)[l] ?? entry.title.en,
          body: (entry.body as Record<string, string>)[l] ?? entry.body.en,
        };
        const v = { ...formatVars(labelled, fmt(l)), userName: data.userName ?? r.name, recipientName: r.name };
        texts[l] = { subject: renderText(tpl.subject, v, t), body: renderText(tpl.body, v, t), vars: v };
      }
      const terms = termsByLocale.get(locale)!;
      const inApp = this.pick(templates, 'IN_APP', locale) ?? {
        subject: (entry.title as Record<string, string>)[locale] ?? entry.title.en,
        body: (entry.body as Record<string, string>)[locale] ?? entry.body.en,
      };
      const vars = texts[locale]!.vars;
      const id = crypto.randomUUID();
      notifRows.push({
        id,
        tenantId,
        userId: r.id,
        templateKey: entry.key,
        eventCode,
        title: texts[locale]!.subject,
        body: texts[locale]!.body,
        titleLabels: Object.fromEntries(Object.entries(texts).map(([l, t]) => [l, t.subject])),
        bodyLabels: Object.fromEntries(Object.entries(texts).map(([l, t]) => [l, t.body])),
        link: link ?? Prisma.DbNull,
        urgent,
        mandatory,
        data: data as Prisma.InputJsonValue,
        sourceEventId: req.sourceEventId ?? null,
      });
      out.notificationIds.push(id);
      out.userIds.push(r.id);

      // external channels: the event's default channels + any channel the person switched on
      const userPrefs = new Map(prefs.filter((p) => p.userId === r.id).map((p) => [p.channel, p.enabled]));
      const chans = new Set(
        req.channels ?? [...meta.defaultChannels, ...[...userPrefs].filter(([, on]) => on).map(([c]) => c)],
      );
      chans.delete('IN_APP');
      let quiet: Date | null | undefined;
      for (const ch of chans) {
        const base = {
          tenantId,
          notificationId: id,
          userId: r.id,
          templateKey: entry.key,
          eventCode,
          channel: ch,
          provider: this.channels.get(ch)?.provider ?? null,
        };
        const suppressed = (reason: string) =>
          deliveryRows.push({ ...base, status: 'SUPPRESSED', suppressedReason: reason });
        // simulator H1: a backlog drained late never floods phones / inboxes — events older than
        // notification.staleAfterHours stay in-app only; the external delivery is logged as SKIPPED_STALE
        if (stale && !urgent) {
          suppressed('SKIPPED_STALE');
          continue;
        }
        if (!switches[ch] || !this.channels.get(ch)?.configured) {
          suppressed('CHANNEL_DISABLED');
          continue;
        }
        const pref = userPrefs.get(ch);
        const locked = !!req.channels || (mandatory && (ch === 'PUSH' || ch === 'EMAIL'));
        if (!locked && (pref === false || (pref === undefined && !meta.defaultChannels.includes(ch)))) {
          suppressed('PREFERENCE');
          continue;
        }
        const tpl = this.pick(templates, ch, locale) ?? inApp;
        const title = renderText(
          tpl.subject || inApp.subject,
          ch === 'PUSH' ? this.only(vars, entry.pushVariables) : vars,
          terms,
        );
        const body = renderText(tpl.body, ch === 'PUSH' ? this.only(vars, entry.pushVariables) : vars, terms);
        if (!urgent && DEFERRABLE.has(ch) && deferrable && quiet === undefined)
          quiet = await this.quietUntil(tx, tenantId, r.id, settings.timezone, now);
        const due = !urgent && DEFERRABLE.has(ch) && quiet ? quiet : now;
        const status = due > now ? 'DEFERRED' : 'QUEUED';
        if (ch === 'PUSH') {
          const mine = tokens.filter((t) => t.userId === r.id);
          if (!mine.length) {
            suppressed('NO_TOKEN');
            continue;
          }
          for (const t of mine)
            deliveryRows.push({
              ...base,
              provider: `${base.provider}:${t.provider}`,
              targetRef: t.id,
              recipientMasked: `${t.provider} ${t.tokenHash.slice(0, 8)}…`,
              status,
              nextAttemptAt: due,
              title,
              body,
            });
          continue;
        }
        const addr = ch === 'EMAIL' ? r.email : r.mobile;
        if (!addr) {
          suppressed('NO_ADDRESS');
          continue;
        }
        deliveryRows.push({ ...base, recipientMasked: maskRecipient(addr), status, nextAttemptAt: due, title, body });
      }
    }
    if (notifRows.length) {
      // idempotent per outbox row (a re-processed row never doubles the inbox)
      if (req.sourceEventId) {
        const existing = await tx.notification.findMany({
          where: {
            sourceEventId: req.sourceEventId,
            userId: { in: notifRows.map((n) => n.userId) },
            templateKey: entry.key,
          },
          select: { userId: true },
        });
        if (existing.length) {
          const seen = new Set(existing.map((e) => e.userId));
          const keep = new Set(notifRows.filter((n) => !seen.has(n.userId)).map((n) => n.id));
          notifRows.splice(0, notifRows.length, ...notifRows.filter((n) => keep.has(n.id)));
          deliveryRows.splice(0, deliveryRows.length, ...deliveryRows.filter((d) => keep.has(d.notificationId)));
          out.notificationIds = out.notificationIds.filter((i) => keep.has(i));
          out.userIds = notifRows.map((n) => n.userId);
        }
      }
      for (let i = 0; i < notifRows.length; i += 2000)
        await tx.notification.createMany({ data: notifRows.slice(i, i + 2000) });
      for (let i = 0; i < deliveryRows.length; i += 2000)
        await tx.notificationDelivery.createMany({ data: deliveryRows.slice(i, i + 2000) });
      if (mandatory || urgent)
        await this.audit.record(tx, {
          tenantId,
          actorUserId: null,
          action: 'notification.sent',
          entity: 'notification',
          entityId: notifRows[0]!.id!,
          after: { templateKey: entry.key, eventCode, recipients: notifRows.length, mandatory, urgent },
        });
    }
    return out;
  }

  /**
   * Review H1 / security audit M4 — step 1 of 3, a short transaction: claims up to `limit` due deliveries (SKIP LOCKED)
   * and leases them (`next_attempt_at = now + DELIVERY_LEASE_MS`), so no other worker picks them while they are sent
   * outside any transaction. Deliveries that cannot be sent (no token / address, person inactive) are SUPPRESSED here.
   */
  async claimDue(tx: Tx, tenantId: string, now = new Date(), limit = 200): Promise<ClaimedDelivery[]> {
    const due = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM notification_deliveries
       WHERE status IN ('QUEUED', 'DEFERRED', 'FAILED') AND next_attempt_at <= ${now}
       ORDER BY next_attempt_at LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
    if (!due.length) return [];
    const rows = await tx.notificationDelivery.findMany({ where: { id: { in: due.map((d) => d.id) } } });
    const users = new Map(
      (
        await tx.user.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
          select: { id: true, email: true, mobile: true, status: true },
        })
      ).map((u) => [u.id, u]),
    );
    const tokenIds = rows.map((r) => r.targetRef).filter((x): x is string => !!x);
    const tokens = new Map((await tx.pushToken.findMany({ where: { id: { in: tokenIds } } })).map((t) => [t.id, t]));
    const notes = new Map(
      (
        await tx.notification.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.notificationId))] } },
          select: { id: true, link: true, urgent: true },
        })
      ).map((n) => [n.id, n]),
    );
    const out: ClaimedDelivery[] = [];
    const suppressed: { id: string; reason: string }[] = [];
    for (const d of rows) {
      const u = users.get(d.userId);
      const tok = d.targetRef ? tokens.get(d.targetRef) : undefined;
      let to: string | null = null;
      if (d.channel === 'PUSH') to = tok && !tok.invalidatedAt ? this.openToken(tok.tokenEnc) : null;
      else if (d.channel === 'EMAIL') to = u?.email ?? null;
      else to = u?.mobile ?? null;
      if (!this.channels.get(d.channel) || !u || u.status !== 'ACTIVE' || !to) {
        suppressed.push({ id: d.id, reason: d.channel === 'PUSH' ? 'NO_TOKEN' : 'NO_ADDRESS' });
        continue;
      }
      const n = notes.get(d.notificationId);
      const link = (n?.link as { route: string; params: Record<string, string> } | null) ?? null;
      out.push({
        id: d.id,
        attempts: d.attempts,
        tokenId: tok?.id ?? null,
        message: {
          tenantId,
          deliveryId: d.id,
          userId: d.userId,
          channel: d.channel as 'PUSH',
          to,
          pushProvider: tok?.provider,
          title: d.title,
          body: d.body,
          link,
          urgent: n?.urgent ?? false,
          templateKey: d.templateKey,
          // Phase 10 (§7.5): data v1 — the phone opens `route` (+ marks the notification read) for the same user only
          data: {
            v: 1,
            kind: 'notification',
            notificationId: d.notificationId,
            eventCode: d.eventCode,
            route: link?.route ?? null,
            params: link?.params ?? {},
            uid: pushUid(tenantId, d.userId),
          },
        },
      });
    }
    for (const r of ['NO_TOKEN', 'NO_ADDRESS']) {
      const ids = suppressed.filter((x) => x.reason === r).map((x) => x.id);
      if (ids.length)
        await tx.notificationDelivery.updateMany({
          where: { id: { in: ids } },
          data: { status: 'SUPPRESSED', suppressedReason: r, updatedAt: now },
        });
    }
    if (out.length)
      await tx.notificationDelivery.updateMany({
        where: { id: { in: out.map((c) => c.id) } },
        data: { nextAttemptAt: new Date(now.getTime() + DELIVERY_LEASE_MS), updatedAt: now },
      });
    return out;
  }

  /** Step 2 of 3, no transaction: one batch per channel (and per push provider), channels in parallel. */
  async sendClaimed(claimed: ClaimedDelivery[]): Promise<SendResult[]> {
    const out = new Array<SendResult>(claimed.length);
    const groups = new Map<string, number[]>();
    claimed.forEach((c, i) => groups.set(c.message.channel, [...(groups.get(c.message.channel) ?? []), i]));
    await Promise.all(
      [...groups].map(async ([channel, idx]) => {
        const a = this.channels.get(channel)!;
        let rs: SendResult[];
        try {
          rs = await a.sendMany(idx.map((i) => claimed[i]!.message));
        } catch (e) {
          rs = idx.map(() => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
        }
        idx.forEach((i, k) => (out[i] = rs[k] ?? { ok: false, error: `${channel}: missing result` }));
      }),
    );
    return out;
  }

  /**
   * Step 3 of 3, a short transaction: records each result on its delivery — only while the row is still the one this
   * worker leased (same attempts, not yet SENT), so a late result never overwrites a newer attempt.
   */
  async recordResults(tx: Tx, claimed: ClaimedDelivery[], results: SendResult[], now = new Date()) {
    const res = { sent: 0, failed: 0, dead: 0 };
    const invalid = new Set<string>();
    for (const [i, c] of claimed.entries()) {
      const r = results[i] ?? { ok: false as const, error: 'missing result' };
      const attempts = c.attempts + 1;
      const where = {
        id: c.id,
        attempts: c.attempts,
        status: { in: ['QUEUED' as const, 'DEFERRED' as const, 'FAILED' as const] },
      };
      if (r.ok) {
        const u = await tx.notificationDelivery.updateMany({
          where,
          data: {
            status: 'SENT',
            attempts,
            sentAt: now,
            nextAttemptAt: null,
            lastError: null,
            updatedAt: now,
            // Phase 10: provider message / ticket id (Expo receipts are checked later by the pushReceipts step)
            providerRef: r.providerId?.slice(0, 200) ?? null,
          },
        });
        if (u.count) res.sent++;
        continue;
      }
      if (r.invalidToken && c.tokenId) invalid.add(c.tokenId);
      const dead = !!r.permanent || attempts > DELIVERY_BACKOFF_MS.length;
      const u = await tx.notificationDelivery.updateMany({
        where,
        data: {
          status: dead ? 'DEAD' : 'FAILED',
          attempts,
          lastError: maskSecrets(r.error).slice(0, 500),
          nextAttemptAt: dead ? null : new Date(now.getTime() + DELIVERY_BACKOFF_MS[attempts - 1]!),
          updatedAt: now,
        },
      });
      if (!u.count) continue;
      if (dead) res.dead++;
      else res.failed++;
    }
    if (invalid.size)
      await tx.pushToken.updateMany({
        where: { id: { in: [...invalid] }, invalidatedAt: null },
        data: { invalidatedAt: now },
      });
    return res;
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private openToken(enc: string): string | null {
    try {
      return this.box.open(enc);
    } catch {
      return null;
    }
  }

  private only(vars: Record<string, unknown>, keys: string[]) {
    return Object.fromEntries(keys.map((k) => [k, vars[k]]));
  }

  private link(entry: CatalogueEntry, data: Record<string, unknown>) {
    if (!entry.link) return null;
    const params: Record<string, string> = {};
    for (const [k, from] of Object.entries(entry.link.params)) {
      const v = data[from];
      if (scalar(v) !== '') params[k] = scalar(v);
    }
    return { route: entry.link.route, params };
  }

  async recipients(tx: Tx, spec: NotificationRequest['recipients']): Promise<Recipient[]> {
    if (Array.isArray(spec)) {
      const ids = [...new Set(spec.filter((x) => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))];
      if (!ids.length) return [];
      return tx.$queryRaw<Recipient[]>`
        SELECT id::text, full_name AS name, email, mobile, language FROM users
         WHERE id = ANY(${ids}::uuid[]) AND status = 'ACTIVE'`;
    }
    if (spec.audience === 'ADMINS')
      return tx.$queryRaw<Recipient[]>`
        SELECT DISTINCT u.id::text, u.full_name AS name, u.email, u.mobile, u.language FROM users u
          JOIN user_roles ur ON ur.user_id = u.id JOIN roles ro ON ro.id = ur.role_id AND ro.deleted_at IS NULL
         WHERE u.status = 'ACTIVE' AND ${ORG_ADMIN_MARKER} = ANY(ro.permission_keys)`;
    return tx.$queryRaw<Recipient[]>`
      SELECT id::text, full_name AS name, email, mobile, language FROM users WHERE status = 'ACTIVE'`;
  }

  /**
   * Labels the codes of `data` may need (simulator re-test): the published workflow of `workflowKey ?? entityKey`
   * (state + action labels), the terminology (organization override over the Sumago default) and the master values
   * named by `{ master, code }` references.
   */
  private async labelLookup(tx: Tx, data: Record<string, unknown>): Promise<LabelLookup> {
    const wf = [data.workflowKey, data.entityKey].find((x): x is string => typeof x === 'string' && !!x);
    const def = wf
      ? await tx.workflowDefinition.findFirst({ where: { key: wf, isPublished: true }, orderBy: { version: 'desc' } })
      : null;
    const d = (def?.definition ?? {}) as {
      states?: { code: string; labels?: Labels }[];
      transitions?: { action: string; labels?: Labels }[];
    };
    const termRows = await tx.$queryRaw<{ key: string; labels: Labels }[]>`
      SELECT c.key, COALESCE(c.labels, '{}'::jsonb) || COALESCE(t.labels, '{}'::jsonb) AS labels FROM terminology_terms c
        LEFT JOIN tenant_terminology t ON t.term_key = c.key AND t.deleted_at IS NULL`;
    const terms = new Map(termRows.map((r) => [r.key, r.labels]));
    const refs = Object.values(data).filter(
      (v): v is { master: string; code: string } =>
        !!v && typeof v === 'object' && typeof (v as { master?: unknown }).master === 'string',
    );
    const masters = new Map<string, Labels>();
    for (const ref of refs) {
      const [row] = await tx.$queryRaw<{ labels: Labels }[]>`
        SELECT v.labels FROM master_values v JOIN master_lists l ON l.id = v.list_id
         WHERE l.key = ${ref.master} AND v.code = ${ref.code} AND l.deleted_at IS NULL AND v.deleted_at IS NULL LIMIT 1`;
      if (row) masters.set(`${ref.master}|${ref.code}`, row.labels);
    }
    const ok = (l: Labels | undefined) => (l && typeof l.en === 'string' && l.en ? l : undefined);
    return {
      state: (k, code) => (k === wf ? ok(d.states?.find((s) => s.code === code)?.labels) : undefined),
      action: (k, code) => (k === wf ? ok(d.transitions?.find((t) => t.action === code)?.labels) : undefined),
      term: (key) => ok(terms.get(key)),
      master: (list, code) => ok(masters.get(`${list}|${code}`)),
    };
  }

  /** Producers send ids; the texts want names. */
  private async enrich(tx: Tx, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { ...data };
    const uid = (k: string) => (typeof data[k] === 'string' && /^[0-9a-f-]{36}$/i.test(data[k]) ? data[k] : null);
    const pairs: [string, string | null][] = [
      ['userName', uid('userId')],
      ['actorName', uid('actorUserId')],
      ['requesterName', uid('requesterUserId')],
    ];
    const want = pairs.filter(([n, id]) => id && out[n] == null) as [string, string][];
    if (want.length) {
      const us = await tx.user.findMany({
        where: { id: { in: want.map((w) => w[1]) } },
        select: { id: true, name: true },
      });
      for (const [n, id] of want) out[n] = us.find((u) => u.id === id)?.name ?? '';
    }
    const cid = uid('customerId');
    if (cid && out.customerName == null)
      out.customerName = (await tx.customer.findUnique({ where: { id: cid }, select: { name: true } }))?.name ?? '';
    for (const k of ['date', 'from', 'to', 'newDate'])
      if (out[k] instanceof Date) out[k] = out[k].toISOString().slice(0, 10);
    return out;
  }

  private async templates(tx: Tx, key: string) {
    const [platform, tenant] = await Promise.all([
      tx.notificationTemplate.findMany({ where: { key } }),
      tx.tenantNotificationTemplate.findMany({ where: { templateKey: key } }),
    ]);
    return { platform, tenant };
  }

  /** tenant (channel, locale) → tenant (channel, en) → platform (channel, locale) → platform (channel, en). */
  pick(
    t: Awaited<ReturnType<NotificationPipeline['templates']>>,
    channel: string,
    locale: string,
  ): { subject: string; body: string } | null {
    const find = (rows: { channel: string; locale: string; subject: string; body: string }[], l: string) =>
      rows.find((r) => r.channel === channel && r.locale === l);
    return find(t.tenant, locale) ?? find(t.tenant, 'en') ?? find(t.platform, locale) ?? find(t.platform, 'en') ?? null;
  }

  /** Policy notification.staleAfterHours (seeded default 24): older events are not sent on external channels. */
  private async staleAfterMs(tx: Tx, tenantId: string): Promise<number> {
    const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } });
    const n = ((t?.policyDefaults ?? {}) as { notification?: { staleAfterHours?: unknown } }).notification
      ?.staleAfterHours;
    const hours = typeof n === 'number' && n > 0 ? n : STALE_AFTER_HOURS_DEFAULT;
    return hours * 3_600_000;
  }

  async terms(tx: Tx, locale: string): Promise<Record<string, string>> {
    const rows = await tx.$queryRaw<{ key: string; label: string | null }[]>`
      SELECT c.key, COALESCE(t.labels ->> ${locale}, t.labels ->> 'en', c.labels ->> ${locale}, c.labels ->> 'en') AS label
        FROM terminology_terms c
        LEFT JOIN tenant_terminology t ON t.term_key = c.key AND t.deleted_at IS NULL`;
    return Object.fromEntries(rows.filter((r) => r.label).map((r) => [r.key, r.label!]));
  }

  private async quietUntil(tx: Tx, tenantId: string, userId: string, tz: string, now: Date) {
    const eff = await this.policy.effectiveFor(tx, tenantId, userId);
    const n = (eff.effective as Record<string, Record<string, unknown>>).notification ?? {};
    return quietUntil(now, tz, (n.quietHoursStart as string) ?? null, (n.quietHoursEnd as string) ?? null);
  }

  /** true = first within the window (claimed); false = duplicate. */
  private async claimDedupe(tx: Tx, tenantId: string, raw: string, now: Date): Promise<boolean> {
    const hash = createHash('sha256').update(raw).digest('hex');
    const exp = new Date(now.getTime() + DEDUPE_WINDOW_MS);
    const r = await tx.$queryRaw<{ ok: number }[]>`
      INSERT INTO notification_dedupe (tenant_id, dedupe_hash, expires_at) VALUES (${tenantId}::uuid, ${hash}, ${exp})
      ON CONFLICT (tenant_id, dedupe_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at
        WHERE notification_dedupe.expires_at <= ${now}
      RETURNING 1 AS ok`;
    return r.length > 0;
  }
}
