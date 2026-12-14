import type { TenantSubscription } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { type AddonGrant, type EffectiveEntitlements, resolveEntitlements } from './entitlements.js';
import { loadCurrentSubscription } from './subscription-view.js';

export type EntitlementSnapshot = {
  entitlements: EffectiveEntitlements;
  subscription: Pick<TenantSubscription, 'id' | 'status' | 'planId' | 'endDate' | 'trialEndsOn'> | null;
};

/** Active add-ons of a subscription (extended by the billing module). */
export async function loadAddonGrants(tx: Tx, subscriptionId: string): Promise<AddonGrant[]> {
  const rows = await tx.tenantSubscriptionAddon.findMany({
    where: { subscriptionId, status: 'ACTIVE' },
    include: { addon: { select: { featureKey: true, kind: true, limitIncrement: true } } },
  });
  return rows.map((r) => ({
    featureKey: r.addon.featureKey,
    kind: r.addon.kind,
    limitIncrement: r.addon.limitIncrement,
    quantity: r.quantity,
  }));
}

/**
 * Loads plan + add-ons + overrides and resolves them. `planIdOverride` evaluates another plan with the same add-ons and
 * overrides (downgrade preflight). Must run in withTenant(tenantId) or withPlatform.
 */
export async function loadEntitlements(
  tx: Tx,
  tenantId: string,
  planIdOverride?: string,
): Promise<EntitlementSnapshot> {
  const [catalogue, subscription, overrides] = await Promise.all([
    tx.featureCatalogue.findMany({ select: { key: true, kind: true, isActive: true } }),
    loadCurrentSubscription(tx, tenantId),
    tx.tenantEntitlementOverride.findMany({ where: { tenantId } }),
  ]);
  const planId = planIdOverride ?? subscription?.planId;
  const plan = planId
    ? await tx.planEntitlement.findMany({
        where: { planId },
        select: { featureKey: true, enabled: true, limitValue: true },
      })
    : [];
  const addons = subscription ? await loadAddonGrants(tx, subscription.id) : [];
  return {
    entitlements: resolveEntitlements(catalogue, plan, addons, overrides),
    subscription: subscription
      ? {
          id: subscription.id,
          status: subscription.status,
          planId: subscription.planId,
          endDate: subscription.endDate,
          trialEndsOn: subscription.trialEndsOn,
        }
      : null,
  };
}
