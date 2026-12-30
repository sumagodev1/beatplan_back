import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type {
  DashboardQuery,
  LicenceUseRow,
  PlatformUsageDayRow,
  Rpt19Query,
  Rpt20Query,
  UsageReportQuery,
} from '../contracts/platform-admin.js';
import { AppError } from '../common/errors/app-error.js';
import { addDays, dateToDay, dayToDate, todayIn } from '../common/dates.js';
import { assertExportSize } from '../common/export/csv.js';
import { Prisma, type Tenant, type TenantStatus } from '../generated/prisma/client.js';
import { PLATFORM_VIEWER, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from './entitlement.service.js';
import { LIMIT_KEYS } from './entitlements.js';

/** A latest usage row older than this is stale (metering stopped) and not summed on the dashboard (C-L8). */
export const USAGE_STALE_DAYS = 3;

type TenantFilter = { planKey?: string; status?: TenantStatus; industry?: string; country?: string; q?: string };
type UsageRow = {
  tenant_id: string;
  date: Date;
  active_users_period: number;
  active_users_day: number;
  total_users: number;
  enabled_users: number;
  active_sessions: number;
  active_devices: number;
  hierarchy_depth: number;
  storage_mb: number;
  device_builds: Record<string, Record<string, number>> | null;
  modules: string[] | null;
};

type SubscriptionOfTenant = {
  tenant_id: string;
  key: string;
  name: string;
  status: string;
  start_date: string;
  end_date: string;
  payment_status: string;
  days_left: number;
};

const RPT19_DAYS = 30;
const REPORT_MAX_DAYS = 366;
/** "Over 80 %" of RPT-20 */
const NEAR_LIMIT_PCT = 80;
const pageFacts = (q: { page: number; pageSize: number }, total: number, whole: boolean) => ({
  page: q.page,
  pageSize: q.pageSize,
  total,
  hasMore: !whole && q.page * q.pageSize < total,
});

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const avg = (xs: number[]) => (xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const dayRange = (from?: string, to?: string) =>
  from || to
    ? { createdAt: { ...(from ? { gte: dayToDate(from) } : {}), ...(to ? { lt: dayToDate(addDays(to, 1)) } : {}) } }
    : {};

/**
 * Super Admin reports: the platform dashboard (SA-02, close-out E4 filters and extra blocks) and the usage / licence
 * report (close-out E2) with its CSV export (E8). Organization figures come from the latest usage_daily row of each
 * organization (nightly metering); limits from the effective entitlements (cached per organization).
 */
@Injectable()
export class PlatformReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: EntitlementService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Organizations matching the filters (null = no filter given → every organization). */
  private async filterTenants(tx: Tx, f: TenantFilter): Promise<string[] | null> {
    if (!f.planKey && !f.status && !f.industry && !f.country && !f.q) return null;
    const where: Prisma.TenantWhereInput = {
      ...(f.status ? { status: f.status } : {}),
      ...(f.industry ? { industry: { equals: f.industry, mode: 'insensitive' } } : {}),
      ...(f.country ? { country: f.country } : {}),
      ...(f.q
        ? {
            OR: [{ name: { contains: f.q, mode: 'insensitive' } }, { code: { contains: f.q, mode: 'insensitive' } }],
          }
        : {}),
    };
    if (f.planKey) {
      const plan = await tx.subscriptionPlan.findUnique({ where: { key: f.planKey }, select: { id: true } });
      const subs = plan
        ? await tx.tenantSubscription.findMany({
            where: { planId: plan.id, status: { in: ['TRIAL', 'ACTIVE'] } },
            select: { tenantId: true },
          })
        : [];
      where.id = { in: subs.map((s) => s.tenantId) };
    }
    return (await tx.tenant.findMany({ where, select: { id: true } })).map((t) => t.id);
  }

  /** Latest usage row per organization on or before `asOf` (optionally not older than `notBefore`). */
  private latestUsage(
    tx: Tx,
    asOf: string,
    ids: string[] | null,
    opts: { notBefore?: string; skipArchived?: boolean },
  ) {
    const idFilter = ids ? Prisma.sql`AND u.tenant_id = ANY(${ids}::uuid[])` : Prisma.empty;
    const fromFilter = opts.notBefore ? Prisma.sql`AND u.date >= ${opts.notBefore}::date` : Prisma.empty;
    const archived = opts.skipArchived ? Prisma.sql`AND t.status <> 'ARCHIVED'` : Prisma.empty;
    return tx.$queryRaw<UsageRow[]>`
      SELECT DISTINCT ON (u.tenant_id) u.tenant_id, u.date, u.active_users_period, u.active_users_day, u.total_users,
             u.enabled_users, u.active_sessions, u.active_devices, u.hierarchy_depth, u.storage_mb, u.device_builds,
             u.modules
        FROM usage_daily u JOIN tenants t ON t.id = u.tenant_id
       WHERE u.date <= ${asOf}::date ${fromFilter} ${idFilter} ${archived}
       ORDER BY u.tenant_id, u.date DESC`;
  }

  private async limitsOf(tenants: Tenant[]) {
    const out = new Map<string, Record<string, number | null>>();
    for (const t of tenants) out.set(t.id, (await this.entitlements.snapshot(t)).entitlements.limits);
    return out;
  }

  // ── E2 usage and licence report ──
  async usageReport(q: z.infer<typeof UsageReportQuery>, opts: { exportMax?: number } = {}) {
    const asOf = q.asOf ?? todayIn(this.config.JOBS_TIMEZONE);
    const data = await this.prisma.withPlatform(async (tx) => {
      const ids = await this.filterTenants(tx, { planKey: q.planKey, status: q.status, q: q.q });
      const tenants = await tx.tenant.findMany({
        where: ids ? { id: { in: ids } } : {},
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      if (opts.exportMax !== undefined) assertExportSize(tenants.length, opts.exportMax);
      const [usage, subs] = await Promise.all([
        this.latestUsage(
          tx,
          asOf,
          tenants.map((t) => t.id),
          {},
        ),
        tx.tenantSubscription.findMany({
          where: { tenantId: { in: tenants.map((t) => t.id) }, status: { in: ['TRIAL', 'ACTIVE'] } },
          select: { tenantId: true, planId: true },
        }),
      ]);
      const plans = new Map(
        (
          await tx.subscriptionPlan.findMany({
            where: { id: { in: [...new Set(subs.map((s) => s.planId))] } },
            select: { id: true, key: true, name: true },
          })
        ).map((p) => [p.id, p]),
      );
      return { tenants, usage, subs, plans };
    });
    const limits = await this.limitsOf(data.tenants);
    const usageBy = new Map(data.usage.map((u) => [u.tenant_id, u]));
    const planBy = new Map(data.subs.map((s) => [s.tenantId, data.plans.get(s.planId)]));
    const all = data.tenants.map((t) => {
      const u = usageBy.get(t.id);
      const l = limits.get(t.id) ?? {};
      const maxUsers = l[LIMIT_KEYS.maxUsers] ?? null;
      const activeUsers = Number(u?.enabled_users ?? 0);
      const plan = planBy.get(t.id);
      return {
        tenantId: t.id,
        orgCode: t.code,
        name: t.name,
        status: t.status,
        planKey: plan?.key ?? null,
        planName: plan?.name ?? null,
        activeUsers,
        totalUsers: Number(u?.total_users ?? 0),
        maxUsers,
        utilizationPct: maxUsers !== null && maxUsers > 0 ? round1((activeUsers * 100) / maxUsers) : null,
        devices: Number(u?.active_devices ?? 0),
        hierarchyDepthUsed: Number(u?.hierarchy_depth ?? 0),
        maxHierarchyLevels: t.maxHierarchyLevels,
        modulesEnabled: u?.modules?.length ?? 0,
        storageGb: round2(Number(u?.storage_mb ?? 0) / 1024),
        measuredOn: u ? dateToDay(u.date) : null,
      };
    });
    const totals = {
      organizations: all.length,
      activeUsers: all.reduce((n, r) => n + r.activeUsers, 0),
      totalUsers: all.reduce((n, r) => n + r.totalUsers, 0),
      licensedUsers: all.some((r) => r.maxUsers === null) ? null : all.reduce((n, r) => n + (r.maxUsers ?? 0), 0),
      devices: all.reduce((n, r) => n + r.devices, 0),
      storageGb: round2(all.reduce((n, r) => n + r.storageGb, 0)),
    };
    const paged = opts.exportMax !== undefined ? all : all.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
    return {
      totals,
      rows: paged,
      page: q.page,
      pageSize: q.pageSize,
      total: all.length,
      hasMore: opts.exportMax === undefined && q.page * q.pageSize < all.length,
      asOf,
    };
  }

  // ── RPT-19 Platform Usage: one row per organization and day ──
  async usageByDay(q: z.infer<typeof Rpt19Query>, opts: { exportMax?: number } = {}) {
    const to = q.to ?? addDays(todayIn(this.config.JOBS_TIMEZONE), -1);
    const from = q.from ?? addDays(to, -(RPT19_DAYS - 1));
    if (from > to || addDays(from, REPORT_MAX_DAYS) <= to)
      throw new AppError('VALIDATION_FAILED', `The period has 1 to ${REPORT_MAX_DAYS} days`, [
        { path: 'from', code: 'PERIOD', params: { max: REPORT_MAX_DAYS } },
      ]);
    return this.prisma.withPlatform(async (tx) => {
      const ids = await this.filterTenants(tx, q);
      // the plan of today, as in the usage report: a renewal moves the period of the same row, so older days have none
      const rows = Prisma.sql`
          FROM usage_daily u
          JOIN tenants t ON t.id = u.tenant_id
          LEFT JOIN tenant_subscriptions s ON s.tenant_id = u.tenant_id AND s.status IN ('TRIAL', 'ACTIVE')
          LEFT JOIN subscription_plans p ON p.id = s.plan_id
         WHERE u.date BETWEEN ${from}::date AND ${to}::date
           ${ids ? Prisma.sql`AND u.tenant_id = ANY(${ids}::uuid[])` : Prisma.empty}`;
      const [sum] = await tx.$queryRaw<{ n: number; organizations: number; visits: number | null }[]>`
        SELECT count(*)::int AS n, count(DISTINCT u.tenant_id)::int AS organizations,
               sum(u.completed_visits)::float8 AS visits ${rows}`;
      const total = sum!.n;
      if (opts.exportMax !== undefined) assertExportSize(total, opts.exportMax);
      const page =
        opts.exportMax !== undefined
          ? Prisma.empty
          : Prisma.sql`LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const data = await tx.$queryRaw<z.infer<typeof PlatformUsageDayRow>[]>`
        SELECT u.date::text AS date, u.tenant_id::text AS "tenantId", t.tenant_code AS "orgCode", t.name,
               p.key AS "planKey", p.name AS "planName", u.active_users_day AS "activeUsers",
               u.active_devices AS devices, u.completed_visits AS visits,
               round(u.storage_mb / 1024.0, 2)::float8 AS "storageGb", NULL::int AS "apiCalls" ${rows}
         ORDER BY u.date, t.name, u.tenant_id ${page}`;
      return {
        from,
        to,
        totals: { organizations: sum!.organizations, visits: sum!.visits },
        rows: data,
        ...pageFacts(q, total, opts.exportMax !== undefined),
      };
    });
  }

  // ── RPT-20 Subscription & Licence Utilisation: one row per organization ──
  async licenceUse(q: z.infer<typeof Rpt20Query>, opts: { exportMax?: number } = {}) {
    const asOf = todayIn(this.config.JOBS_TIMEZONE);
    const data = await this.prisma.withPlatform(async (tx) => {
      const ids = await this.filterTenants(tx, { planKey: q.planKey, status: q.status, q: q.q });
      const tenants = await tx.tenant.findMany({
        where: ids ? { id: { in: ids } } : {},
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      });
      const all = tenants.map((t) => t.id);
      const usage = await this.latestUsage(tx, asOf, all, {});
      const subs = await tx.$queryRaw<SubscriptionOfTenant[]>`
        SELECT DISTINCT ON (s.tenant_id) s.tenant_id, p.key, p.name, s.status::text AS status,
               s.start_date::text AS start_date, s.end_date::text AS end_date, s.payment_status::text AS payment_status,
               s.end_date - ${asOf}::date AS days_left
          FROM tenant_subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
         WHERE s.tenant_id = ANY(${all}::uuid[])
         ORDER BY s.tenant_id, (s.status IN ('TRIAL', 'ACTIVE')) DESC, s.start_date DESC, s.created_at DESC`;
      return { tenants, usage, subs };
    });
    const limits = await this.limitsOf(data.tenants);
    const usageBy = new Map(data.usage.map((u) => [u.tenant_id, u]));
    const subBy = new Map(data.subs.map((s) => [s.tenant_id, s]));
    const pct = (used: number, limit: number | null) =>
      limit !== null && limit > 0 ? round1((used * 100) / limit) : null;
    const all = data.tenants.map((t): z.infer<typeof LicenceUseRow> => {
      const u = usageBy.get(t.id);
      const s = subBy.get(t.id);
      const l = limits.get(t.id) ?? {};
      const usersUsed = Number(u?.enabled_users ?? 0);
      const usersLimit = l[LIMIT_KEYS.maxUsers] ?? null;
      const storageGb = Number(u?.storage_mb ?? 0) / 1024;
      const storageGbLimit = l[LIMIT_KEYS.storageGb] ?? null;
      return {
        tenantId: t.id,
        orgCode: t.code,
        name: t.name,
        status: t.status,
        planKey: s?.key ?? null,
        planName: s?.name ?? null,
        subscriptionStatus: s?.status ?? null,
        startDate: s?.start_date ?? null,
        endDate: s?.end_date ?? null,
        daysLeft: s?.days_left ?? null,
        usersUsed,
        usersLimit,
        usersPct: pct(usersUsed, usersLimit),
        levelsUsed: Number(u?.hierarchy_depth ?? 0),
        levelsLimit: t.maxHierarchyLevels,
        storageGbUsed: round2(storageGb),
        storageGbLimit,
        storagePct: pct(storageGb, storageGbLimit),
        paymentStatus: s?.payment_status ?? null,
        measuredOn: u ? dateToDay(u.date) : null,
      };
    });
    const found =
      q.over80 === 'true'
        ? all.filter((r) => (r.usersPct ?? 0) > NEAR_LIMIT_PCT || (r.storagePct ?? 0) > NEAR_LIMIT_PCT)
        : all;
    if (opts.exportMax !== undefined) assertExportSize(found.length, opts.exportMax);
    return {
      asOf,
      rows: opts.exportMax !== undefined ? found : found.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
      ...pageFacts(q, found.length, opts.exportMax !== undefined),
    };
  }

  // ── Dashboard (SA-02 + E4) ──
  /**
   * "Today" is the platform business day (JOBS_TIMEZONE). Usage figures take the latest usage_daily row of each
   * organization that is not ARCHIVED and is ≤ USAGE_STALE_DAYS old (C-L8). Organization filters (plan, status,
   * industry, country) narrow every block; from / to bound recent activity and security alerts. PLATFORM_SUPPORT sees
   * aggregates only (no audit rows / security events).
   */
  async dashboard(q: z.infer<typeof DashboardQuery>, callerRoles: string[]) {
    const today = todayIn(this.config.JOBS_TIMEZONE);
    const horizon = addDays(today, 30);
    const showLogs = callerRoles.some((r) => r === SUPER_ADMIN || r === PLATFORM_VIEWER);
    const base = await this.prisma.withPlatform(async (tx) => {
      const ids = await this.filterTenants(tx, q);
      const inTenants = ids ? { tenantId: { in: ids } } : {};
      const [byStatus, plans, maintenance, subs, expiring, overdue, latest, policies, tenants] = await Promise.all([
        tx.tenant.groupBy({ by: ['status'], where: ids ? { id: { in: ids } } : {}, _count: { _all: true } }),
        tx.subscriptionPlan.findMany({ select: { id: true, key: true } }),
        tx.maintenanceWindow.count({
          where: { disabledAt: null, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] },
        }),
        tx.tenantSubscription.groupBy({ by: ['planId', 'status'], where: inTenants, _count: { _all: true } }),
        tx.tenantSubscription.findMany({
          where: { ...inTenants, status: { in: ['TRIAL', 'ACTIVE'] }, endDate: { lte: dayToDate(horizon) } },
          orderBy: { endDate: 'asc' },
          take: 100,
        }),
        // organizations, not subscription rows: an expired or replaced subscription that stayed OVERDUE is history, and a
        // plan change must not count one organization twice (B10). The subscription of an organization is the one RPT-20
        // shows: the current one, else the latest.
        tx.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM (
            SELECT DISTINCT ON (s.tenant_id) s.payment_status
              FROM tenant_subscriptions s
             WHERE ${ids ? Prisma.sql`s.tenant_id = ANY(${ids}::uuid[])` : Prisma.sql`TRUE`}
             ORDER BY s.tenant_id, (s.status IN ('TRIAL', 'ACTIVE')) DESC, s.start_date DESC, s.created_at DESC
          ) x WHERE x.payment_status = 'OVERDUE'`.then((r) => r[0]?.n ?? 0),
        this.latestUsage(tx, today, ids, { notBefore: addDays(today, -USAGE_STALE_DAYS), skipArchived: true }),
        tx.appVersion.findMany({ select: { platform: true, minimumSupportedBuild: true, blockedBuilds: true } }),
        tx.tenant.findMany({ where: { ...(ids ? { id: { in: ids } } : {}), status: { not: 'ARCHIVED' } } }),
      ]);
      const names = new Map(
        (
          await tx.tenant.findMany({
            where: { id: { in: expiring.map((s) => s.tenantId) } },
            select: { id: true, code: true, name: true },
          })
        ).map((t) => [t.id, t]),
      );
      return { byStatus, plans, maintenance, subs, expiring, overdue, latest, policies, tenants, names };
    });
    const planKey = new Map(base.plans.map((p) => [p.id, p.key]));
    const builds: Record<string, Record<string, number>> = {};
    for (const row of base.latest) {
      for (const [platform, byBuild] of Object.entries(row.device_builds ?? {})) {
        builds[platform] ??= {};
        for (const [b, n] of Object.entries(byBuild)) builds[platform][b] = (builds[platform][b] ?? 0) + n;
      }
    }
    const lastDate = base.latest.reduce<Date | null>((m, r) => (!m || r.date > m ? r.date : m), null);
    const sum = (f: (r: UsageRow) => number) => base.latest.reduce((n, r) => n + Number(f(r)), 0);

    // Utilization: averages over organizations with a usage row and a finite, positive limit.
    const tenantBy = new Map(base.tenants.map((t) => [t.id, t]));
    const measured = base.tenants.filter((t) => base.latest.some((u) => u.tenant_id === t.id));
    const limits = await this.limitsOf(measured);
    const usersPct: number[] = [];
    const hierarchyPct: number[] = [];
    const storagePct: number[] = [];
    for (const u of base.latest) {
      const t = tenantBy.get(u.tenant_id);
      const l = limits.get(u.tenant_id);
      if (!t || !l) continue;
      const mu = l[LIMIT_KEYS.maxUsers];
      if (mu !== null && mu !== undefined && mu > 0) usersPct.push((Number(u.enabled_users) * 100) / mu);
      if (t.maxHierarchyLevels > 0) hierarchyPct.push((Number(u.hierarchy_depth) * 100) / t.maxHierarchyLevels);
      const sg = l[LIMIT_KEYS.storageGb];
      if (sg !== null && sg !== undefined && sg > 0) storagePct.push((Number(u.storage_mb) * 100) / 1024 / sg);
    }

    // Module adoption: current subscription modules of every non-archived organization in the filter (security audit 2
    // I4: never narrowed by the organization’s own module switches).
    const adoption = new Map<string, number>();
    for (const t of base.tenants) {
      for (const m of await this.entitlements.subscriptionModules(t)) adoption.set(m, (adoption.get(m) ?? 0) + 1);
    }

    // Force-update compliance: active devices on a build ≥ the platform minimum and not blocked.
    const policy = new Map(base.policies.map((p) => [p.platform.toLowerCase(), p]));
    let devices = 0;
    let onSupported = 0;
    for (const [platform, byBuild] of Object.entries(builds)) {
      const p = policy.get(platform.toLowerCase());
      for (const [b, n] of Object.entries(byBuild)) {
        devices += n;
        const build = Number(b);
        if (p && Number.isInteger(build) && build >= p.minimumSupportedBuild && !p.blockedBuilds.includes(build)) {
          onSupported += n;
        }
      }
    }

    const [activity, alerts] = showLogs
      ? await Promise.all([
          this.prisma.client.platformAuditLog.findMany({
            where: dayRange(q.from, q.to),
            orderBy: { createdAt: 'desc' },
            take: 10,
          }),
          this.prisma.client.platformSecurityEvent.findMany({
            where: dayRange(q.from, q.to),
            orderBy: { createdAt: 'desc' },
            take: 10,
          }),
        ])
      : [[], []];
    const userIds = [
      ...new Set(
        [...activity.map((a) => a.actorPlatformUserId), ...alerts.map((a) => a.platformUserId)].filter(
          (x): x is string => !!x,
        ),
      ),
    ];
    const userNames = new Map(
      userIds.length
        ? (
            await this.prisma.client.platformUser.findMany({
              where: { id: { in: userIds } },
              select: { id: true, fullName: true },
            })
          ).map((u) => [u.id, u.fullName])
        : [],
    );

    return {
      tenantsByStatus: Object.fromEntries(base.byStatus.map((s) => [s.status, s._count._all])),
      subscriptionsByPlan: base.subs
        .map((s) => ({ planKey: planKey.get(s.planId) ?? 'UNKNOWN', status: s.status, count: s._count._all }))
        .sort((a, b) => a.planKey.localeCompare(b.planKey) || a.status.localeCompare(b.status)),
      expiringIn30Days: base.expiring.map((s) => ({
        tenantId: s.tenantId,
        code: base.names.get(s.tenantId)?.code ?? '',
        name: base.names.get(s.tenantId)?.name ?? '',
        planKey: planKey.get(s.planId) ?? 'UNKNOWN',
        status: s.status,
        endDate: dateToDay(s.endDate),
        autoRenew: s.autoRenew,
        paymentStatus: s.paymentStatus,
      })),
      paymentsOverdue: base.overdue,
      usage: {
        date: lastDate ? dateToDay(lastDate) : null,
        billableActiveUsers: sum((r) => r.active_users_period),
        activeUsersDay: sum((r) => r.active_users_day),
        activeDevices: sum((r) => r.active_devices),
        deviceBuilds: builds,
      },
      openMaintenanceWindows: base.maintenance,
      generatedAt: new Date().toISOString(),
      users: { total: sum((r) => r.total_users), active: sum((r) => r.enabled_users) },
      activeSessions: sum((r) => r.active_sessions),
      utilization: { usersPct: avg(usersPct), hierarchyPct: avg(hierarchyPct), storagePct: avg(storagePct) },
      moduleAdoption: [...adoption.entries()]
        .map(([moduleKey, organizations]) => ({ moduleKey, organizations }))
        .sort((a, b) => b.organizations - a.organizations || a.moduleKey.localeCompare(b.moduleKey)),
      recentActivity: activity.map((a) => ({
        id: a.id,
        action: a.action,
        entity: a.entity,
        entityId: a.entityId,
        tenantId: a.tenantId,
        actorPlatformUserId: a.actorPlatformUserId,
        actorName: a.actorPlatformUserId ? (userNames.get(a.actorPlatformUserId) ?? null) : null,
        reason: a.reason,
        createdAt: a.createdAt.toISOString(),
      })),
      securityAlerts: alerts.map((e) => ({
        id: e.id,
        type: e.type,
        platformUserId: e.platformUserId,
        platformUserName: e.platformUserId ? (userNames.get(e.platformUserId) ?? null) : null,
        ip: e.ip,
        createdAt: e.createdAt.toISOString(),
      })),
      forceUpdateCompliance: {
        devices,
        onSupportedBuild: onSupported,
        pct: devices > 0 ? round1((onSupported * 100) / devices) : null,
      },
    };
  }
}
