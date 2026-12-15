import type { Tx } from '../../prisma/prisma.service.js';
import { AppError, unauthenticated } from '../errors/app-error.js';

/** sessions.revoke_reason written by an admin device revoke. */
export const DEVICE_REVOKED_REASON = 'DEVICE_REVOKED';
/** sessions.revoke_reason written when an admin deactivates the user (PATCH /admin/users/:id { status: INACTIVE }). */
export const USER_DEACTIVATED_REASON = 'USER_DEACTIVATED';
/** sessions.revoke_reason written by refresh-token reuse detection. */
export const REFRESH_TOKEN_REUSE_REASON = 'REFRESH_TOKEN_REUSE';

/**
 * Error for a request (or refresh) on a revoked session. A session killed by a device revoke answers DEVICE_REVOKED
 * (+ wipe) only while that device is still REVOKED (contract C10); once an admin reactivated the device the old
 * session is simply over: 401 SESSION_REVOKED, the user signs in again. Reuse detection keeps its own reason.
 * A session of a user who is no longer ACTIVE (deactivated: sessions revoked with USER_DEACTIVATED) answers **401
 * ACCOUNT_INACTIVE** `{ status }` so the app shows "account deactivated" instead of a generic sign-out (PHASE5 §11.3);
 * the status is the caller's own account state, nothing else is disclosed.
 */
export async function revokedSessionError(
  tx: Tx,
  session: { revokeReason: string | null; deviceId: string | null; userId: string },
): Promise<AppError> {
  if (session.revokeReason === DEVICE_REVOKED_REASON && session.deviceId) {
    const device = await tx.device.findUnique({ where: { id: session.deviceId } });
    if (device?.status === 'REVOKED') {
      return new AppError('DEVICE_REVOKED', 'This device has been revoked', { wipe: device.wipeRequested });
    }
  }
  const user = await tx.user.findUnique({ where: { id: session.userId }, select: { status: true } });
  if (user && user.status !== 'ACTIVE') {
    return new AppError('ACCOUNT_INACTIVE', 'This account is not active', { status: user.status }, { status: 401 });
  }
  if (session.revokeReason === REFRESH_TOKEN_REUSE_REASON) {
    return unauthenticated('REFRESH_TOKEN_REUSE', 'Session revoked after refresh token reuse. Please sign in again.');
  }
  return unauthenticated('SESSION_REVOKED', 'Session revoked. Please sign in again.');
}
