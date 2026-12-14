import type { LoginChannel } from '../contracts/auth.js';
import { AppError } from '../common/errors/app-error.js';

/** Role data value: WEB / MOBILE / BOTH (G.3 permissions.channel without PLATFORM, which is a separate boundary). */
export type RoleChannel = 'WEB' | 'MOBILE' | 'BOTH';

/**
 * Allowed login channels = union of the user's role channels (until the Phase 4 permission → channel calculation).
 * Unknown values grant nothing.
 */
export function channelsFromRoles(roleChannels: readonly string[]): LoginChannel[] {
  const out = new Set<LoginChannel>();
  for (const c of roleChannels) {
    const v = c.toUpperCase();
    if (v === 'WEB' || v === 'BOTH') out.add('WEB');
    if (v === 'MOBILE' || v === 'BOTH') out.add('MOBILE');
  }
  return (['WEB', 'MOBILE'] as const).filter((c) => out.has(c));
}

/** X-App-Platform android/ios → MOBILE; web or absent → WEB; anything else is invalid. */
export function requestChannel(platformHeader: string | undefined): LoginChannel {
  const p = (platformHeader ?? '').trim().toLowerCase();
  if (p === '' || p === 'web') return 'WEB';
  if (p === 'android' || p === 'ios') return 'MOBILE';
  throw new AppError('VALIDATION_FAILED', 'X-App-Platform must be android, ios or web', [
    { path: 'X-App-Platform', message: 'invalid' },
  ]);
}

export function isMobilePlatformHeader(platformHeader: string | undefined): boolean {
  const p = (platformHeader ?? '').trim().toLowerCase();
  return p === 'android' || p === 'ios';
}
