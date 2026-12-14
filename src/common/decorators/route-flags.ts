import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'beatplan:isPublic';
export const SKIP_DEVICE = 'beatplan:skipDevice';
export const IDEMPOTENT = 'beatplan:idempotent';

/** No auth / tenant / org-status / app-version / device checks (public config, auth bootstrap, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Authenticated route that runs before a device exists (device registration). */
export const SkipDevice = () => SetMetadata(SKIP_DEVICE, true);
/** Honour the Idempotency-Key header (replay the stored response for the same key + same body). */
export const Idempotent = () => SetMetadata(IDEMPOTENT, true);

export const IS_PLATFORM = 'beatplan:isPlatform';
export const ALLOW_ARCHIVED_WRITE = 'beatplan:allowArchivedWrite';
export const REQUIRE_ROLES = 'beatplan:requireRoles';
export const PLATFORM_ROLES = 'beatplan:platformRoles';

/**
 * Platform (Super Admin) boundary: the tenant guard chain is skipped and PlatformGuard verifies a platform token
 * (separate audience + secret). Mobile clients (X-App-Platform android/ios) are always refused.
 */
export const PlatformRoute = () => SetMetadata(IS_PLATFORM, true);
/** Write allowed for an ARCHIVED (read-only) organization — session / device housekeeping only. */
export const AllowArchivedWrite = () => SetMetadata(ALLOW_ARCHIVED_WRITE, true);
/**
 * Tenant role keys required (any of). Interim authorization until the Phase 4 permission engine; role keys are
 * seeded data (see DECISIONS_LOG).
 */
export const RequireRoles = (...roleKeys: string[]) => SetMetadata(REQUIRE_ROLES, roleKeys);
/** Platform role keys required (any of). */
export const PlatformRoles = (...roleKeys: string[]) => SetMetadata(PLATFORM_ROLES, roleKeys);

export const THROTTLE_CLASS = 'beatplan:throttleClass';
export type ThrottleClass = 'auth' | 'refresh';
/**
 * Per-IP throttle class on top of the global default: `auth` (AUTH_RATE_LIMIT_*) for unauthenticated login / OTP /
 * password endpoints, `refresh` (REFRESH_RATE_LIMIT_*, looser) for token refresh. Limits are validated config.
 */
export const AuthThrottle = () => SetMetadata(THROTTLE_CLASS, 'auth' satisfies ThrottleClass);
export const RefreshThrottle = () => SetMetadata(THROTTLE_CLASS, 'refresh' satisfies ThrottleClass);

export const REQUIRE_CHANNEL = 'beatplan:requireChannel';
/**
 * Route family reserved to one login channel (contract C8: every /mobile/* route needs a MOBILE session; a WEB
 * session → 403 CHANNEL_NOT_ALLOWED). Checked by ChannelGuard after the session channel check.
 */
export const RequireChannel = (channel: 'WEB' | 'MOBILE') => SetMetadata(REQUIRE_CHANNEL, channel);
