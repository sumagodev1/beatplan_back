export type LockoutPolicy = { maxFailedAttempts: number; lockoutMinutes: number };

/** Seconds until the lock ends, or 0 when not locked. */
export function lockRemainingSeconds(lockedUntil: Date | null | undefined, now = new Date()): number {
  if (!lockedUntil) return 0;
  const ms = lockedUntil.getTime() - now.getTime();
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

/**
 * Pure lockout step after a failed attempt. Reaching the limit locks the account for lockoutMinutes and resets the
 * counter (a fresh set of attempts after the lock expires).
 */
export function registerFailure(
  failedCount: number,
  policy: LockoutPolicy,
  now = new Date(),
): { failedCount: number; lockedUntil: Date | null; locked: boolean } {
  const next = failedCount + 1;
  if (next >= policy.maxFailedAttempts) {
    return { failedCount: 0, lockedUntil: new Date(now.getTime() + policy.lockoutMinutes * 60_000), locked: true };
  }
  return { failedCount: next, lockedUntil: null, locked: false };
}
