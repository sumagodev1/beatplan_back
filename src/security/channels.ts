import type { LoginChannel } from '../contracts/auth.js';
import { AppError } from '../common/errors/app-error.js';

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
