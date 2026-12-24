import { createHash } from 'node:crypto';
import { TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { ScopeService, Visible } from '../../rbac/scope.service.js';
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
  const parts = [v.scope, String(v.maxDepth ?? '')];
  if (v.scope === 'OWN') parts.push(v.actorId);
  else if (v.scope !== 'ORG') {
    const [r] = await tx.$queryRaw<{ users: string | null; nodes: string | null }[]>`
      SELECT (SELECT md5(string_agg(u.id::text, ',' ORDER BY u.id)) FROM users u
               WHERE ${scope.sql(v, Prisma.sql`u.id`)}) AS users,
             ${
               v.scope === 'TERRITORY_SUBTREE'
                 ? Prisma.sql`(SELECT md5(string_agg(n.id::text, ',' ORDER BY n.id)) FROM hierarchy_nodes n
                                WHERE n.tree_key = ${TERRITORY_TREE} AND n.deleted_at IS NULL
                                  AND ${scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`n.id`)})`
                 : Prisma.sql`NULL`
             } AS nodes`;
    parts.push(r?.users ?? '', r?.nodes ?? '');
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/** May the person still have a file about these customers? */
export async function customersStillVisible(
  scope: ScopeService,
  tx: Tx,
  v: Visible,
  file: Pick<ExportFileRef<unknown>, 'subjects' | 'hashed' | 'scopeType' | 'startedAt'>,
): Promise<boolean> {
  if (v.scope === 'ORG') return true;
  if (file.scopeType === 'ORG') return false;
  if (!file.hashed) {
    // an id that does not exist any more is not visible either
    const [r] = await tx.$queryRaw<{ gone: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM unnest(${file.subjects.customerIds}::uuid[]) f(id)
          LEFT JOIN customers c ON c.id = f.id
         WHERE c.id IS NULL OR (${scope.customerSql(v, 'c')}) IS NOT TRUE) AS gone`;
    return r?.gone === false;
  }
  /*
   * The people and territories are the same (hash), so a customer can only have left by a change of the assignment. Its
   * row normally ends at that moment; a transfer with an earlier effective day ends it in the past, and then the row
   * after it, or the customer without one, says when it was really done.
   */
  const since = new Date(file.startedAt.getTime() - CLOCK_MARGIN_MS);
  const was =
    v.scope === 'TERRITORY_SUBTREE'
      ? Prisma.sql`(${scope.sql(v, Prisma.sql`a.user_id`)} OR ${scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`a.territory_node_id`)})`
      : scope.sql(v, Prisma.sql`a.user_id`);
  const [r] = await tx.$queryRaw<{ gone: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM customers c JOIN customer_assignments a ON a.customer_id = c.id AND a.valid_to IS NOT NULL
       WHERE c.updated_at > ${since} AND (${scope.customerSql(v, 'c')}) IS NOT TRUE AND ${was}
         AND (a.valid_to > ${since}
              OR EXISTS (SELECT 1 FROM customer_assignments n
                          WHERE n.customer_id = c.id AND n.created_at > ${since} AND n.valid_from >= a.valid_to)
              OR NOT EXISTS (SELECT 1 FROM customer_assignments o
                              WHERE o.customer_id = c.id AND o.valid_to IS NULL))) AS gone`;
  return r?.gone === false;
}
