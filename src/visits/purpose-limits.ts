import type { Tx } from '../prisma/prisma.service.js';
import { VISIT_ACTION_MAX_PHOTOS } from '../contracts/limits.js';
import type { PurposeLimits } from './visit-rules.js';

/**
 * How far the numbers of a visit purpose may go (P11-C56). Photos: what one action of the phone can carry. Minimum
 * duration: the limits of the setting `visit.minDurationMin`, which the purpose overrides (data, not a constant).
 */
export async function purposeLimits(tx: Tx): Promise<PurposeLimits> {
  const f = await tx.policyField.findUnique({
    where: { path: 'visit.minDurationMin' },
    select: { minValue: true, maxValue: true },
  });
  return {
    photoMin: { min: 0, max: VISIT_ACTION_MAX_PHOTOS },
    minDurationMin: { min: Number(f?.minValue ?? 0), max: Number(f?.maxValue ?? Number.MAX_SAFE_INTEGER) },
  };
}
