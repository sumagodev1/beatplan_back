import type { Tx } from '../../prisma/prisma.service.js';
import { AppError, unauthenticated } from '../errors/app-error.js';

/** sessions.revoke_reason written by an admin device revoke. */
export const DEVICE_REVOKED_REASON = 'DEVICE_REVOKED';
/** sessions.revoke_reason written by refresh-token reuse detection. */
export const REFRESH_TOKEN_REUSE_REASON = 'REFRESH_TOKEN_REUSE';

/**
 * Error for a request (or refresh) on a revoked session. A session killed by a device revoke answers DEVICE_REVOKED
 * (+ wipe) only while that device is still REVOKED (contract C10); once an admin reactivated the device the old
 * session is simply over: 401 SESSION_REVOKED, the user signs in again. Reuse detection keeps its own reason.
 */
export async function revokedSessionError(
  tx: Tx,
  session: { revokeReason: string | null; deviceId: string | null },
): Promise<AppError> {
  if (session.revokeReason === DEVICE_REVOKED_REASON && session.deviceId) {
    const device = await tx.device.findUnique({ where: { id: session.deviceId } });
    if (device?.status === 'REVOKED') {
      return new AppError('DEVICE_REVOKED', 'This device has been revoked', { wipe: device.wipeRequested });
    }
  }
  if (session.revokeReason === REFRESH_TOKEN_REUSE_REASON) {
    return unauthenticated('REFRESH_TOKEN_REUSE', 'Session revoked after refresh token reuse. Please sign in again.');
  }
  return unauthenticated('SESSION_REVOKED', 'Session revoked. Please sign in again.');
}
