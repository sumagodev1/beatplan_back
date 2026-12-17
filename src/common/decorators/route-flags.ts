import { createHash } from 'node:crypto';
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
export const PLATFORM_ROLES = 'beatplan:platformRoles';

/**
 * Platform (Super Admin) boundary: the tenant guard chain is skipped and PlatformGuard verifies a platform token
 * (separate audience + secret). Mobile clients (X-App-Platform android/ios) are always refused.
 */
export const PlatformRoute = () => SetMetadata(IS_PLATFORM, true);
/** Write allowed for an ARCHIVED (read-only) organization — session / device housekeeping only. */
export const AllowArchivedWrite = () => SetMetadata(ALLOW_ARCHIVED_WRITE, true);
/** Platform role keys required (any of). */
export const PlatformRoles = (...roleKeys: string[]) => SetMetadata(PLATFORM_ROLES, roleKeys);

export const THROTTLE_CLASS = 'beatplan:throttleClass';
export type ThrottleClass = 'auth' | 'refresh' | 'probe' | 'lookup';
/**
 * Throttle class on top of the global default: `auth` (AUTH_RATE_LIMIT_* per IP + org + identifier, plus the
 * AUTH_IP_RATE_LIMIT_MAX per-IP ceiling) for unauthenticated login / OTP / password endpoints, `refresh` (REFRESH_RATE_LIMIT_*, looser) for token refresh. Limits are validated config.
 */
export const AuthThrottle = () => SetMetadata(THROTTLE_CLASS, 'auth' satisfies ThrottleClass);

/**
 * Tracker of the `auth` throttle: IP + organization code + identifier (`identifier` / `mobile` / `email` of the body,
 * normalized), so the limit is per person and per address; the `authIp` throttle keeps a per-IP ceiling. Bodies without
 * an identifier (logout, discover by domain) share the per-IP bucket `ip||`.
 */
export function authAttemptTracker(req: Record<string, unknown>): string {
  const ip = typeof req.ip === 'string' ? req.ip : 'unknown';
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const org = str(b.orgCode).toUpperCase();
  const who = (str(b.identifier) || str(b.mobile) || str(b.email)).toLowerCase();
  return `${ip}|${org}|${who}`;
}
/**
 * Organization lookup before sign-in (/auth/discover, 2026-12-17): its own bucket per IP + organization code (or e-mail
 * domain), ORG_LOOKUP_RATE_LIMIT_* — never the `auth` / `authIp` buckets of password / OTP sign-in.
 */
export const LookupThrottle = () => SetMetadata(THROTTLE_CLASS, 'lookup' satisfies ThrottleClass);
/** Tracker of the `lookup` throttle: IP + organization code (upper case) or the e-mail domain (lower case). */
export function orgLookupTracker(req: Record<string, unknown>): string {
  const ip = typeof req.ip === 'string' ? req.ip : 'unknown';
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const org = str(b.orgCode).toUpperCase();
  const domain = org ? '' : (str(b.email).split('@')[1] ?? '').toLowerCase();
  return `${ip}|${org || `@${domain}`}`;
}
export const RefreshThrottle = () => SetMetadata(THROTTLE_CLASS, 'refresh' satisfies ThrottleClass);
/**
 * Search-like probes that answer about records outside the caller's scope (duplicate check, security review H1):
 * PROBE_RATE_LIMIT_* per session token + IP, on top of the global default.
 */
export const ProbeThrottle = () => SetMetadata(THROTTLE_CLASS, 'probe' satisfies ThrottleClass);
/** Tracker of the `probe` throttle: IP + a hash of the bearer token (one session's probes). */
export function probeTracker(req: Record<string, unknown>): string {
  const ip = typeof req.ip === 'string' ? req.ip : 'unknown';
  const h = (req.headers ?? {}) as Record<string, unknown>;
  const auth = typeof h.authorization === 'string' ? h.authorization : '';
  return `${ip}|${createHash('sha256').update(auth).digest('base64url').slice(0, 22)}`;
}

export const REQUIRE_CHANNEL = 'beatplan:requireChannel';
/**
 * Route family reserved to one login channel (contract C8: every /mobile/* route needs a MOBILE session; a WEB
 * session → 403 CHANNEL_NOT_ALLOWED). Checked by ChannelGuard after the session channel check.
 */
export const RequireChannel = (channel: 'WEB' | 'MOBILE') => SetMetadata(REQUIRE_CHANNEL, channel);
