import { z } from 'zod';
import { LanguageLabels } from './common.js';

export const APP_PLATFORMS = ['android', 'ios'] as const;
export const AppPlatform = z.enum(APP_PLATFORMS);
export type AppPlatform = z.infer<typeof AppPlatform>;

/** Client headers (all mobile requests). */
export const APP_HEADERS = {
  platform: 'x-app-platform',
  version: 'x-app-version',
  build: 'x-app-build',
  organizationCode: 'x-organization-code',
  deviceId: 'x-device-id',
  requestId: 'x-request-id',
  idempotencyKey: 'idempotency-key',
} as const;

/** X-App-Build: Android versionCode / iOS CFBundleVersion — a non-negative integer. */
export const AppBuildHeader = z
  .string()
  .regex(/^\d{1,10}$/)
  .transform(Number);

/** GET /api/v1/app-config → data */
export const AppConfigResponse = z
  .object({
    platform: AppPlatform,
    latestBuild: z.number().int(),
    minimumSupportedBuild: z.number().int(),
    blockedBuilds: z.array(z.number().int()),
    latestVersionName: z.string(),
    storeUrl: z.string(),
    maintenanceMode: z.boolean(),
    message: LanguageLabels.optional(),
    configurationVersion: z.number().int(),
    /** Phase 10 (D-12): builds from this number must send `deviceTime` on sync push / GPS batches (absent = never) */
    deviceTimeRequiredFromBuild: z.number().int().nullable().optional(),
  })
  .meta({ id: 'AppConfigResponse' });
export type AppConfigResponse = z.infer<typeof AppConfigResponse>;

/** details of FORCE_UPDATE_REQUIRED (HTTP 426) */
export const ForceUpdateDetails = z
  .object({
    platform: AppPlatform,
    currentBuild: z.number().int(),
    minimumSupportedBuild: z.number().int(),
    latestBuild: z.number().int(),
    latestVersionName: z.string(),
    storeUrl: z.string(),
    reason: z.enum(['BELOW_MINIMUM', 'BLOCKED_BUILD']),
  })
  .meta({ id: 'ForceUpdateDetails' });
