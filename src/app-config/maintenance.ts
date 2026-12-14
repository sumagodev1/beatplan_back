import { LanguageLabels } from '../contracts/common.js';
import type { MaintenanceWindow } from '../generated/prisma/client.js';

export type MaintenanceTarget = 'android' | 'ios' | 'web';

export type ActiveMaintenance = {
  id: string;
  scope: 'GLOBAL' | 'TENANT';
  tenantId: string | null;
  platforms: string[];
  message: LanguageLabels;
  allowLogin: boolean;
  startsAt: Date;
  endsAt: Date | null;
};

export function isWindowActive(
  w: Pick<MaintenanceWindow, 'disabledAt' | 'startsAt' | 'endsAt'>,
  now = new Date(),
): boolean {
  return !w.disabledAt && w.startsAt <= now && (!w.endsAt || w.endsAt > now);
}

export function toActiveMaintenance(w: MaintenanceWindow): ActiveMaintenance {
  const m = LanguageLabels.safeParse(w.message);
  return {
    id: w.id,
    scope: w.scope,
    tenantId: w.tenantId,
    platforms: w.platforms,
    message: m.success ? m.data : {},
    allowLogin: w.allowLogin,
    startsAt: w.startsAt,
    endsAt: w.endsAt,
  };
}

/**
 * Pure selection: the first active window that targets this platform and is GLOBAL or for this tenant.
 * Tenant-scoped windows never affect other tenants. A login-blocking window wins over one that allows login.
 */
export function pickMaintenance(
  windows: readonly ActiveMaintenance[],
  target: MaintenanceTarget,
  tenantId: string | null | undefined,
  now = new Date(),
): ActiveMaintenance | null {
  const hits = windows.filter(
    (w) =>
      w.platforms.includes(target) &&
      w.startsAt <= now &&
      (!w.endsAt || w.endsAt > now) &&
      (w.scope === 'GLOBAL' || (!!tenantId && w.tenantId === tenantId)),
  );
  return hits.find((w) => !w.allowLogin) ?? hits[0] ?? null;
}

/** Effective minimum build: the stored minimum, raised by forced releases whose grace period has passed. */
export function effectiveMinimumBuild(
  storedMinimum: number,
  releases: readonly { buildNumber: number; forceUpdate: boolean; gracePeriodHours: number | null; createdAt: Date }[],
  now = new Date(),
): number {
  let min = storedMinimum;
  for (const r of releases) {
    if (!r.forceUpdate) continue;
    const enforcedAt = r.createdAt.getTime() + (r.gracePeriodHours ?? 0) * 3_600_000;
    if (enforcedAt <= now.getTime() && r.buildNumber > min) min = r.buildNumber;
  }
  return min;
}
