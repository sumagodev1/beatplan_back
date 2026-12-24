import { Optional } from '@nestjs/common';
import { PlatformNotifier } from '../notifications/platform-notifier.js';
import { Injectable } from '@nestjs/common';
import { AppVersionService } from '../app-config/app-version.service.js';
import type { AppVersionCreateRequest, AppVersionRow, AppVersionUpdateRequest } from '../contracts/platform.js';
import { AppError } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { AppRelease, AppVersion, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlatformAuditService } from './platform-audit.service.js';

type PTx = Prisma.TransactionClient;

function row(r: AppRelease, p: AppVersion | null): AppVersionRow {
  return {
    id: r.id,
    platform: r.platform,
    versionName: r.versionName,
    buildNumber: r.buildNumber,
    releaseNotes: r.releaseNotes,
    storeUrl: r.storeUrl,
    minimumSupportedBuild: p?.minimumSupportedBuild ?? 0,
    latestBuild: p?.latestBuild ?? r.buildNumber,
    blockedBuilds: p?.blockedBuilds ?? [],
    deviceTimeRequiredFromBuild: p?.deviceTimeRequiredFromBuild ?? null,
    forceUpdate: r.forceUpdate,
    gracePeriodHours: r.gracePeriodHours,
    configurationVersion: p?.configurationVersion ?? 0,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const policySnapshot = (p: AppVersion | null) =>
  p && {
    latestBuild: p.latestBuild,
    minimumSupportedBuild: p.minimumSupportedBuild,
    blockedBuilds: p.blockedBuilds,
    deviceTimeRequiredFromBuild: p.deviceTimeRequiredFromBuild,
    latestVersionName: p.latestVersionName,
    storeUrl: p.storeUrl,
    configurationVersion: p.configurationVersion,
  };

/**
 * Super Admin release catalogue (S04-129..147). Each row is a published build (app_platform_versions); the
 * per-platform update policy (minimum / latest / blocked builds, store URL) lives in app_versions. Every change is
 * platform-audited and bumps configurationVersion so apps re-check on launch / resume.
 */
@Injectable()
export class AppVersionsAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    private readonly versions: AppVersionService,
    @Optional() private readonly notifier?: PlatformNotifier,
  ) {}

  async list(): Promise<AppVersionRow[]> {
    const [releases, policies] = await Promise.all([
      this.prisma.client.appRelease.findMany({ orderBy: [{ platform: 'asc' }, { buildNumber: 'desc' }] }),
      this.prisma.client.appVersion.findMany(),
    ]);
    const byPlatform = new Map(policies.map((p) => [p.platform, p]));
    return releases.map((r) => row(r, byPlatform.get(r.platform) ?? null));
  }

  private assertPolicy(min: number, latest: number) {
    if (min > latest) {
      throw new AppError('VALIDATION_FAILED', 'minimumSupportedBuild cannot be above latestBuild', [
        { path: 'minimumSupportedBuild', message: 'must be <= latestBuild' },
      ]);
    }
  }

  async create(input: AppVersionCreateRequest): Promise<AppVersionRow> {
    try {
      const result = await this.prisma.client.$transaction(async (tx) => {
        const before = await tx.appVersion.findUnique({ where: { platform: input.platform } });
        const latest = input.latestBuild ?? Math.max(before?.latestBuild ?? 0, input.buildNumber);
        const min = input.minimumSupportedBuild ?? before?.minimumSupportedBuild ?? input.buildNumber;
        this.assertPolicy(min, latest);
        const release = await tx.appRelease.create({
          data: {
            platform: input.platform,
            versionName: input.versionName,
            buildNumber: input.buildNumber,
            releaseNotes: input.releaseNotes ?? null,
            storeUrl: input.storeUrl,
            forceUpdate: input.forceUpdate,
            gracePeriodHours: input.gracePeriodHours ?? null,
          },
        });
        const isLatest = latest === input.buildNumber;
        const policyData = {
          latestBuild: latest,
          minimumSupportedBuild: min,
          ...(input.blockedBuilds ? { blockedBuilds: input.blockedBuilds } : {}),
          ...(input.deviceTimeRequiredFromBuild !== undefined
            ? { deviceTimeRequiredFromBuild: input.deviceTimeRequiredFromBuild }
            : {}),
          ...(isLatest || !before ? { latestVersionName: input.versionName, storeUrl: input.storeUrl } : {}),
        };
        const policy = before
          ? await tx.appVersion.update({
              where: { platform: input.platform },
              data: { ...policyData, configurationVersion: { increment: 1 } },
            })
          : await tx.appVersion.create({
              data: {
                platform: input.platform,
                latestVersionName: input.versionName,
                storeUrl: input.storeUrl,
                ...policyData,
              },
            });
        await this.audit.record(tx, {
          action: 'platform.app_version.created',
          entity: 'app_platform_version',
          entityId: release.id,
          before: { policy: policySnapshot(before) },
          after: { release: row(release, policy), policy: policySnapshot(policy) },
          reason: input.reason,
        });
        return row(release, policy);
      });
      this.versions.clearCache();
      if (result.buildNumber === result.latestBuild)
        await this.notifier?.fanOut(
          'platform.app_update',
          { version: input.versionName, platform: input.platform },
          null,
          `app-update:${input.platform}:${input.buildNumber}`,
        );
      return result;
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw new AppError('DUPLICATE', 'This build number already exists for the platform', {
          platform: input.platform,
          buildNumber: input.buildNumber,
        });
      }
      throw e;
    }
  }

  async update(id: string, input: AppVersionUpdateRequest): Promise<AppVersionRow> {
    const result = await this.prisma.client.$transaction(async (tx: PTx) => {
      const release = await tx.appRelease.findUnique({ where: { id } });
      if (!release) throw new AppError('NOT_FOUND', 'Release not found');
      const before = await tx.appVersion.findUnique({ where: { platform: release.platform } });
      const updated = await tx.appRelease.update({
        where: { id },
        data: {
          ...(input.versionName !== undefined ? { versionName: input.versionName } : {}),
          ...(input.releaseNotes !== undefined ? { releaseNotes: input.releaseNotes } : {}),
          ...(input.storeUrl !== undefined ? { storeUrl: input.storeUrl } : {}),
          ...(input.forceUpdate !== undefined ? { forceUpdate: input.forceUpdate } : {}),
          ...(input.gracePeriodHours !== undefined ? { gracePeriodHours: input.gracePeriodHours } : {}),
        },
      });
      const latest = input.latestBuild ?? before?.latestBuild ?? updated.buildNumber;
      const min = input.minimumSupportedBuild ?? before?.minimumSupportedBuild ?? 0;
      this.assertPolicy(min, latest);
      const isLatest = latest === updated.buildNumber;
      const policyData = {
        latestBuild: latest,
        minimumSupportedBuild: min,
        ...(input.blockedBuilds ? { blockedBuilds: input.blockedBuilds } : {}),
        ...(input.deviceTimeRequiredFromBuild !== undefined
          ? { deviceTimeRequiredFromBuild: input.deviceTimeRequiredFromBuild }
          : {}),
        ...(isLatest ? { latestVersionName: updated.versionName, storeUrl: updated.storeUrl } : {}),
      };
      const policy = before
        ? await tx.appVersion.update({
            where: { platform: release.platform },
            data: { ...policyData, configurationVersion: { increment: 1 } },
          })
        : await tx.appVersion.create({
            data: {
              platform: release.platform,
              latestVersionName: updated.versionName,
              storeUrl: updated.storeUrl,
              ...policyData,
            },
          });
      await this.audit.record(tx, {
        action: 'platform.app_version.updated',
        entity: 'app_platform_version',
        entityId: id,
        before: { release: row(release, before), policy: policySnapshot(before) },
        after: { release: row(updated, policy), policy: policySnapshot(policy) },
        metadata: { changed: Object.keys(input).filter((k) => k !== 'reason') },
        reason: input.reason,
      });
      return row(updated, policy);
    });
    this.versions.clearCache();
    return result;
  }
}
