import type { AuthContext } from '../common/decorators/auth-context.js';
import { lockUser } from '../people/employee-profile.js';
import type { Tx } from '../prisma/prisma.service.js';

/** The text the phone shows; a changed text asks everybody again (nothing goes out until they agree to the new one). */
export const ROUTE_SHARING_TEXT_VERSION = '2026-12-roads-v1';

/** In the order of receipt; the last one counts. This table is the evidence: nothing goes to the audit log, which the
 *  organization reads and which must not say that (or when) somebody answered. */
export const routeAnswers = (tx: Tx, userId: string) =>
  tx.routeSharingConsent.findMany({ where: { userId }, orderBy: { receivedAt: 'asc' } });

export const saveRouteAnswer = (
  tx: Tx,
  auth: AuthContext,
  a: { accepted: boolean; textVersion: string; at: Date; receivedAt: Date; appVersion?: string | null },
) =>
  tx.routeSharingConsent.create({
    data: { ...a, tenantId: auth.tenantId, userId: auth.userId, deviceId: auth.devicePk ?? null },
  });

/**
 * A no is always taken: for an older text, with tracking switched off, and with the points it waited beside (same
 * transaction, so points are never stored under a yes that was already taken back). It counts from the earlier of the
 * phone's time and now, without a readable phone time from now, and deletes the stored lines.
 */
export async function takeRouteNo(
  tx: Tx,
  auth: AuthContext,
  no: { textVersion?: string; answeredAt?: string; appVersion?: string | null },
): Promise<void> {
  await lockUser(tx, auth.userId);
  const last = (await routeAnswers(tx, auth.userId)).at(-1);
  const current = no.textVersion === ROUTE_SHARING_TEXT_VERSION;
  // nothing new: no yes stands, and it is not the first answer to the present text
  if (!last?.accepted && !(current && last?.textVersion !== ROUTE_SHARING_TEXT_VERSION)) return;
  const now = new Date();
  const said = Date.parse(no.answeredAt ?? '');
  await saveRouteAnswer(tx, auth, {
    accepted: false,
    textVersion: no.textVersion ?? last?.textVersion ?? ROUTE_SHARING_TEXT_VERSION,
    at: Number.isNaN(said) ? now : new Date(Math.min(now.getTime(), said)),
    receivedAt: now,
    appVersion: no.appVersion ?? null,
  });
  await tx.roadPath.deleteMany({ where: { userId: auth.userId } });
}
