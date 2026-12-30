import { createHash } from 'node:crypto';
import { TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { type ScopeService, seesAll, type Visible } from '../../rbac/scope.service.js';
import type { ExportFileRef } from './source.js';

/**
 * Rules for whose records are in an export file (PHASE11_CONTRACT §6.6), shared by the sources. A file with the scope
 * ORG stays allowed while the person has ORG. Any other file: every customer in it must be in the scope now, or, when
 * they were too many to be stored one by one, the scope must be the same and no customer may have left it since.
 */

/** Clocks of server and database, and a change that was under way when the first rows were read. */
const CLOCK_MARGIN_MS = 60_000;

/** Scope type and depth, and everybody and every territory in it. ORG and OWN are complete with their name. */
export async function scopeHashOf(scope: ScopeService, tx: Tx, v: Visible): Promise<string> {
  const parts: string[] = [];
  // each grant by itself: together they say less (who is in the one and which territory in the other)
  for (const g of v.grants) {
    const one: Visible = { actorId: v.actorId, grants: [g] };
    parts.push(g.scope, String(g.maxDepth ?? ''));
    if (g.scope === 'OWN') parts.push(v.actorId);
    else if (g.scope !== 'ORG') {
      const [r] = await tx.$queryRaw<{ users: string | null; nodes: string | null }[]>`
        SELECT (SELECT md5(string_agg(u.id::text, ',' ORDER BY u.id)) FROM users u
                 WHERE ${scope.sql(one, Prisma.sql`u.id`)}) AS users,
               ${
                 g.scope === 'TERRITORY_SUBTREE'
                   ? Prisma.sql`(SELECT md5(string_agg(n.id::text, ',' ORDER BY n.id)) FROM hierarchy_nodes n
                                  WHERE n.tree_key = ${TERRITORY_TREE} AND n.deleted_at IS NULL
                                    AND ${scope.nodeSql(one, TERRITORY_TREE, Prisma.sql`n.id`)})`
                   : Prisma.sql`NULL`
               } AS nodes`;
      parts.push(r?.users ?? '', r?.nodes ?? '');
    }
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/** May the person still have a file about these customers? */
export function customersStillVisible(
  scope: ScopeService,
  tx: Tx,
  v: Visible,
  file: Pick<ExportFileRef<unknown>, 'subjects' | 'hashed' | 'scopeType' | 'startedAt'>,
): Promise<boolean> {
  return customersStillOpen(scope, tx, [v], file);
}

/**
 * The same for a source whose customers are open by one of several openings (a report, §6.6): a customer is in the file's
 * area while one of them opens it.
 */
/**
 * A check of many ids (a list of a file against the scope now): PostgreSQL would otherwise often choose a nested loop
 * from statistics older than the list, which grows with the square of its length. Hash joins only, for this statement;
 * the setting ends with it (a rollback to the savepoint, not only a release, that would keep it).
 */
export async function withoutNestedLoops<T>(tx: Tx, ask: () => Promise<T>): Promise<T> {
  await tx.$executeRaw`SAVEPOINT export_ids`;
  try {
    await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
    return await ask();
  } finally {
    // a lost connection has nothing left to undo
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT export_ids`.catch(() => undefined);
    await tx.$executeRaw`RELEASE SAVEPOINT export_ids`.catch(() => undefined);
  }
}

export async function customersStillOpen(
  scope: ScopeService,
  tx: Tx,
  open: readonly Visible[],
  file: Pick<ExportFileRef<unknown>, 'subjects' | 'hashed' | 'scopeType' | 'startedAt'>,
): Promise<boolean> {
  if (open.some((v) => seesAll(v))) return true;
  if (file.scopeType === 'ORG' || !open.length) return false;
  const any = (f: (v: Visible) => Prisma.Sql) => Prisma.sql`(${Prisma.join(open.map(f), ' OR ')})`;
  const visible = any((v) => scope.customerSql(v, 'c'));
  if (!file.hashed) {
    // an id that does not exist any more is not visible either
    const [r] = await withoutNestedLoops(
      tx,
      () => tx.$queryRaw<{ gone: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM unnest(${file.subjects.customerIds}::uuid[]) f(id)
          LEFT JOIN customers c ON c.id = f.id
         WHERE c.id IS NULL OR ${visible} IS NOT TRUE) AS gone`,
    );
    return r?.gone === false;
  }
  /*
   * The people and territories are the same (hash), so a customer can only have left by a change of the assignment. Its
   * row normally ends at that moment; a transfer with an earlier effective day ends it in the past, and then the row
   * after it, or the customer without one, says when it was really done. When that day is before the row itself began,
   * the row is left with no time at all (`valid_to = valid_from`) and the next one begins earlier.
   */
  const since = new Date(file.startedAt.getTime() - CLOCK_MARGIN_MS);
  const was = any((v) => scope.ownerSql(v, Prisma.sql`a.user_id`, Prisma.sql`a.territory_node_id`));
  const [r] = await tx.$queryRaw<{ gone: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM customers c JOIN customer_assignments a ON a.customer_id = c.id AND a.valid_to IS NOT NULL
       WHERE c.updated_at > ${since} AND ${visible} IS NOT TRUE AND ${was}
         AND (a.valid_to > ${since}
              OR EXISTS (SELECT 1 FROM customer_assignments n
                          WHERE n.customer_id = c.id AND n.created_at > ${since}
                            AND (n.valid_from >= a.valid_to OR a.valid_to = a.valid_from))
              OR NOT EXISTS (SELECT 1 FROM customer_assignments o
                              WHERE o.customer_id = c.id AND o.valid_to IS NULL))) AS gone`;
  return r?.gone === false;
}
