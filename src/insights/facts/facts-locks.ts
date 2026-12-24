import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';

/** Advisory lock key of an organization's facts (one namespace per organization; persons inside it). */
export const orgFactsKey = (tenantId: string) => Prisma.sql`hashtextextended(${`kpi-facts:${tenantId}`}, 0)`;
export const sortIds = (ids: Iterable<string>) => [...new Set(ids)].map((x) => x.toLowerCase()).sort();

/**
 * Every writer of facts but the closure (§2.6 "Locks"): the organization SHARED, then each person in id order
 * (deadlock-free between them). The job's chunks, a request, and the period step's blocks.
 */
export async function lockFactPeople(tx: Tx, tenantId: string, userIds: readonly string[]): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(${orgFactsKey(tenantId)})`;
  const ids = sortIds(userIds);
  if (ids.length)
    await tx.$executeRaw`SELECT count(pg_advisory_xact_lock(hashtextextended('kpi-facts:' || ${tenantId} || ':' || u::text, 0)))
                         FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS x(u, n)`;
}
