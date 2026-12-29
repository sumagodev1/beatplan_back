import { tenantLocale } from '../tenants/tenant-locale.js';
import { Injectable } from '@nestjs/common';
import { addDays, dateToDay, dayToDate, daysBetween, todayIn, type IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { NotificationAdapter } from '../common/notify/notification.adapter.js';
import { fillTemplate, NotificationTemplateService } from '../common/notify/notification-templates.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { Prisma, Tenant, TenantSubscription } from '../generated/prisma/client.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantLifecycleService } from '../tenants/tenant-lifecycle.service.js';
import { EntitlementService } from './entitlement.service.js';
import { QuotaAlertsService } from './quota-alerts.service.js';
import { remindersDue } from './reminders.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { treeLevelSource, storedBytes } from './usage.js';

const SYSTEM = { type: 'SYSTEM' } as const;

async function tenantsById(prisma: PrismaService, ids: string[]): Promise<Map<string, Tenant>> {
  const rows = await prisma.client.tenant.findMany({ where: { id: { in: ids } } });
  return new Map(rows.map((t) => [t.id, t]));
}

/**
 * Business date of a run for one organization (C-L9). A scheduled run evaluates each organization on ITS OWN calendar
 * day (the run time is in JOBS_TIMEZONE, so an organization west of it is evaluated on its earlier date and handled
 * by the next daily run — at most one day later). A manual run with an explicit asOf uses that date for everyone.
 */
const dayFor = (ctx: JobContext, tenant: Tenant): IsoDay => (ctx.asOfFixed ? ctx.asOf : todayIn(tenant.timezone));

const subsWhere = (ctx: JobContext): Prisma.TenantSubscriptionWhereInput => ({
  status: { in: ['TRIAL', 'ACTIVE'] },
  ...(ctx.tenantId ? { tenantId: ctx.tenantId } : {}),
});

/** Last-resort text when notification_templates has no row for the key (the migration seeds en / hi / mr). */
const FALLBACK_REMINDER = {
  subject: 'Your Beatplan subscription ends in {{daysLeft}} days',
  body: 'The subscription of {{tenantName}} ends on {{periodEnd}}. Please contact Sumago to renew.',
};

/**
 * Renewal reminders 30 / 15 / 7 / 1 days before the end of the current period (platform setting billing.policy
 * renewalReminderDays). One row per (subscription, period end, offset). The row is CLAIMED first (status SENDING,
 * unique key → a concurrent run cannot claim it too) and committed, then the e-mail is sent, then the row gets SENT /
 * FAILED (C-M7) — a reminder is never sent twice. After missed runs only the latest due reminder is sent (reminders.ts)
 * and the text states the real number of days left (F12). Texts come from notification_templates (C-L6).
 */
@Injectable()
export class RenewalReminderJob implements ScheduledJob {
  readonly key = 'billing.renewal-reminders';
  readonly description = 'Sends subscription renewal reminders to organization contacts';
  readonly runAt = '09:00';

  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptions: SubscriptionsService,
    private readonly notifier: NotificationAdapter,
    private readonly templates?: NotificationTemplateService,
  ) {}

  private async text(tenant: Tenant, daysLeft: number, periodEnd: IsoDay) {
    const vars = { daysLeft, tenantName: tenant.name, periodEnd, tenantCode: tenant.code };
    const key = daysLeft === 1 ? 'subscription.renewal_reminder.one' : 'subscription.renewal_reminder';
    const t =
      (await this.templates?.render(key, tenantLocale(tenant), vars)) ??
      (await this.templates?.render('subscription.renewal_reminder', tenantLocale(tenant), vars));
    return (
      t ?? { subject: fillTemplate(FALLBACK_REMINDER.subject, vars), text: fillTemplate(FALLBACK_REMINDER.body, vars) }
    );
  }

  async run(ctx: JobContext) {
    const policy = await this.subscriptions.billingPolicy();
    const subs = await this.prisma.withPlatform((tx) => tx.tenantSubscription.findMany({ where: subsWhere(ctx) }));
    const tenants = await tenantsById(
      this.prisma,
      subs.map((s) => s.tenantId),
    );
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let attempted = 0;
    for (const sub of subs) {
      const tenant = tenants.get(sub.tenantId);
      if (!tenant || tenant.status === 'ARCHIVED') continue;
      const today = dayFor(ctx, tenant);
      const end = dateToDay(sub.endDate);
      try {
        // 1. Claim (own transaction, committed before anything is sent).
        const claim = await this.prisma
          .withTenant(tenant.id, async (tx) => {
            const handled = await tx.renewalReminder.findMany({
              where: { subscriptionId: sub.id, periodEnd: sub.endDate },
              select: { daysBefore: true },
            });
            const d = remindersDue(end, today, policy.renewalReminderDays, new Set(handled.map((h) => h.daysBefore)));
            const row = (daysBefore: number, status: string, recipient: string | null = null) => ({
              tenantId: tenant.id,
              subscriptionId: sub.id,
              periodEnd: sub.endDate,
              daysBefore,
              dueOn: dayToDate(addDays(end, -daysBefore)),
              status,
              recipient,
            });
            for (const days of d.skip) await tx.renewalReminder.create({ data: row(days, 'SKIPPED') });
            if (d.send === null) return { skipped: d.skip.length, send: null };
            // Contact e-mail of the organization; else the first user (the Org Admin created by onboarding).
            const admin = await tx.user.findFirst({
              where: { email: { not: null }, status: 'ACTIVE' },
              orderBy: { createdAt: 'asc' },
              select: { email: true },
            });
            const to = tenant.contactEmail ?? admin?.email ?? null;
            const created = (await tx.renewalReminder.create({ data: row(d.send, to ? 'SENDING' : 'FAILED', to) })) as
              { id?: string } | number;
            // I.8 SUBSCRIPTION_EXPIRING (P9-B2): every Org Admin also gets it through the notification pipeline
            // (in-app + push, delivery log). E-mail stays on this job's billing-contact path (one e-mail per reminder).
            await tx.$executeRaw`
              INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
              VALUES (gen_random_uuid(), ${tenant.id}::uuid, 'subscription', ${sub.id}, 'notification.requested',
                      ${JSON.stringify({
                        templateKey: 'subscription.expiring',
                        recipients: { audience: 'ADMINS' },
                        channels: ['IN_APP', 'PUSH'],
                        dedupeKey: `${sub.id}:${end}:${d.send}`,
                        data: { daysLeft: Math.max(0, daysBetween(today, end)), periodEnd: end },
                      })}::jsonb)`;
            return {
              skipped: d.skip.length,
              send: { daysBefore: d.send, to, id: typeof created === 'object' ? created.id : undefined },
            };
          })
          .catch((e: unknown) => {
            // Another run claimed the same reminder first (unique key): nothing to do here.
            if (isUniqueViolation(e)) return { skipped: 0, send: null };
            throw e;
          });
        skipped += claim.skipped;
        if (!claim.send) continue;
        attempted++;
        if (!claim.send.to) {
          failed++;
          continue;
        }
        // 2. Send (outside any transaction).
        let status = 'SENT';
        const daysLeft = Math.max(0, daysBetween(today, end));
        const msg = await this.text(tenant, daysLeft, end);
        try {
          await this.notifier.send({
            tenantId: tenant.id,
            channel: 'EMAIL',
            to: claim.send.to,
            template: 'subscription.renewal_reminder',
            subject: msg.subject,
            text: msg.text,
            data: {
              tenantCode: tenant.code,
              periodEnd: end,
              daysBefore: claim.send.daysBefore,
              daysLeft,
              status: sub.status,
            },
          });
        } catch (err) {
          logger.warn({ err, tenantId: tenant.id }, 'renewal reminder delivery failed');
          status = 'FAILED';
        }
        // 3. Outcome.
        await this.prisma.withTenant(tenant.id, (tx) =>
          tx.renewalReminder.update({
            where: claim.send.id
              ? { id: claim.send.id }
              : {
                  tenantId_subscriptionId_periodEnd_daysBefore: {
                    tenantId: tenant.id,
                    subscriptionId: sub.id,
                    periodEnd: sub.endDate,
                    daysBefore: claim.send.daysBefore,
                  },
                },
            data: { status, sentAt: new Date() },
          }),
        );
        if (status === 'SENT') sent++;
        else failed++;
      } catch (err) {
        failed++;
        attempted++;
        logger.error({ err, tenantId: tenant.id }, 'renewal reminder job failed for organization');
      }
    }
    return { subscriptions: subs.length, sent, failed, skipped, attempted };
  }
}

/**
 * Period end handling (day after end + graceDays): auto-renewing PAID / WAIVED subscriptions — a paid trial included
 * (C-H2) — roll over to the next period (scheduled plan changes apply — C.1 #7); everything else expires and the
 * organization moves to EXPIRED through the lifecycle state machine (sessions revoked, data kept read-only — C.2 #14).
 * Each organization: its own transaction, the subscription re-read FOR UPDATE and re-checked (S-M1), optimistic
 * version on every write. A renewal that cannot be priced expires the subscription and raises an alert (C-M9 / F6)
 * instead of leaving it ACTIVE past its end.
 */
@Injectable()
export class SubscriptionExpiryJob implements ScheduledJob {
  readonly key = 'billing.subscription-expiry';
  readonly description = 'Renews or expires subscriptions whose period has ended';
  readonly runAt = '00:30';

  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptions: SubscriptionsService,
    private readonly lifecycle: TenantLifecycleService,
    private readonly platformAudit?: PlatformAuditService,
  ) {}

  private static renewable(s: TenantSubscription): boolean {
    return s.autoRenew && (s.paymentStatus === 'PAID' || s.paymentStatus === 'WAIVED');
  }

  private async expire(tx: Tx, tenant: Tenant, sub: TenantSubscription, reason: string) {
    await this.subscriptions.expireInTx(tx, tenant, sub, SYSTEM, reason);
    if (tenant.status === 'TRIAL' || tenant.status === 'ACTIVE') {
      await this.lifecycle.changeStatusInTx(tx, tenant.id, tenant.status, 'EXPIRED', 'Subscription expired', {
        type: 'SYSTEM',
        job: this.key,
      });
      return true;
    }
    return false;
  }

  async run(ctx: JobContext) {
    const policy = await this.subscriptions.billingPolicy();
    const subs = await this.prisma.withPlatform((tx) => tx.tenantSubscription.findMany({ where: subsWhere(ctx) }));
    const tenants = await tenantsById(
      this.prisma,
      subs.map((s) => s.tenantId),
    );
    const out = {
      checked: subs.length,
      renewed: 0,
      expired: 0,
      tenantsExpired: 0,
      renewalFailed: 0,
      skipped: 0,
      failed: 0,
      attempted: 0,
    };
    for (const sub of subs) {
      const tenant = tenants.get(sub.tenantId);
      if (!tenant) continue;
      const today = dayFor(ctx, tenant);
      const due = (s: TenantSubscription) => today > addDays(dateToDay(s.endDate), policy.graceDays);
      if (!due(sub)) continue;
      out.attempted++;
      try {
        const outcome = await this.prisma.withTenant(tenant.id, async (tx) => {
          // Re-read under a row lock: a Super Admin may have renewed / extended since the list was read (S-M1).
          await tx.$queryRaw`SELECT id FROM tenant_subscriptions WHERE id = ${sub.id}::uuid FOR UPDATE`;
          const fresh = await tx.tenantSubscription.findUnique({ where: { id: sub.id } });
          if (!fresh || (fresh.status !== 'TRIAL' && fresh.status !== 'ACTIVE') || !due(fresh)) return 'skipped';
          if (SubscriptionExpiryJob.renewable(fresh)) {
            await this.subscriptions.rolloverInTx(tx, tenant, fresh, SYSTEM, 'Automatic renewal at period end', {
              asOf: today,
            });
            if (tenant.status === 'TRIAL') {
              // A paid trial converted: the organization becomes ACTIVE in the same transaction (F2).
              await this.lifecycle.changeStatusInTx(tx, tenant.id, 'TRIAL', 'ACTIVE', 'Paid trial converted', {
                type: 'SYSTEM',
                job: this.key,
              });
            }
            return 'renewed';
          }
          return (await this.expire(tx, tenant, fresh, 'Subscription period ended without renewal'))
            ? 'expired+tenant'
            : 'expired';
        });
        if (outcome === 'skipped') out.skipped++;
        else if (outcome === 'renewed') out.renewed++;
        else {
          out.expired++;
          if (outcome === 'expired+tenant') out.tenantsExpired++;
        }
      } catch (err) {
        if (err instanceof AppError && err.code === 'VALIDATION_FAILED' && SubscriptionExpiryJob.renewable(sub)) {
          // The renewal cannot be priced (no catalogue price for the plan / cycle / depth): expire + alert, never
          // leave the subscription ACTIVE past its end (C-M9 / F6).
          try {
            const tenantExpired = await this.prisma.withTenant(tenant.id, async (tx) => {
              const fresh = await tx.tenantSubscription.findUniqueOrThrow({ where: { id: sub.id } });
              const r = await this.expire(tx, tenant, fresh, `Automatic renewal failed: ${err.message}`);
              await this.platformAudit?.record(tx, {
                actorPlatformUserId: ctx.triggeredBy,
                action: 'platform.subscription.renewal_failed',
                entity: 'tenant_subscription',
                entityId: sub.id,
                tenantId: tenant.id,
                after: { error: err.message, details: err.details ?? null },
                reason: 'Automatic renewal could not be priced',
                metadata: { alert: true, job: this.key },
              });
              return r;
            });
            logger.error({ alert: true, tenantId: tenant.id, err }, 'automatic renewal failed: subscription expired');
            out.renewalFailed++;
            out.expired++;
            if (tenantExpired) out.tenantsExpired++;
            continue;
          } catch (inner) {
            logger.error({ err: inner, tenantId: tenant.id }, 'expiry after failed renewal also failed');
          }
        }
        out.failed++;
        logger.error({ err, tenantId: tenant.id }, 'subscription expiry failed for organization');
      }
    }
    return out;
  }
}

/**
 * Nightly usage metering (C.2 #6): billable active user = a user with ≥1 successful login or synced action in the
 * billing period. Stored per organization and day in usage_daily (upsert → re-runs are idempotent), together with
 * totals and device builds for the Super Admin dashboard. Point-in-time figures (enabled modules, active sessions,
 * devices, builds) are only captured for yesterday / today; a backfill of an older day keeps what was stored (or
 * leaves them empty) instead of recording today's values for the past (C-L13).
 */
@Injectable()
export class UsageMeteringJob implements ScheduledJob {
  readonly key = 'usage.metering';
  readonly description = 'Computes daily usage (billable active users, devices, sync volume) per organization';
  readonly runAt = '01:30';

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    private readonly quotaAlerts: QuotaAlertsService,
  ) {}

  /** The day a run measures: SCHEDULE → yesterday (local), explicit asOf → that day. */
  static dayMeasured(ctx: JobContext, tenant: Tenant): IsoDay {
    return ctx.asOfFixed ? ctx.asOf : addDays(todayIn(tenant.timezone), -1);
  }

  async run(ctx: JobContext) {
    const tenants = await this.prisma.client.tenant.findMany({
      where: { status: { not: 'ARCHIVED' }, ...(ctx.tenantId ? { id: ctx.tenantId } : {}) },
    });
    let done = 0;
    let failed = 0;
    for (const tenant of tenants) {
      try {
        await this.measure(tenant, UsageMeteringJob.dayMeasured(ctx, tenant));
        // Quota threshold alerts (close-out E7) on current usage; check() logs and swallows its own failures.
        await this.quotaAlerts.check(tenant.id);
        done++;
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: tenant.id }, 'usage metering failed for organization');
      }
    }
    return { organizations: tenants.length, measured: done, failed, attempted: tenants.length };
  }

  async measure(tenant: Tenant, day: IsoDay) {
    const tz = tenant.timezone;
    const pointInTime = day >= addDays(todayIn(tz), -1);
    const modules = pointInTime ? await this.entitlements.subscriptionModules(tenant) : null;
    const next = addDays(day, 1);
    await this.prisma.withTenant(tenant.id, async (tx) => {
      const sub = await tx.tenantSubscription.findFirst({
        where: { startDate: { lte: dayToDate(day) }, endDate: { gte: dayToDate(day) } },
        orderBy: { startDate: 'desc' },
      });
      const periodStart = sub ? dateToDay(sub.startDate) : `${day.slice(0, 8)}01`;
      const active = (from: IsoDay) => tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(DISTINCT user_id)::bigint AS n FROM (
          SELECT user_id FROM login_history
           WHERE success AND user_id IS NOT NULL
             AND created_at >= (${from}::date::timestamp AT TIME ZONE ${tz})
             AND created_at <  (${next}::date::timestamp AT TIME ZONE ${tz})
          UNION
          SELECT user_id FROM processed_sync_operations
           WHERE created_at >= (${from}::date::timestamp AT TIME ZONE ${tz})
             AND created_at <  (${next}::date::timestamp AT TIME ZONE ${tz})
        ) a`;
      const [[period], [today], syncOps, completedVisits, totalUsers, enabledUsers, depth, existing] =
        await Promise.all([
          active(periodStart),
          active(day),
          tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM processed_sync_operations
           WHERE created_at >= (${day}::date::timestamp AT TIME ZONE ${tz})
             AND created_at <  (${next}::date::timestamp AT TIME ZONE ${tz})`,
          tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM visits
           WHERE deleted_at IS NULL
             AND completed_at >= (${day}::date::timestamp AT TIME ZONE ${tz})
             AND completed_at <  (${next}::date::timestamp AT TIME ZONE ${tz})`,
          tx.user.count(),
          tx.user.count({ where: { status: 'ACTIVE' } }),
          treeLevelSource.depthUsed(tx),
          tx.usageDaily.findUnique({ where: { tenantId_date: { tenantId: tenant.id, date: dayToDate(day) } } }),
        ]);
      let snapshot: {
        activeSessions: number;
        activeDevices: number;
        deviceBuilds: Prisma.InputJsonValue;
        modules: string[];
      };
      if (pointInTime) {
        const [sessions, devices] = await Promise.all([
          tx.session.count({ where: { revokedAt: null, expiresAt: { gt: new Date() } } }),
          tx.device.findMany({ where: { status: 'ACTIVE' }, select: { platform: true, appBuild: true } }),
        ]);
        const builds: Record<string, Record<string, number>> = {};
        for (const d of devices) {
          const p = d.platform.toLowerCase();
          const b = String(d.appBuild ?? 'unknown');
          builds[p] ??= {};
          builds[p][b] = (builds[p][b] ?? 0) + 1;
        }
        snapshot = {
          activeSessions: sessions,
          activeDevices: devices.length,
          deviceBuilds: builds,
          modules: modules ?? [],
        };
      } else {
        snapshot = {
          activeSessions: existing?.activeSessions ?? 0,
          activeDevices: existing?.activeDevices ?? 0,
          deviceBuilds: existing?.deviceBuilds ?? {},
          modules: existing?.modules ?? [],
        };
      }
      const data = {
        activeUsersPeriod: Number(period?.n ?? 0),
        activeUsersDay: Number(today?.n ?? 0),
        totalUsers,
        enabledUsers,
        hierarchyDepth: depth,
        // Phase 9 files service (closes GAPS "Storage metering", storage part)
        storageMb: Math.round((await storedBytes(tx)) / 1024 ** 2),
        syncOperations: Number(syncOps[0]?.n ?? 0),
        completedVisits: Number(completedVisits[0]?.n ?? 0),
        ...snapshot,
        periodStart: dayToDate(periodStart),
        computedAt: new Date(),
      };
      await tx.usageDaily.upsert({
        where: { tenantId_date: { tenantId: tenant.id, date: dayToDate(day) } },
        create: { tenantId: tenant.id, date: dayToDate(day), ...data },
        update: data,
      });
    });
  }
}

/**
 * Purges expired platform idempotency records (S-L8). Replays are only honoured for 24 h; after that the stored
 * response (which may contain personal data, e.g. the onboarding admin's contact) is deleted.
 */
@Injectable()
export class IdempotencyPurgeJob implements ScheduledJob {
  readonly key = 'platform.idempotency-purge';
  readonly description = 'Deletes expired platform idempotency records (stored responses older than 24 h)';
  readonly runAt = '03:00';

  constructor(private readonly prisma: PrismaService) {}

  async run() {
    const r = await this.prisma.client.platformIdempotencyRecord.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
    return { deleted: r.count, failed: 0, attempted: 1 };
  }
}
