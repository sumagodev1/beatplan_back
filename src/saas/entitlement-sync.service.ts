import { Injectable } from '@nestjs/common';
import { dayToDate, todayIn } from '../common/dates.js';
import type { Tx } from '../prisma/prisma.service.js';
import { RoleChannelsService } from '../rbac/role-channels.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { loadEntitlements } from './entitlement-loader.js';
import { type EffectiveEntitlements, enabledModules, LIMIT_KEYS } from './entitlements.js';

/** Hierarchy depth stored on tenants when the entitlement is unlimited. */
export const UNLIMITED_LEVELS = 50;

export type EntitlementChange = {
  source: 'PLAN_CHANGE' | 'ADDON' | 'OVERRIDE' | 'RENEWAL' | 'SUBSCRIPTION' | 'PLAN_EDIT' | 'EXPIRY';
  reason?: string | null;
  actor: { type: 'PLATFORM_USER'; id: string } | { type: 'SYSTEM' };
  /**
   * Bump config_version even when no effective value changed — used when the subscription becomes active / inactive
   * (assign, renew, extend, expire): bootstrap `subscriptionActive` / `modules` change for the phones (Da).
   */
  forceConfigBump?: boolean;
};

/** Hierarchy depth that a resolved max_hierarchy_levels value stands for (null = unlimited). */
export function depthOf(levels: number | null | undefined, fallback: number): number {
  if (levels === undefined) return fallback;
  return levels === null ? UNLIMITED_LEVELS : Math.max(1, levels);
}

type Flat = Map<string, unknown>;
const flatten = (e: EffectiveEntitlements): Flat =>
  new Map<string, unknown>([
    ...Object.entries(e.modules).map(([k, v]) => [k, { enabled: v }] as const),
    ...Object.entries(e.features).map(([k, v]) => [k, { enabled: v }] as const),
    ...Object.entries(e.limits).map(([k, v]) => [k, { limitValue: v }] as const),
  ]);

/**
 * Runs after every subscription / plan / add-on / override change, inside the same tenant transaction (S04-123
 * "apply entitlement changes transactionally"): writes entitlement_history for every key whose effective value
 * changed (effective date, actor, previous and new value — S04-122), keeps tenants.max_hierarchy_levels equal to the
 * effective entitlement, increments entitlement_version (entitlement cache key) and — when anything effective
 * changed — bumps config_version so phones re-fetch bootstrap (enabled modules).
 */
@Injectable()
export class EntitlementSyncService {
  constructor(
    private readonly config: TenantConfigService,
    private readonly roleChannels: RoleChannelsService,
  ) {}

  /** Effective entitlements now, or — with `what` — as they would be on another plan / without some add-ons. */
  before(tx: Tx, tenantId: string, what?: { planId?: string; excludeAddonIds?: string[] }) {
    return loadEntitlements(tx, tenantId, what).then((s) => s.entitlements);
  }

  async after(tx: Tx, tenantId: string, before: EffectiveEntitlements, change: EntitlementChange): Promise<string[]> {
    const now = (await loadEntitlements(tx, tenantId)).entitlements;
    const a = flatten(before);
    const b = flatten(now);
    const changed = [...new Set([...a.keys(), ...b.keys()])].filter(
      (k) => JSON.stringify(a.get(k) ?? null) !== JSON.stringify(b.get(k) ?? null),
    );
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    const today = dayToDate(todayIn(tenant.timezone));
    const actorId = change.actor.type === 'PLATFORM_USER' ? change.actor.id : null;
    for (const key of changed) {
      await tx.entitlementHistory.create({
        data: {
          tenantId,
          featureKey: key,
          previous: a.get(key) ?? undefined,
          next: b.get(key) ?? undefined,
          source: change.source,
          reason: change.reason ?? null,
          effectiveDate: today,
          actorType: change.actor.type,
          actorPlatformUserId: actorId,
        },
      });
    }
    const levels = now.limits[LIMIT_KEYS.maxHierarchyLevels];
    await tx.tenant.update({
      where: { id: tenantId },
      data: {
        entitlementVersion: { increment: 1 },
        maxHierarchyLevels: levels === null || levels === undefined ? UNLIMITED_LEVELS : Math.max(1, levels),
      },
    });
    if (changed.length || change.forceConfigBump) {
      await this.config.bump(tx, tenantId, {
        changeType: changed.length
          ? `entitlements.${change.source.toLowerCase()}`
          : `subscription.${change.source.toLowerCase()}`,
        reason: change.reason,
        actor: actorId ? { type: 'PLATFORM_USER', id: actorId } : { type: 'SYSTEM' },
      });
    }
    // A module switched on / off changes which permissions are selectable, so role channels are recalculated now
    // (stale confirmed channels never outlive the plan change; review M8).
    if (changed.some((k) => k in before.modules || k in now.modules)) {
      await this.roleChannels.recalculate(
        tx,
        tenantId,
        new Set(enabledModules(now)),
        change.reason ?? `Entitlements changed (${change.source})`,
      );
    }
    return changed;
  }
}
