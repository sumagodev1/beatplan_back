import type { AuthContext } from '../common/decorators/auth-context.js';
import { lockUser } from '../people/employee-profile.js';
import type { Tx } from '../prisma/prisma.service.js';

/** The text the phone shows; a changed text asks everybody again (nothing goes out until they agree to the new one). */
export const ROUTE_SHARING_TEXT_VERSION = '2026-12-roads-v1';

const OLDEST = Date.UTC(2000, 0, 1);
/** The phone's time of an answer; null when it cannot be one (the database refuses some dates that parse). */
export const phoneTime = (s: string | undefined): number | null => {
  const t = Date.parse(s ?? '');
  return t >= OLDEST ? t : null;
};
/** Taken from a phone, stored as evidence: anything that is no version name counts as missing. */
const versionName = (s: string | undefined) => (s && /^[\w.-]{1,40}$/.test(s) ? s : undefined);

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
 * phone's time and now, without a readable phone time from now, and deletes the lines Google made. Days with a recorded
 * line only stay: a day that changed after a first no would tell the manager that an answer came.
 */
export async function takeRouteNo(
  tx: Tx,
  auth: AuthContext,
  no: { textVersion?: string; answeredAt?: string; appVersion?: string | null },
): Promise<void> {
  await lockUser(tx, auth.userId);
  const rows = await routeAnswers(tx, auth.userId);
  const said = phoneTime(no.answeredAt);
  // the same no again: a batch that was still under way when the no had already gone by its own route. It must not
  // undo a yes given since (a phone clock that runs ahead is not recognized: then the no wins, the safe side).
  if (said !== null && rows.some((r) => !r.accepted && r.at.getTime() === said)) return;
  const last = rows.at(-1);
  const version = versionName(no.textVersion);
  const current = version === ROUTE_SHARING_TEXT_VERSION;
  // nothing new: no yes stands, and it is not the first answer to the present text
  if (!last?.accepted && !(current && last?.textVersion !== ROUTE_SHARING_TEXT_VERSION)) return;
  const now = new Date();
  await saveRouteAnswer(tx, auth, {
    accepted: false,
    textVersion: version ?? last?.textVersion ?? ROUTE_SHARING_TEXT_VERSION,
    at: said === null ? now : new Date(Math.min(now.getTime(), said)),
    receivedAt: now,
    appVersion: no.appVersion ?? null,
  });
  await tx.$executeRaw`
    DELETE FROM road_paths WHERE tenant_id = ${auth.tenantId}::uuid AND user_id = ${auth.userId}::uuid
      AND segments @> '[{"kind":"ROAD"}]'::jsonb`;
}
