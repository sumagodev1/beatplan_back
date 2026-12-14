import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { AppBuildHeader, AppPlatform, type AppConfigResponse } from '../contracts/app-config.js';
import { LanguageLabels } from '../contracts/common.js';
import { AppError } from '../common/errors/app-error.js';
import type { AppVersion } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { decideVersion, type PlatformPolicy, type VersionDecision } from './version-policy.js';

export type ClientApp = { platform: AppPlatform; build: number };

function toPolicy(row: AppVersion): PlatformPolicy {
  const message = LanguageLabels.safeParse(row.message);
  return {
    platform: row.platform,
    latestBuild: row.latestBuild,
    minimumSupportedBuild: row.minimumSupportedBuild,
    blockedBuilds: row.blockedBuilds,
    latestVersionName: row.latestVersionName,
    storeUrl: row.storeUrl,
    maintenanceMode: row.maintenanceMode,
    ...(row.message && message.success ? { message: message.data } : {}),
    configurationVersion: row.configurationVersion,
  };
}

/** Reads the Super Admin release catalogue (app_versions) with a short in-process cache. */
@Injectable()
export class AppVersionService {
  private cache = new Map<AppPlatform, { at: number; policy: PlatformPolicy | null }>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async getPolicy(platform: AppPlatform): Promise<PlatformPolicy | null> {
    const ttl = this.config.APP_VERSION_CACHE_SECONDS * 1000;
    const hit = this.cache.get(platform);
    if (hit && Date.now() - hit.at < ttl) return hit.policy;
    const row = await this.prisma.client.appVersion.findUnique({ where: { platform } });
    const policy = row ? toPolicy(row) : null;
    this.cache.set(platform, { at: Date.now(), policy });
    return policy;
  }

  clearCache(): void {
    this.cache.clear();
  }

  /** Parses X-App-Platform / X-App-Build. Returns null for non-mobile clients (no platform header). */
  parseClient(platformHeader: string | undefined, buildHeader: string | undefined): ClientApp | null {
    if (!platformHeader) return null;
    const platform = AppPlatform.safeParse(platformHeader.toLowerCase());
    if (!platform.success) {
      throw new AppError('VALIDATION_FAILED', 'X-App-Platform must be android or ios', [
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

  async getAppConfig(platform: AppPlatform): Promise<AppConfigResponse> {
    const policy = await this.getPolicy(platform);
    if (!policy) throw new AppError('NOT_FOUND', `No release configuration for platform ${platform}`);
    return policy;
  }

  /** Throws FORCE_UPDATE_REQUIRED (426) or MAINTENANCE_BLOCKED (503); recommended updates pass. */
  async enforce(client: ClientApp): Promise<VersionDecision> {
    const policy = await this.getPolicy(client.platform);
    if (!policy) return { kind: 'OK' }; // nothing configured for this platform yet → do not block
    const decision = decideVersion(client.build, policy);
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
    if (decision.kind === 'MAINTENANCE') {
      throw new AppError('MAINTENANCE_BLOCKED', 'Scheduled maintenance is in progress. Please try again later.', {
        message: policy.message ?? null,
      });
    }
    return decision;
  }
}
