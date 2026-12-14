import { Injectable } from '@nestjs/common';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { NotificationAdapter } from '../common/notify/notification.adapter.js';
import type { Prisma, Tenant } from '../generated/prisma/client.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TenantLifecycleService } from '../tenants/tenant-lifecycle.service.js';
import { EntitlementService } from './entitlement.service.js';
import { remindersDue } from './reminders.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { interimLevelSource } from './usage.js';

const SYSTEM = { type: 'SYSTEM' } as const;

async function tenantsById(prisma: PrismaService, ids: string[]): Promise<Map<string, Tenant>> {
  const rows = await prisma.client.tenant.findMany({ where: { id: { in: ids } } });
  return new Map(rows.map((t) => [t.id, t]));
}

/** Orgs' local business date unless the run was given an explicit date. */
const dayFor = (ctx: JobContext, tenant: Tenant): IsoDay => (ctx.asOfFixed ? ctx.asOf : todayIn(tenant.timezone));

/**
 * Renewal reminders 30 / 15 / 7 / 1 days before the end of the current period (platform setting billing.policy
 * renewalReminderDays). One row per (subscription, period end, offset) — re-runs never send twice; after missed runs
 * only the latest due reminder is sent (reminders.ts).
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
  ) {}

  async run(ctx: JobContext) {
    const policy = await this.subscriptions.billingPolicy();
    const subs = await this.prisma.withPlatform((tx) =>
      tx.tenantSubscription.findMany({ where: { status: { in: ['TRIAL', 'ACTIVE'] } } }),
    );
    const tenants = await tenantsById(
      this.prisma,
      subs.map((s) => s.tenantId),
    );
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    for (const sub of subs) {
      const tenant = tenants.get(sub.tenantId);
      if (!tenant || tenant.status === 'ARCHIVED') continue;
      const today = dayFor(ctx, tenant);
      const end = dateToDay(sub.endDate);
      try {
        await this.prisma.withTenant(tenant.id, async (tx) => {
          const handled = await tx.renewalReminder.findMany({
            where: { subscriptionId: sub.id, periodEnd: sub.endDate },
            select: { daysBefore: true },
          });
          const d = remindersDue(end, today, policy.renewalReminderDays, new Set(handled.map((h) => h.daysBefore)));
          for (const days of d.skip) {
            await tx.renewalReminder.create({
              data: {
                tenantId: tenant.id,
                subscriptionId: sub.id,
                periodEnd: sub.endDate,
                daysBefore: days,
                dueOn: dayToDate(addDays(end, -days)),
                status: 'SKIPPED',
              },
            });
            skipped++;
          }
          if (d.send === null) return;
          // Contact e-mail of the organization; else the first user (the Org Admin created by onboarding).
          const admin = await tx.user.findFirst({
            where: { email: { not: null }, status: 'ACTIVE' },
            orderBy: { createdAt: 'asc' },
            select: { email: true },
          });
          const to = tenant.contactEmail ?? admin?.email ?? null;
          let status = 'SENT';
          if (!to) status = 'FAILED';
          else {
            try {
              await this.notifier.send({
                tenantId: tenant.id,
                channel: 'EMAIL',
                to,
                template: 'subscription.renewal_reminder',
                subject: `Your Beatplan subscription ends in ${d.send} day${d.send === 1 ? '' : 's'}`,
                text: `The subscription of ${tenant.name} ends on ${end}. Please contact Sumago to renew.`,
                data: { tenantCode: tenant.code, periodEnd: end, daysBefore: d.send, status: sub.status },
              });
            } catch (err) {
              logger.warn({ err, tenantId: tenant.id }, 'renewal reminder delivery failed');
              status = 'FAILED';
            }
          }
          await tx.renewalReminder.create({
            data: {
              tenantId: tenant.id,
              subscriptionId: sub.id,
              periodEnd: sub.endDate,
              daysBefore: d.send,
              dueOn: dayToDate(addDays(end, -d.send)),
              status,
              recipient: to,
            },
          });
          if (status === 'SENT') sent++;
          else failed++;
        });
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: tenant.id }, 'renewal reminder job failed for organization');
      }
    }
    return { subscriptions: subs.length, sent, failed, skipped };
  }
}

/**
 * Period end handling (day after end + graceDays): auto-renewing paid / waived subscriptions roll over to the next
 * period (scheduled plan changes apply — C.1 #7); everything else expires and the organization moves to EXPIRED through
 * the lifecycle state machine (sessions revoked, data kept read-only — C.2 #14).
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
  ) {}

  async run(ctx: JobContext) {
    const policy = await this.subscriptions.billingPolicy();
    const subs = await this.prisma.withPlatform((tx) =>
      tx.tenantSubscription.findMany({ where: { status: { in: ['TRIAL', 'ACTIVE'] } } }),
    );
    const tenants = await tenantsById(
      this.prisma,
      subs.map((s) => s.tenantId),
    );
    const out = { checked: subs.length, renewed: 0, expired: 0, tenantsExpired: 0, failed: 0 };
    for (const sub of subs) {
      const tenant = tenants.get(sub.tenantId);
      if (!tenant) continue;
      const today = dayFor(ctx, tenant);
      if (today <= addDays(dateToDay(sub.endDate), policy.graceDays)) continue;
      try {
        await this.prisma.withTenant(tenant.id, async (tx) => {
          const renewable =
            sub.autoRenew &&
            (sub.paymentStatus === 'PAID' || sub.paymentStatus === 'WAIVED') &&
            (sub.status === 'ACTIVE' || sub.scheduledPlanId !== null);
          if (renewable) {
            await this.subscriptions.rolloverInTx(tx, tenant, sub, SYSTEM, 'Automatic renewal at period end');
            out.renewed++;
            return;
          }
          await this.subscriptions.expireInTx(tx, tenant, sub, SYSTEM, 'Subscription period ended without renewal');
          out.expired++;
          if (tenant.status === 'TRIAL' || tenant.status === 'ACTIVE') {
            await this.lifecycle.changeStatusInTx(tx, tenant.id, tenant.status, 'EXPIRED', 'Subscription expired', {
              type: 'SYSTEM',
              job: this.key,
            });
            out.tenantsExpired++;
          }
        });
      } catch (err) {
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
 * totals and device builds for the Super Admin dashboard.
 */
@Injectable()
export class UsageMeteringJob implements ScheduledJob {
  readonly key = 'usage.metering';
  readonly description = 'Computes daily usage (billable active users, devices, sync volume) per organization';
  readonly runAt = '01:30';

  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
  ) {}

  /** The day a run measures: SCHEDULE → yesterday (local), explicit asOf → that day. */
  static dayMeasured(ctx: JobContext, tenant: Tenant): IsoDay {
    return ctx.asOfFixed ? ctx.asOf : addDays(todayIn(tenant.timezone), -1);
  }

  async run(ctx: JobContext) {
    const tenants = await this.prisma.client.tenant.findMany({ where: { status: { not: 'ARCHIVED' } } });
    let done = 0;
    let failed = 0;
    for (const tenant of tenants) {
      try {
        await this.measure(tenant, UsageMeteringJob.dayMeasured(ctx, tenant));
        done++;
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: tenant.id }, 'usage metering failed for organization');
      }
    }
    return { organizations: tenants.length, measured: done, failed };
  }

  async measure(tenant: Tenant, day: IsoDay) {
    const modules = await this.entitlements.enabledModules(tenant);
    const tz = tenant.timezone;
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
      const [[period], [today], syncOps, totalUsers, enabledUsers, sessions, devices, depth] = await Promise.all([
        active(periodStart),
        active(day),
        tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM processed_sync_operations
           WHERE created_at >= (${day}::date::timestamp AT TIME ZONE ${tz})
             AND created_at <  (${next}::date::timestamp AT TIME ZONE ${tz})`,
        tx.user.count(),
        tx.user.count({ where: { status: 'ACTIVE' } }),
        tx.session.count({ where: { revokedAt: null, expiresAt: { gt: new Date() } } }),
        tx.device.findMany({ where: { status: 'ACTIVE' }, select: { platform: true, appBuild: true } }),
        interimLevelSource.depthUsed(tx),
      ]);
      const builds: Record<string, Record<string, number>> = {};
      for (const d of devices) {
        const p = d.platform.toLowerCase();
        const b = String(d.appBuild ?? 'unknown');
        builds[p] ??= {};
        builds[p][b] = (builds[p][b] ?? 0) + 1;
      }
      const data = {
        activeUsersPeriod: Number(period?.n ?? 0),
        activeUsersDay: Number(today?.n ?? 0),
        totalUsers,
        enabledUsers,
        activeSessions: sessions,
        activeDevices: devices.length,
        hierarchyDepth: depth,
        syncOperations: Number(syncOps[0]?.n ?? 0),
        deviceBuilds: builds as Prisma.InputJsonValue,
        modules,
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
