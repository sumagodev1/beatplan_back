import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { z } from 'zod';
import type {
  EntitlementHistoryQuery,
  LevelQuotasUpdateRequest,
  OverridesUpdateRequest,
  UsageQuery,
} from '../contracts/quotas.js';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, todayIn } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import type { Tenant } from '../generated/prisma/client.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { loadAddonGrants, loadEntitlements } from './entitlement-loader.js';
import { EntitlementSyncService } from './entitlement-sync.service.js';
import { EntitlementService } from './entitlement.service.js';
import { type EffectiveEntitlements, enabledModules, resolveEntitlements } from './entitlements.js';
import { QuotaAlertsService } from './quota-alerts.service.js';
import { loadCurrentSubscription } from './subscription-view.js';
import { currentUsage, shownUsed, treeLevelSource, type TenantUsage, usedFor } from './usage.js';

type Actor = { type: 'PLATFORM_USER'; id: string };

const usageNow = (u: TenantUsage) => ({
  activeUsers: u.activeUsers,
  totalUsers: u.totalUsers,
  hierarchyDepthUsed: u.hierarchyDepthUsed,
  maxDevicesOfOneUser: u.maxDevicesOfOneUser,
  storageGb: u.storageGb,
});

const labelsOf = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};

function valueOf(e: EffectiveEntitlements, key: string): unknown {
  if (key in e.limits) return e.limits[key];
  if (key in e.modules) return e.modules[key];
  return e.features[key];
}

/**
 * Effective entitlements with their source layer, Super Admin overrides (C-22), per-level user quotas, entitlement
 * history, usage and the platform dashboard (SA-01 / SA-05 / SA-06).
 */
@Injectable()
export class QuotasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: EntitlementSyncService,
    private readonly entitlementService: EntitlementService,
    private readonly config: TenantConfigService,
    private readonly platformAudit: PlatformAuditService,
    private readonly audit: AuditService,
    private readonly quotaAlerts: QuotaAlertsService,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
  ) {}

  private async tenant(tenantId: string): Promise<Tenant> {
    const t = await this.prisma.client.tenant.findUnique({ where: { id: tenantId } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
    return t;
  }

  /** Level quotas with the active users per level — one grouped query, not one per level (C-L4). */
  private async levelQuotaRows(tx: Tx) {
    const [rows, counts] = await Promise.all([
      tx.tenantHierarchyQuota.findMany({ orderBy: [{ treeKey: 'asc' }, { levelOrder: 'asc' }] }),
      treeLevelSource.usersPerLevel(tx),
    ]);
    return rows.map((q) => ({
      treeKey: q.treeKey,
      levelOrder: q.levelOrder,
      levelName: q.levelName,
      maxUsersInLevel: q.maxUsersInLevel,
      maxUsersPerNode: q.maxUsersPerNode,
      maxChildNodes: q.maxChildNodes,
      usersAtLevel: counts.get(`${q.treeKey}:${q.levelOrder}`) ?? 0,
    }));
  }

  /**
   * Effective entitlements of one organization, each with its deciding layer (PLAN / ADDON / OVERRIDE) and catalogue
   * labels. `forOrganization` (GET /admin/entitlements): the Super Admin's override reasons are left out (D2 / L5).
   */
  async entitlements(tenantId: string, opts: { forOrganization?: boolean } = {}) {
    const tenant = await this.tenant(tenantId);
    const snap = await this.entitlementService.snapshot(tenant);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [catalogue, sub, overrides, usage, levelQuotas, alerts] = await Promise.all([
        tx.featureCatalogue.findMany({ where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] }),
        loadCurrentSubscription(tx, tenantId),
        tx.tenantEntitlementOverride.findMany({ orderBy: { featureKey: 'asc' } }),
        currentUsage(tx),
        this.levelQuotaRows(tx),
        this.quotaAlerts.open(tx),
      ]);
      const plan = sub
        ? await tx.planEntitlement.findMany({
            where: { planId: sub.planId },
            select: { featureKey: true, enabled: true, limitValue: true },
          })
        : [];
      const planKey = sub
        ? ((await tx.subscriptionPlan.findUnique({ where: { id: sub.planId }, select: { key: true } }))?.key ?? null)
        : null;
      const addons = sub ? await loadAddonGrants(tx, sub.id) : [];
      const planOnly = resolveEntitlements(catalogue, plan, [], []);
      const withAddons = resolveEntitlements(catalogue, plan, addons, []);
      const final = resolveEntitlements(catalogue, plan, addons, overrides);
      const items = catalogue.map((c) => {
        const v = valueOf(final, c.key);
        const kind = c.kind as 'MODULE' | 'LIMIT' | 'FEATURE';
        const source =
          JSON.stringify(v) !== JSON.stringify(valueOf(withAddons, c.key)) ||
          overrides.some((o) => o.featureKey === c.key)
            ? 'OVERRIDE'
            : JSON.stringify(valueOf(withAddons, c.key)) !== JSON.stringify(valueOf(planOnly, c.key))
              ? 'ADDON'
              : plan.some((p) => p.featureKey === c.key)
                ? 'PLAN'
                : 'NONE';
        const limit = kind === 'LIMIT' ? (v === undefined ? 0 : (v as number | null)) : null;
        return {
          key: c.key,
          kind,
          labels: labelsOf(c.labels),
          enabled: kind === 'LIMIT' ? limit === null || limit > 0 : v === true,
          limit,
          used: kind === 'LIMIT' ? shownUsed(c.key, usage) : null,
          source: source,
        };
      });
      return {
        tenantId,
        planKey,
        subscriptionStatus: sub?.status ?? null,
        subscriptionActive: snap.subscriptionActive,
        entitlementVersion: tenant.entitlementVersion,
        modules: snap.subscriptionActive ? enabledModules(final) : [],
        items,
        overrides: overrides.map((o) => ({
          featureKey: o.featureKey,
          enabled: o.enabled,
          limitValue: o.limitValue,
          unlimited: o.unlimited,
          ...(opts.forOrganization ? {} : { reason: o.reason }),
          updatedAt: o.updatedAt.toISOString(),
        })),
        levelQuotas,
        usage: usageNow(usage),
        alerts,
      };
    });
  }

  /**
   * Sets / removes per-tenant overrides. Changes that put usage over a limit, or switch off a module that holds data,
   * are refused with QUOTA_EXCEEDED (details.preflight) unless force + remediationPlan. Data is never deleted.
   */
  async updateOverrides(tenantId: string, input: z.infer<typeof OverridesUpdateRequest>, actor: Actor) {
    await this.tenant(tenantId);
    const kinds = new Map(
      (await this.prisma.client.featureCatalogue.findMany({ where: { isActive: true } })).map((f) => [f.key, f.kind]),
    );
    const seen = new Set<string>();
    for (const [i, o] of input.overrides.entries()) {
      const kind = kinds.get(o.featureKey);
      const path = `overrides.${i}`;
      const fail = (message: string) => new AppError('VALIDATION_FAILED', message, [{ path, message }]);
      if (!kind) throw fail('unknown feature key');
      if (seen.has(o.featureKey)) throw fail('duplicate feature key');
      seen.add(o.featureKey);
      if (o.remove) continue;
      if (kind === 'LIMIT') {
        if (o.enabled !== undefined) throw fail('LIMIT overrides use limitValue / unlimited');
        if (o.limitValue == null && !o.unlimited) throw fail('limitValue or unlimited is required');
      } else if (o.limitValue !== undefined || o.unlimited !== undefined || o.enabled === undefined) {
        throw fail('MODULE / FEATURE overrides use enabled');
      }
    }

    const { changed: changedKeys, pre } = await this.prisma.withTenant(tenantId, async (tx) => {
      const before = await this.sync.before(tx, tenantId);
      const priorRows = await tx.tenantEntitlementOverride.findMany({
        where: { featureKey: { in: [...seen] } },
      });
      for (const o of input.overrides) {
        if (o.remove) {
          await tx.tenantEntitlementOverride.deleteMany({ where: { featureKey: o.featureKey } });
          continue;
        }
        const data = {
          enabled: o.enabled ?? null,
          limitValue: o.unlimited ? null : (o.limitValue ?? null),
          unlimited: o.unlimited ?? false,
          reason: input.reason,
          updatedBy: actor.id,
        };
        await tx.tenantEntitlementOverride.upsert({
          where: { tenantId_featureKey: { tenantId, featureKey: o.featureKey } },
          create: { tenantId, featureKey: o.featureKey, ...data },
          update: data,
        });
      }
      const after = (await loadEntitlements(tx, tenantId)).entitlements;
      const pre = await this.preflight(tx, before, after);
      if (pre.violations.length && !input.force) {
        throw new AppError('QUOTA_EXCEEDED', 'The new limits are below current usage', { preflight: pre });
      }
      const changed = await this.sync.after(tx, tenantId, before, {
        source: 'OVERRIDE',
        reason: input.reason,
        actor,
      });
      const audit = {
        action: 'entitlements.overrides_updated',
        before: priorRows.map((r) => ({
          featureKey: r.featureKey,
          enabled: r.enabled,
          limitValue: r.limitValue,
          unlimited: r.unlimited,
        })),
        after: input.overrides,
      };
      await this.platformAudit.record(tx, {
        actorPlatformUserId: actor.id,
        action: `platform.${audit.action}`,
        entity: 'tenant_entitlement_override',
        entityId: tenantId,
        tenantId,
        before: audit.before,
        after: audit.after,
        reason: input.reason,
        metadata: {
          changedKeys: changed,
          ...(pre.violations.length ? { forced: true, remediationPlan: input.remediationPlan, preflight: pre } : {}),
        },
      });
      await this.audit.record(tx, {
        tenantId,
        action: audit.action,
        entity: 'tenant_entitlement_override',
        entityId: tenantId,
        before: audit.before,
        after: audit.after,
        reason: input.reason,
        metadata: { platformActorId: actor.id, changedKeys: changed },
      });
      return { changed, pre };
    });
    return { preflight: pre, changedKeys, entitlements: await this.entitlements(tenantId) };
  }

  private async preflight(tx: Tx, before: EffectiveEntitlements, after: EffectiveEntitlements) {
    const usage = await currentUsage(tx);
    const violations = [];
    for (const [key, limit] of Object.entries(after.limits)) {
      const exact = usedFor(key, usage);
      if (exact === null || limit === null || exact <= limit) continue;
      if (before.limits[key] !== null && (before.limits[key] ?? 0) <= limit) continue; // not lowered by this change
      const used = shownUsed(key, usage)!; // compared exactly above; shown as an integer (P10-T5)
      violations.push({
        featureKey: key,
        kind: 'LIMIT' as const,
        used,
        currentLimit: before.limits[key] ?? null,
        newLimit: limit,
        affected: `${used - limit} over the new limit of ${limit} (${key})`,
      });
    }
    const modulesLost = Object.keys(before.modules)
      .filter((k) => before.modules[k] && !after.modules[k])
      .sort();
    const modulesGained = Object.keys(after.modules)
      .filter((k) => after.modules[k] && !before.modules[k])
      .sort();
    for (const key of modulesLost) {
      const records = usage.moduleRecords[key] ?? 0;
      if (records > 0)
        violations.push({
          featureKey: key,
          kind: 'MODULE' as const,
          used: records,
          currentLimit: null,
          newLimit: null,
          affected: `${records} stored records become read-protected (kept, never deleted)`,
        });
    }
    return { ok: violations.length === 0, violations, modulesLost, modulesGained, dataDeleted: false as const };
  }

  // ── level quotas ──
  async levelQuotas(tenantId: string) {
    await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, (tx) => this.levelQuotaRows(tx));
  }

  async updateLevelQuotas(tenantId: string, input: z.infer<typeof LevelQuotasUpdateRequest>, actor: Actor) {
    const tenant = await this.tenant(tenantId);
    const seen = new Set<string>();
    for (const [i, q] of input.quotas.entries()) {
      const k = `${q.treeKey}:${q.levelOrder}`;
      if (seen.has(k))
        throw new AppError('VALIDATION_FAILED', 'Duplicate level', [{ path: `quotas.${i}`, message: 'duplicate' }]);
      seen.add(k);
      if (q.levelOrder > tenant.maxHierarchyLevels) {
        throw new AppError('HIERARCHY_LIMIT_EXCEEDED', 'Level is deeper than the hierarchy depth of the plan', {
          path: `quotas.${i}.levelOrder`,
          levelOrder: q.levelOrder,
          limit: tenant.maxHierarchyLevels,
          upgradeHint: true,
        });
      }
    }
    return this.prisma.withTenant(tenantId, async (tx) => {
      const before = await this.levelQuotaRows(tx);
      for (const [i, q] of input.quotas.entries()) {
        const used = await treeLevelSource.usersAtLevel(tx, q.treeKey, q.levelOrder);
        if (q.maxUsersInLevel != null && used > q.maxUsersInLevel) {
          throw new AppError('QUOTA_EXCEEDED', 'The level already has more active users than the new quota', {
            path: `quotas.${i}.maxUsersInLevel`,
            used,
            limit: q.maxUsersInLevel,
          });
        }
      }
      await tx.tenantHierarchyQuota.deleteMany({});
      if (input.quotas.length) {
        await tx.tenantHierarchyQuota.createMany({
          data: input.quotas.map((q) => ({
            tenantId,
            treeKey: q.treeKey,
            levelOrder: q.levelOrder,
            levelName: q.levelName ?? null,
            maxUsersInLevel: q.maxUsersInLevel ?? null,
            maxUsersPerNode: q.maxUsersPerNode ?? null,
            maxChildNodes: q.maxChildNodes ?? null,
          })),
        });
      }
      await tx.tenant.update({ where: { id: tenantId }, data: { entitlementVersion: { increment: 1 } } });
      await this.config.bump(tx, tenantId, {
        changeType: 'quotas.levels',
        reason: input.reason,
        actor: { type: 'PLATFORM_USER', id: actor.id },
      });
      const after = await this.levelQuotaRows(tx);
      await this.platformAudit.record(tx, {
        actorPlatformUserId: actor.id,
        action: 'platform.quotas.levels_updated',
        entity: 'tenant_hierarchy_quota',
        entityId: tenantId,
        tenantId,
        before,
        after,
        reason: input.reason,
      });
      await this.audit.record(tx, {
        tenantId,
        action: 'quotas.levels_updated',
        entity: 'tenant_hierarchy_quota',
        entityId: tenantId,
        before,
        after,
        reason: input.reason,
        metadata: { platformActorId: actor.id },
      });
      return after;
    });
  }

  // ── history / usage ──
  async history(tenantId: string, q: z.infer<typeof EntitlementHistoryQuery>) {
    await this.tenant(tenantId);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const where = q.featureKey ? { featureKey: q.featureKey } : {};
      const [rows, total] = await Promise.all([
        tx.entitlementHistory.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.entitlementHistory.count({ where }),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          featureKey: r.featureKey,
          previous: r.previous ?? null,
          next: r.next ?? null,
          source: r.source,
          reason: r.reason,
          effectiveDate: dateToDay(r.effectiveDate),
          actorType: r.actorType,
          actorPlatformUserId: r.actorPlatformUserId,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  async usage(tenantId: string, q: z.infer<typeof UsageQuery>) {
    const tenant = await this.tenant(tenantId);
    const to = q.to ?? todayIn(tenant.timezone);
    const from = q.from ?? addDays(to, -30);
    return this.prisma.withTenant(tenantId, async (tx) => {
      const [current, days] = await Promise.all([
        currentUsage(tx),
        tx.usageDaily.findMany({
          where: { date: { gte: dayToDate(from), lte: dayToDate(to) } },
          orderBy: { date: 'asc' },
        }),
      ]);
      return {
        current: usageNow(current),
        days: days.map((d) => ({
          date: dateToDay(d.date),
          activeUsersPeriod: d.activeUsersPeriod,
          activeUsersDay: d.activeUsersDay,
          totalUsers: d.totalUsers,
          enabledUsers: d.enabledUsers,
          activeSessions: d.activeSessions,
          activeDevices: d.activeDevices,
          hierarchyDepth: d.hierarchyDepth,
          storageMb: d.storageMb,
          apiCalls: d.apiCalls,
          syncOperations: d.syncOperations,
          deviceBuilds: d.deviceBuilds as Record<string, Record<string, number>>,
          modules: d.modules,
          periodStart: dateToDay(d.periodStart),
          computedAt: d.computedAt.toISOString(),
        })),
      };
    });
  }
}
