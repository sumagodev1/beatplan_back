import type { Tx } from '../../prisma/prisma.service.js';

/**
 * PHASE11 §2.3 (v2.2): own measures (`field:` / `outcome:`) that the active KPI definitions use now and the stored facts
 * do not hold yet. Every stored day is queued (a range mark, newest day first) and the known keys are kept in
 * `kpi_fact_state.dyn_keys`; until a day holds the key the reader answers `building` for it (a missing key never reads
 * 0). Called in the transaction that changes a definition and by the facts job (keys from elsewhere, e.g. a seed).
 * Returns the number of new keys.
 */
export async function queueNewDynKeys(tx: Tx, tenantId: string, keys: readonly string[]): Promise<number> {
  const [s] = await tx.$queryRaw<{ dyn_keys: string[] }[]>`
    INSERT INTO kpi_fact_state (tenant_id) VALUES (${tenantId}::uuid)
    ON CONFLICT (tenant_id) DO UPDATE SET updated_at = kpi_fact_state.updated_at
    RETURNING dyn_keys`;
  const known = new Set(s?.dyn_keys ?? []);
  const fresh = keys.filter((k) => !known.has(k));
  if (!fresh.length && known.size === new Set(keys).size) return 0;
  if (fresh.length)
    await tx.$executeRaw`
      INSERT INTO kpi_range_marks (tenant_id, user_id, from_day, to_day, only_stored, reason)
      SELECT ${tenantId}::uuid, NULL, min(f.date), max(f.date), true, 'definition'
        FROM kpi_daily_facts f WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE'
      HAVING min(f.date) IS NOT NULL`;
  await tx.$executeRaw`
    UPDATE kpi_fact_state SET dyn_keys = ${[...new Set(keys)]}::text[], updated_at = now()
     WHERE tenant_id = ${tenantId}::uuid`;
  return fresh.length;
}
