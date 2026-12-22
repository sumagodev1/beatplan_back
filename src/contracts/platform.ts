import { z } from 'zod';
import { AppPlatform } from './app-config.js';
import { Email, Password } from './auth.js';
import { LanguageLabels } from './common.js';

/** Platform (Super Admin) boundary — docs/generated/PHASE2_CONTRACT.md §2. */
export const PlatformLoginRequest = z
  .object({
    email: Email,
    password: Password,
    mfaCode: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
  })
  .meta({ id: 'PlatformLoginRequest' });
export const PlatformUserInfo = z
  .object({ id: z.uuid(), name: z.string(), email: z.string(), roles: z.array(z.string()) })
  .meta({ id: 'PlatformUserInfo' });
export const PlatformTokenResponse = z
  .object({
    accessToken: z.string(),
    refreshToken: z.string(),
    expiresIn: z.number().int(),
    user: PlatformUserInfo,
  })
  .meta({ id: 'PlatformTokenResponse' });
export type PlatformTokenResponse = z.infer<typeof PlatformTokenResponse>;
export const PlatformRefreshRequest = z
  .object({ refreshToken: z.string().min(10).max(512) })
  .meta({ id: 'PlatformRefreshRequest' });
export const PlatformSessionInfo = z
  .object({
    id: z.uuid(),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    current: z.boolean(),
  })
  .meta({ id: 'PlatformSessionInfo' });
export const PlatformSessionList = z.array(PlatformSessionInfo).meta({ id: 'PlatformSessionList' });
export const PlatformForgotRequest = z.object({ email: Email }).meta({ id: 'PlatformForgotRequest' });
export const PlatformForgotResponse = z.object({ sent: z.literal(true) }).meta({ id: 'PlatformForgotResponse' });
export const PlatformResetRequest = z
  .object({ token: z.string().min(20).max(256), newPassword: Password })
  .meta({ id: 'PlatformResetRequest' });

// ── App versions catalogue ──
const Build = z.number().int().nonnegative().max(2_000_000_000);
/**
 * Audit reason of release / maintenance changes (stored in platform_audit_logs.reason). Required, 5–500 characters
 * (close-out E9, P3-B9).
 */
const AuditReason = z.string().trim().min(5).max(500);

export const AppVersionCreateRequest = z
  .object({
    platform: AppPlatform,
    versionName: z.string().trim().min(1).max(32),
    buildNumber: Build,
    releaseNotes: z.string().max(5000).optional(),
    storeUrl: z.url().max(1000),
    minimumSupportedBuild: Build.optional(),
    latestBuild: Build.optional(),
    blockedBuilds: z.array(Build).max(500).optional(),
    /** Phase 10 (D-12): builds from this number must send `deviceTime` (null = not required) — platform policy */
    deviceTimeRequiredFromBuild: Build.nullable().optional(),
    forceUpdate: z.boolean().default(false),
    gracePeriodHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 90)
      .optional(),
    reason: AuditReason,
  })
  .strict()
  .meta({ id: 'AppVersionCreateRequest' });
export type AppVersionCreateRequest = z.infer<typeof AppVersionCreateRequest>;
export const AppVersionUpdateRequest = z
  .object({
    versionName: z.string().trim().min(1).max(32).optional(),
    releaseNotes: z.string().max(5000).nullable().optional(),
    storeUrl: z.url().max(1000).optional(),
    minimumSupportedBuild: Build.optional(),
    latestBuild: Build.optional(),
    blockedBuilds: z.array(Build).max(500).optional(),
    deviceTimeRequiredFromBuild: Build.nullable().optional(),
    forceUpdate: z.boolean().optional(),
    gracePeriodHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 90)
      .nullable()
      .optional(),
    reason: AuditReason,
  })
  .strict()
  .refine((o) => Object.keys(o).some((k) => k !== 'reason'), 'At least one field is required')
  .meta({ id: 'AppVersionUpdateRequest' });
export type AppVersionUpdateRequest = z.infer<typeof AppVersionUpdateRequest>;
export const AppVersionRow = z
  .object({
    id: z.uuid(),
    platform: AppPlatform,
    versionName: z.string(),
    buildNumber: z.number().int(),
    releaseNotes: z.string().nullable(),
    storeUrl: z.string(),
    minimumSupportedBuild: z.number().int(),
    latestBuild: z.number().int(),
    blockedBuilds: z.array(z.number().int()),
    /** Phase 10: platform policy — builds from this number must send `deviceTime` (null = not required) */
    deviceTimeRequiredFromBuild: z.number().int().nullable().optional(),
    forceUpdate: z.boolean(),
    gracePeriodHours: z.number().int().nullable(),
    configurationVersion: z.number().int(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .meta({ id: 'AppVersionRow' });
export type AppVersionRow = z.infer<typeof AppVersionRow>;
export const AppVersionList = z.array(AppVersionRow).meta({ id: 'AppVersionList' });

// ── Maintenance ──
export const MAINTENANCE_PLATFORMS = ['android', 'ios', 'web'] as const;
export const MaintenancePlatform = z.enum(MAINTENANCE_PLATFORMS);
export const MaintenanceEnableRequest = z
  .object({
    scope: z.enum(['GLOBAL', 'TENANT']),
    tenantId: z.uuid().optional(),
    platforms: z.array(MaintenancePlatform).min(1),
    message: LanguageLabels.refine((m) => !!m.en, 'message.en is required'),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }).optional(),
    allowLogin: z.boolean(),
    reason: AuditReason,
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.scope === 'TENANT' && !o.tenantId)
      ctx.addIssue({ code: 'custom', path: ['tenantId'], message: 'required for TENANT scope' });
    if (o.scope === 'GLOBAL' && o.tenantId)
      ctx.addIssue({ code: 'custom', path: ['tenantId'], message: 'not allowed for GLOBAL scope' });
    if (o.endsAt && new Date(o.endsAt) <= new Date(o.startsAt))
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'must be after startsAt' });
  })
  .meta({ id: 'MaintenanceEnableRequest' });
export type MaintenanceEnableRequest = z.infer<typeof MaintenanceEnableRequest>;
export const MaintenanceDisableRequest = z
  .object({ id: z.uuid(), reason: AuditReason })
  .meta({ id: 'MaintenanceDisableRequest' });
export const MaintenanceWindowRow = z
  .object({
    id: z.uuid(),
    scope: z.enum(['GLOBAL', 'TENANT']),
    tenantId: z.uuid().nullable(),
    platforms: z.array(MaintenancePlatform),
    message: LanguageLabels,
    startsAt: z.string(),
    endsAt: z.string().nullable(),
    allowLogin: z.boolean(),
    active: z.boolean(),
    disabledAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'MaintenanceWindowRow' });
export const MaintenanceWindowList = z.array(MaintenanceWindowRow).meta({ id: 'MaintenanceWindowList' });

// ── Tenant lifecycle (state machine: tenant_status_transitions, Phase 3) ──
export const TenantStatusChangeRequest = z
  .object({
    status: z.enum(['TRIAL', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'ARCHIVED']),
    reason: z.string().trim().min(1).max(500),
  })
  .meta({ id: 'TenantStatusChangeRequest' });
export const TenantStatusChangeResponse = z
  .object({
    id: z.uuid(),
    fromStatus: z.string(),
    status: z.string(),
    action: z.string(),
    revokedSessions: z.number().int(),
  })
  .meta({ id: 'TenantStatusChangeResponse' });
