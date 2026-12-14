import type { AppConfigResponse, AppPlatform } from '../contracts/app-config.js';

export type VersionDecision =
  | { kind: 'OK' }
  | { kind: 'RECOMMENDED_UPDATE' }
  | { kind: 'FORCE_UPDATE'; reason: 'BELOW_MINIMUM' | 'BLOCKED_BUILD' }
  | { kind: 'MAINTENANCE' };

export type PlatformPolicy = AppConfigResponse & { platform: AppPlatform };

/**
 * Pure decision used by AppVersionGuard (and mirrored by the mobile app). Integer build numbers only —
 * version strings are never compared. Force update outranks maintenance; a recommended update never blocks.
 */
export function decideVersion(build: number, p: PlatformPolicy): VersionDecision {
  if (!Number.isInteger(build) || build < p.minimumSupportedBuild)
    return { kind: 'FORCE_UPDATE', reason: 'BELOW_MINIMUM' };
  if (p.blockedBuilds.includes(build)) return { kind: 'FORCE_UPDATE', reason: 'BLOCKED_BUILD' };
  if (p.maintenanceMode) return { kind: 'MAINTENANCE' };
  if (build < p.latestBuild) return { kind: 'RECOMMENDED_UPDATE' };
  return { kind: 'OK' };
}
