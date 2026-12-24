/**
 * When something happened according to the clock of a phone (a consent given offline). It is evidence beside the server's
 * time, never instead of it: anyone can set that clock.
 */
export type DeviceMoment = {
  /** What the phone sent; null = nothing */
  sent: string | null;
  /** What is stored: null when nothing was sent, or the moment cannot be true */
  at: Date | null;
  refused: 'FUTURE' | 'TOO_EARLY' | null;
};

/**
 * A moment that cannot be true is not stored, but what it belongs to still counts: a wrong clock must not keep anybody
 * from giving consent. `notBefore`: when the text (or the account) came into being.
 */
export function deviceMoment(
  sent: string | undefined,
  o: { now: Date; toleranceMin: number; notBefore: Date | null },
): DeviceMoment {
  if (sent === undefined) return { sent: null, at: null, refused: null };
  const at = new Date(sent);
  const tolerance = o.toleranceMin * 60_000;
  const refused =
    at.getTime() > o.now.getTime() + tolerance
      ? ('FUTURE' as const)
      : o.notBefore && at.getTime() < o.notBefore.getTime() - tolerance
        ? ('TOO_EARLY' as const)
        : null;
  return { sent, at: refused ? null : at, refused };
}

/** For the metadata of the audit entry: marked as the phone's clock, also when the moment was not taken. */
export const deviceClockAudit = (m: DeviceMoment): { deviceClock?: { sent: string; refused: string | null } } =>
  m.sent === null ? {} : { deviceClock: { sent: m.sent, refused: m.refused } };
