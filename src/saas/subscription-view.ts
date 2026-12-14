import type { SubscriptionSummary } from '../contracts/tenants.js';
import { dateToDay, daysBetween, todayIn } from '../common/dates.js';
import type { SubscriptionPlan, TenantSubscription } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Current (TRIAL / ACTIVE) subscription, else the most recent one. Runs in a withTenant / withPlatform tx. */
export async function loadCurrentSubscription(tx: Tx, tenantId: string) {
  const current =
    (await tx.tenantSubscription.findFirst({
      where: { tenantId, status: { in: ['TRIAL', 'ACTIVE'] } },
    })) ?? (await tx.tenantSubscription.findFirst({ where: { tenantId }, orderBy: { createdAt: 'desc' } }));
  return current;
}

export function toSubscriptionSummary(
  sub: TenantSubscription,
  plans: Map<string, Pick<SubscriptionPlan, 'id' | 'key' | 'name'>>,
  timezone: string,
  now = new Date(),
): SubscriptionSummary {
  const plan = plans.get(sub.planId);
  const scheduled = sub.scheduledPlanId ? plans.get(sub.scheduledPlanId) : undefined;
  const endDate = dateToDay(sub.endDate);
  return {
    id: sub.id,
    planId: sub.planId,
    planKey: plan?.key ?? '',
    planName: plan?.name ?? '',
    status: sub.status,
    billingCycle: sub.billingCycle,
    startDate: dateToDay(sub.startDate),
    endDate,
    trialEndsOn: sub.trialEndsOn ? dateToDay(sub.trialEndsOn) : null,
    priceAmount: sub.priceAmount ? sub.priceAmount.toFixed(2) : null,
    currency: sub.currency,
    levelsBand: sub.levelsBand,
    paymentStatus: sub.paymentStatus,
    autoRenew: sub.autoRenew,
    scheduledChange:
      sub.scheduledPlanId && scheduled
        ? {
            planId: sub.scheduledPlanId,
            planKey: scheduled.key,
            billingCycle: sub.scheduledBillingCycle ?? sub.billingCycle,
            effectiveDate: dateToDay(new Date(sub.endDate.getTime() + 86_400_000)),
          }
        : null,
    daysToExpiry: daysBetween(todayIn(timezone, now), endDate),
    version: sub.version,
  };
}

/** Plans referenced by a set of subscriptions (current + scheduled). */
export async function plansFor(tx: Tx, subs: TenantSubscription[]) {
  const ids = [...new Set(subs.flatMap((s) => [s.planId, s.scheduledPlanId].filter((x): x is string => !!x)))];
  const rows = ids.length
    ? await tx.subscriptionPlan.findMany({ where: { id: { in: ids } }, select: { id: true, key: true, name: true } })
    : [];
  return new Map(rows.map((p) => [p.id, p]));
}
