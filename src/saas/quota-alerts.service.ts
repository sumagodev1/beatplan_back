import { PERM } from '../rbac/permission-keys.js';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { QuotaAlertsSetting, type QuotaAlertQuery } from '../contracts/platform-admin.js';
import { AuditService } from '../common/audit/audit.service.js';
import { dateToDay, todayIn } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { NotificationAdapter } from '../common/notify/notification.adapter.js';
import { DEFAULT_LOCALE, NotificationTemplateService } from '../common/notify/notification-templates.service.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { Prisma, Tenant } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from './entitlement.service.js';
import { LIMIT_KEYS } from './entitlements.js';
import { loadCurrentSubscription } from './subscription-view.js';
import { currentUsage, type TenantUsage } from './usage.js';

export const QUOTA_ALERTS_KEY = 'quota.alerts';
/** Fallback when platform_settings has no valid quota.alerts row (the stored default is seeded by migration). */
export const DEFAULT_QUOTA_THRESHOLDS = [80, 90, 100];
/** Permission key that marks an organization administrator role (data on roles.permission_keys). */
/** Quota alerts go to the users whose roles hold this permission (organization profile managers). */
const ADMIN_PERMISSION = PERM.orgProfileManage;

/** LIMIT keys watched for threshold alerts and the usage figure each is compared with. */
const METRICS: { key: string; used: (u: TenantUsage) => number }[] = [
  { key: LIMIT_KEYS.maxUsers, used: (u) => u.activeUsers },
  { key: LIMIT_KEYS.maxHierarchyLevels, used: (u) => u.hierarchyDepthUsed },
  { key: LIMIT_KEYS.storageGb, used: (u) => u.storageGb },
];

type NewAlert = { id: string; metric: string; thresholdPct: number; usage: number; limit: number };

const tenantLocale = (t: Tenant): string => {
  const p = t.policyDefaults as { locale?: unknown; language?: unknown } | null;
  const l = p?.locale ?? p?.language;
  return typeof l === 'string' && /^[a-z]{2}$/.test(l) ? l : DEFAULT_LOCALE;
};

/**
 * Quota threshold alerts (close-out E7, P3-B6). Thresholds are data (platform setting quota.alerts.thresholdsPct,
 * default [80, 90, 100]). A crossing is stored once per (organization, metric, threshold, period) — the unique index
 * of quota_alerts with INSERT … ON CONFLICT DO NOTHING — together with an outbox event `quota.threshold_reached` and an
 * organization audit row, in one tenant transaction; the org admins are notified after commit. Usage back below a
 * threshold resolves the open alert (it does not fire again in the same period).
 */
@Injectable()
export class QuotaAlertsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly notifier: NotificationAdapter,
    private readonly templates: NotificationTemplateService,
  ) {}

  async thresholds(): Promise<number[]> {
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key: QUOTA_ALERTS_KEY } });
    const r = QuotaAlertsSetting.safeParse(row?.value);
    return [...(r.success ? r.data.thresholdsPct : DEFAULT_QUOTA_THRESHOLDS)].sort((a, b) => a - b);
  }

  /**
   * Checks one organization (after a user is created / reactivated, and from the nightly metering job). Never throws:
   * an alert failure must not fail the business change that triggered it. Returns the newly created alerts.
   */
  async check(tenantId: string): Promise<NewAlert[]> {
    try {
      return await this.checkOrThrow(tenantId);
    } catch (err) {
      logger.error({ err, tenantId }, 'quota threshold check failed');
      return [];
    }
  }

  async checkOrThrow(tenantId: string): Promise<NewAlert[]> {
    const tenant = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant) return [];
    const [snap, thresholds] = await Promise.all([this.entitlements.snapshot(tenant), this.thresholds()]);
    const created = await this.prisma.withTenant(tenantId, async (tx) => {
      const [usage, sub] = await Promise.all([currentUsage(tx), loadCurrentSubscription(tx, tenantId)]);
      const periodKey =
        sub && (sub.status === 'TRIAL' || sub.status === 'ACTIVE')
          ? dateToDay(sub.startDate)
          : todayIn(tenant.timezone).slice(0, 7);
      const now = new Date();
      // Alerts of an earlier period are closed (a new period starts clean).
      await tx.quotaAlert.updateMany({
        where: { periodKey: { not: periodKey }, resolvedAt: null },
        data: { resolvedAt: now },
      });
      const out: NewAlert[] = [];
      for (const m of METRICS) {
        const limit = snap.entitlements.limits[m.key];
        if (limit === null || limit === undefined || limit <= 0) continue; // unlimited / not granted
        const used = Math.round(m.used(usage));
        const pct = (used * 100) / limit;
        for (const t of thresholds) {
          if (pct < t) {
            await tx.quotaAlert.updateMany({
              where: { metric: m.key, thresholdPct: t, periodKey, resolvedAt: null },
              data: { resolvedAt: now },
            });
            continue;
          }
          const id = randomUUID();
          const inserted = await tx.$queryRaw<{ id: string }[]>`
            INSERT INTO quota_alerts (id, tenant_id, metric, threshold_pct, usage_value, limit_value, period_key)
            VALUES (${id}::uuid, ${tenantId}::uuid, ${m.key}, ${t}, ${used}, ${limit}, ${periodKey})
            ON CONFLICT (tenant_id, metric, threshold_pct, period_key) DO NOTHING
            RETURNING id`;
          if (!inserted.length) continue;
          const alert = { id, metric: m.key, thresholdPct: t, usage: used, limit };
          await this.outbox.enqueue(tx, {
            tenantId,
            aggregateType: 'quota_alert',
            aggregateId: id,
            eventType: 'quota.threshold_reached',
            payload: { ...alert, periodKey },
          });
          await this.audit.record(tx, {
            tenantId,
            action: 'quota.threshold_reached',
            entity: 'quota_alert',
            entityId: id,
            after: { ...alert, periodKey },
          });
          out.push(alert);
        }
      }
      return out;
    });
    if (created.length) await this.notify(tenant, created);
    return created;
  }

  private async recipients(tx: Tx, tenant: Tenant): Promise<string[]> {
    const roles = await tx.role.findMany({
      where: { deletedAt: null, permissionKeys: { has: ADMIN_PERMISSION } },
      select: { id: true },
    });
    const links = await tx.userRole.findMany({
      where: { roleId: { in: roles.map((r) => r.id) } },
      select: { userId: true },
    });
    const admins = await tx.user.findMany({
      where: { id: { in: links.map((l) => l.userId) }, status: 'ACTIVE', email: { not: null } },
      select: { email: true },
    });
    const to = [...new Set(admins.map((a) => a.email!).filter(Boolean))];
    return to.length ? to : tenant.contactEmail ? [tenant.contactEmail] : [];
  }

  /** Console notification to the org admins (mock channel; production adapters in GAPS). Failures are logged only. */
  private async notify(tenant: Tenant, alerts: NewAlert[]) {
    try {
      const [to, labels] = await Promise.all([
        this.prisma.withTenant(tenant.id, (tx) => this.recipients(tx, tenant)),
        this.prisma.client.featureCatalogue.findMany({
          where: { key: { in: alerts.map((a) => a.metric) } },
          select: { key: true, labels: true },
        }),
      ]);
      const locale = tenantLocale(tenant);
      const labelOf = (key: string) => {
        const l = (labels.find((x) => x.key === key)?.labels ?? {}) as Record<string, unknown>;
        const v = l[locale] ?? l[DEFAULT_LOCALE];
        return typeof v === 'string' ? v : key;
      };
      for (const a of alerts) {
        const vars = {
          tenantName: tenant.name,
          metricLabel: labelOf(a.metric),
          thresholdPct: a.thresholdPct,
          usage: a.usage,
          limit: a.limit,
        };
        const text = (await this.templates.render('quota.threshold_reached', locale, vars)) ?? {
          subject: `${tenant.name}: ${vars.metricLabel} at ${a.thresholdPct}%`,
          text: `${tenant.name} uses ${a.usage} of ${a.limit} (${vars.metricLabel}).`,
        };
        for (const addr of to) {
          await this.notifier.send({
            tenantId: tenant.id,
            channel: 'EMAIL',
            to: addr,
            template: 'quota.threshold_reached',
            subject: text.subject,
            text: text.text,
            data: { alertId: a.id, metric: a.metric, thresholdPct: a.thresholdPct },
          });
        }
      }
    } catch (err) {
      logger.warn({ err, tenantId: tenant.id }, 'quota alert notification failed');
    }
  }

  /** Open alerts of the organization, newest first (GET /admin/entitlements, platform entitlements view). */
  async open(tx: Tx) {
    const rows = await tx.quotaAlert.findMany({
      where: { resolvedAt: null },
      orderBy: [{ createdAt: 'desc' }, { thresholdPct: 'desc' }],
      take: 50,
    });
    return rows.map((r) => ({
      metric: r.metric,
      thresholdPct: r.thresholdPct,
      usage: r.usage,
      limit: r.limit,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** Platform list (GET /platform/quota-alerts): every organization, or one. */
  async list(q: z.infer<typeof QuotaAlertQuery>) {
    return this.prisma.withPlatform(async (tx) => {
      const where: Prisma.QuotaAlertWhereInput = q.tenantId ? { tenantId: q.tenantId } : {};
      const [rows, total] = await Promise.all([
        tx.quotaAlert.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.quotaAlert.count({ where }),
      ]);
      const tenants = new Map(
        (
          await tx.tenant.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } },
            select: { id: true, code: true, name: true },
          })
        ).map((t) => [t.id, t]),
      );
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          tenantId: r.tenantId,
          orgCode: tenants.get(r.tenantId)?.code ?? '',
          name: tenants.get(r.tenantId)?.name ?? '',
          metric: r.metric,
          thresholdPct: r.thresholdPct,
          usage: r.usage,
          limit: r.limit,
          periodKey: r.periodKey,
          resolvedAt: r.resolvedAt?.toISOString() ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }
}
