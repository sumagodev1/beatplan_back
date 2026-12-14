import type { BillingCycle } from '../generated/prisma/enums.js';
import type { Tx } from '../prisma/prisma.service.js';

/**
 * Price of a plan for a billing cycle and hierarchy-depth band (C.1 #5): the active plan_prices row whose
 * [min_levels, max_levels] contains `levels` (max_levels NULL = open). Commercial values are data (A2.5).
 */
export async function findPrice(tx: Pick<Tx, 'planPrice'>, planId: string, cycle: BillingCycle, levels: number) {
  const rows = await tx.planPrice.findMany({
    where: { planId, billingCycle: cycle, isActive: true, minLevels: { lte: levels } },
    orderBy: { minLevels: 'desc' },
  });
  return rows.find((r) => r.maxLevels === null || r.maxLevels >= levels) ?? null;
}
