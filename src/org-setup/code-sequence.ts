import type { IsoDay } from '../common/dates.js';
import { AppError } from '../common/errors/app-error.js';
import { formatNumber, periodKey } from '../entities/auto-number.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Counter keys (entity_number_counters.entity_key) of the organization code sequences. */
export const CODE_COUNTERS = { employee: '__employee__', customer: '__customer__', beat: '__beat__' } as const;

/** Org-setting shape of a generated code (employee ID, customer code): tokens as entity auto-numbering. */
export type CodeSequenceSettings = {
  enabled: boolean;
  pattern: string;
  prefix: string | null;
  reset: 'NEVER' | 'YEARLY' | 'MONTHLY';
};

/**
 * Next code of an organization sequence (counter row in entity_number_counters under `counterKey`, locked by the
 * UPDATE; codes already taken are skipped). Null when generation is switched off.
 */
export async function nextSequenceCode(
  tx: Tx,
  tenantId: string,
  counterKey: string,
  s: CodeSequenceSettings,
  today: IsoDay,
  taken: (code: string) => Promise<boolean>,
): Promise<string | null> {
  if (!s.enabled) return null;
  const a = { field: 'code', pattern: s.pattern, prefix: s.prefix ?? undefined, reset: s.reset };
  const period = periodKey(s.reset, today);
  await tx.$executeRaw`
    INSERT INTO entity_number_counters (id, tenant_id, entity_key, period_key, last_value, updated_at)
    VALUES (gen_random_uuid(), ${tenantId}::uuid, ${counterKey}, ${period}, 0, now())
    ON CONFLICT (tenant_id, entity_key, period_key) DO NOTHING`;
  for (let guard = 0; guard < 1000; guard++) {
    const [row] = await tx.$queryRaw<{ last_value: bigint }[]>`
      UPDATE entity_number_counters SET last_value = last_value + 1, updated_at = now()
       WHERE tenant_id = ${tenantId}::uuid AND entity_key = ${counterKey} AND period_key = ${period}
      RETURNING last_value`;
    const code = formatNumber(a, today, row!.last_value);
    if (!(await taken(code))) return code;
  }
  throw new AppError('CONFLICT', 'No free code: change the numbering pattern', { reason: 'CODE_EXHAUSTED' });
}

/** Preview of the next code (does not consume it). */
export async function peekSequenceCode(
  tx: Tx,
  counterKey: string,
  s: CodeSequenceSettings,
  today: IsoDay,
): Promise<string | null> {
  if (!s.enabled) return null;
  const c = await tx.entityNumberCounter.findFirst({
    where: { entityKey: counterKey, periodKey: periodKey(s.reset, today) },
  });
  const a = { field: 'code', pattern: s.pattern, prefix: s.prefix ?? undefined, reset: s.reset };
  return formatNumber(a, today, (c?.lastValue ?? 0n) + 1n);
}
