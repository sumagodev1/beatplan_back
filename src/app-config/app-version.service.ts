import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { AppBuildHeader, AppPlatform, type AppConfigResponse } from '../contracts/app-config.js';
import { LanguageLabels } from '../contracts/common.js';
import { AppError } from '../common/errors/app-error.js';
import type { AppVersion } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SharedCache } from '../prisma/shared-cache.js';
import {
  type ActiveMaintenance,
  effectiveMinimumBuild,
  type MaintenanceTarget,
  pickMaintenance,
  toActiveMaintenance,
} from './maintenance.js';
import { decideVersion, type PlatformPolicy, type VersionDecision } from './version-policy.js';

export type ClientApp = { platform: AppPlatform; build: number };

function toPolicy(row: AppVersion, minimumSupportedBuild: number): PlatformPolicy {
  const message = LanguageLabels.safeParse(row.message);
  return {
    platform: row.platform,
    latestBuild: row.latestBuild,
    minimumSupportedBuild,
    blockedBuilds: row.blockedBuilds,
    latestVersionName: row.latestVersionName,
    storeUrl: row.storeUrl,
    maintenanceMode: row.maintenanceMode,
    ...(row.message && message.success ? { message: message.data } : {}),
    configurationVersion: row.configurationVersion,
    deviceTimeRequiredFromBuild: row.deviceTimeRequiredFromBuild ?? null,
  };
}

/**
 * Reads the Super Admin release policy (app_versions + forced releases in app_platform_versions) and the
 * maintenance windows, with a short in-process cache. Every value comes from data — nothing is hard-coded.
 */
@Injectable()
export class AppVersionService {
  private readonly policies: SharedCache<AppPlatform, PlatformPolicy | null>;
  private readonly windows: SharedCache<'windows', ActiveMaintenance[]>;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    const ttlMs = config.APP_VERSION_CACHE_SECONDS * 1000;
    this.policies = new SharedCache(prisma, {
      ttlMs,
      load: async (db, platform) => {
        const row = await db.appVersion.findUnique({ where: { platform } });
        if (!row) return null;
        const forced = await db.appRelease.findMany({
          where: { platform, forceUpdate: true },
          select: { buildNumber: true, forceUpdate: true, gracePeriodHours: true, createdAt: true },
        });
        return toPolicy(row, effectiveMinimumBuild(row.minimumSupportedBuild, forced));
      },
    });
    this.windows = new SharedCache(prisma, {
      ttlMs,
      load: async (db) => {
        const now = new Date();
        const rows = await db.maintenanceWindow.findMany({
          where: { disabledAt: null, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          orderBy: { createdAt: 'desc' },
        });
        return rows.map(toActiveMaintenance);
      },
    });
  }

  getPolicy(platform: AppPlatform): Promise<PlatformPolicy | null> {
    return this.policies.get(platform);
  }

  /** Active (started, not ended, not disabled) maintenance windows. */
  activeWindows(): Promise<ActiveMaintenance[]> {
    return this.windows.get('windows');
  }

  async maintenanceFor(target: MaintenanceTarget, tenantId?: string | null): Promise<ActiveMaintenance | null> {
    return pickMaintenance(await this.activeWindows(), target, tenantId);
  }

  clearCache(): void {
    this.policies.invalidate();
    this.windows.invalidate();
  }

  /** Parses X-App-Platform / X-App-Build. Returns null for non-mobile clients (no platform header or `web`). */
  parseClient(platformHeader: string | undefined, buildHeader: string | undefined): ClientApp | null {
    if (!platformHeader || platformHeader.trim().toLowerCase() === 'web') return null;
    const platform = AppPlatform.safeParse(platformHeader.trim().toLowerCase());
    if (!platform.success) {
      throw new AppError('VALIDATION_FAILED', 'X-App-Platform must be android, ios or web', [
        { path: 'X-App-Platform', message: 'invalid' },
      ]);
    }
    const build = AppBuildHeader.safeParse(buildHeader ?? '');
    if (!build.success) {
      throw new AppError('VALIDATION_FAILED', 'X-App-Build must be an integer build number', [
        { path: 'X-App-Build', message: 'invalid' },
      ]);
    }
    return { platform: platform.data, build: build.data };
  }

  /** Public app-config; a tenant-scoped window shows only when the caller names that tenant (org code header). */
  async getAppConfig(platform: AppPlatform, tenantId?: string | null): Promise<AppConfigResponse> {
    const policy = await this.getPolicy(platform);
    if (!policy) throw new AppError('NOT_FOUND', `No release configuration for platform ${platform}`);
    const window = await this.maintenanceFor(platform, tenantId);
    if (!window) return policy;
    return { ...policy, maintenanceMode: true, message: window.message };
  }

  /** Throws FORCE_UPDATE_REQUIRED (426) or MAINTENANCE_BLOCKED (503); recommended updates pass. */
  async enforce(client: ClientApp, tenantId?: string | null): Promise<VersionDecision> {
    const policy = await this.getPolicy(client.platform);
    const window = await this.maintenanceFor(client.platform, tenantId);
    if (!policy) {
      if (window) this.throwMaintenance(window.message, window);
      return { kind: 'OK' }; // nothing configured for this platform yet → do not block
    }
    const decision = decideVersion(client.build, { ...policy, maintenanceMode: policy.maintenanceMode || !!window });
    if (decision.kind === 'FORCE_UPDATE') {
      throw new AppError('FORCE_UPDATE_REQUIRED', 'This app version is no longer supported. Please update.', {
        platform: policy.platform,
        currentBuild: client.build,
        minimumSupportedBuild: policy.minimumSupportedBuild,
        latestBuild: policy.latestBuild,
        latestVersionName: policy.latestVersionName,
        storeUrl: policy.storeUrl,
        reason: decision.reason,
      });
    }
    if (decision.kind === 'MAINTENANCE') this.throwMaintenance(window?.message ?? policy.message ?? null, window);
    return decision;
  }

  /** Web clients: only maintenance windows that list `web` apply. */
  async enforceWeb(tenantId?: string | null): Promise<void> {
    const window = await this.maintenanceFor('web', tenantId);
    if (window) this.throwMaintenance(window.message, window);
  }

  /** Login endpoints: blocked only by an active window with allowLogin=false. */
  async assertLoginAllowed(target: MaintenanceTarget, tenantId: string): Promise<void> {
    const window = await this.maintenanceFor(target, tenantId);
    if (window && !window.allowLogin) this.throwMaintenance(window.message, window);
  }

  private throwMaintenance(message: unknown, window?: ActiveMaintenance | null): never {
    throw new AppError('MAINTENANCE_BLOCKED', 'Scheduled maintenance is in progress. Please try again later.', {
      message: message ?? null,
      ...(window ? { scope: window.scope, endsAt: window.endsAt?.toISOString() ?? null } : {}),
    });
  }

  /** Highest configurationVersion across platforms (clients compare it to decide a re-fetch). */
  async configurationVersion(platform?: AppPlatform): Promise<number> {
    if (platform) return (await this.getPolicy(platform))?.configurationVersion ?? 0;
    const agg = await this.prisma.db.appVersion.aggregate({ _max: { configurationVersion: true } });
    return agg._max.configurationVersion ?? 0;
  }
}
