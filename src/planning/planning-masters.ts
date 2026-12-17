import type { Tx } from '../prisma/prisma.service.js';

export type MasterEntry = { code: string; labels: Record<string, string>; metadata: Record<string, unknown> };

/** Active values of an organization master list (code → labels + metadata). */
export async function masterValues(tx: Tx, listKey: string): Promise<Map<string, MasterEntry>> {
  const rows = await tx.$queryRaw<{ code: string; labels: unknown; metadata: unknown }[]>`
    SELECT mv.code, mv.labels, mv.metadata FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
     WHERE ml.key = ${listKey} AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL AND mv.active
     ORDER BY mv.sort_order, mv.code`;
  return new Map(
    rows.map((r) => [
      r.code,
      {
        code: r.code,
        labels: (r.labels && typeof r.labels === 'object' ? r.labels : {}) as Record<string, string>,
        metadata: (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>,
      },
    ]),
  );
}

/** Field issues for codes that are not active values of their list. */
export async function masterIssues(
  tx: Tx,
  checks: { list: string; code: string | null | undefined; path: string }[],
): Promise<{ path: string; code: string; params: Record<string, unknown> }[]> {
  const wanted = checks.filter((c) => c.code != null);
  if (!wanted.length) return [];
  const lists = new Map<string, Map<string, MasterEntry>>();
  for (const l of new Set(wanted.map((c) => c.list))) lists.set(l, await masterValues(tx, l));
  return wanted
    .filter((c) => !lists.get(c.list)!.has(c.code!))
    .map((c) => ({ path: c.path, code: 'NOT_IN_LIST', params: { list: c.list } }));
}
