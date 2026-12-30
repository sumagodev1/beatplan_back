import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { ScopeService, Visible } from '../../rbac/scope.service.js';
import type { Owner, OwnerPart } from './builder-types.js';
import type { IdFilter } from './query-plan.js';

/**
 * Scope of the builder's rows, made of the rules of the figures and the customer list (ScopeService), never a copy of
 * them. `open`: one Visible per set of keys that opens the answer; one of them is enough (OR), within one every grant
 * must hold (AND), and a row with several owner parts takes them per grant (perGrant), as the lists of the platform do.
 */
const column = (name: string): Prisma.Sql => {
  if (!/^__[a-z0-9_]+$/.test(name)) throw new Error(`bad owner column: ${name}`);
  return Prisma.raw(`s."${name}"`);
};

function partSql(scope: ScopeService, one: Visible, p: OwnerPart, today: IsoDay): Prisma.Sql {
  if ('person' in p) {
    const c = column(p.person);
    return Prisma.sql`(${c} IS NOT NULL AND ${scope.figureUserSql(one, c, today)})`;
  }
  if ('node' in p) {
    const c = column(p.node);
    return Prisma.sql`(${c} IS NOT NULL AND ${scope.figureNodeSql(one, p.tree, c, today)})`;
  }
  return scope.ownerSql(one, column(p.customer.assigned), column(p.customer.territory));
}

export function ownerScope(scope: ScopeService, owner: Owner, open: readonly Visible[], today: IsoDay): Prisma.Sql {
  if (!open.length) return Prisma.sql`FALSE`;
  const join = owner.join === 'ALL' ? ' AND ' : ' OR ';
  return Prisma.sql`(${Prisma.join(
    open.map((v) =>
      scope.perGrant(v, (one, grant) =>
        // ORG: every row of the organization, also one without a person or node (a plan of nobody, a target of no
        // node); a subtree or OWN keeps the check that the part is there and in it
        grant === 'ORG'
          ? Prisma.sql`TRUE`
          : Prisma.sql`(${Prisma.join(
              owner.parts.map((p) => partSql(scope, one, p, today)),
              join,
            )})`,
      ),
    ),
    ' OR ',
  )})`;
}

/**
 * The ids of a filter that are outside the scope of the answer (§5.4): a person, a node of the field's tree or a
 * customer that the same openings would not show. An own query answers 404 for them, a stored view no rows.
 */
export async function idsOutside(
  tx: Tx,
  scope: ScopeService,
  open: readonly Visible[],
  f: IdFilter,
  today: IsoDay,
): Promise<string[]> {
  if (!open.length) return f.ids;
  const x = Prisma.raw('x');
  const any = (part: (v: Visible) => Prisma.Sql) =>
    Prisma.sql`(${Prisma.join(
      open.map((v) => part(v)),
      ' OR ',
    )})`;
  let rows: { id: string }[];
  if (f.field.type === 'user')
    rows = await tx.$queryRaw`SELECT x::text AS id FROM unnest(${f.ids}::uuid[]) x
       WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = x) AND ${any((v) => scope.figureUserSql(v, x, today))}`;
  else if (f.field.type === 'node') {
    const tree = f.field.tree;
    if (!tree) return f.ids;
    rows = await tx.$queryRaw`SELECT x::text AS id FROM unnest(${f.ids}::uuid[]) x
       WHERE EXISTS (SELECT 1 FROM hierarchy_nodes n WHERE n.id = x AND n.tree_key = ${tree})
         AND ${any((v) => scope.figureNodeSql(v, tree, x, today))}`;
  } else
    rows = await tx.$queryRaw`SELECT c.id::text AS id FROM customers c
       WHERE c.id = ANY(${f.ids}::uuid[]) AND ${any((v) => scope.customerSql(v, 'c'))}`;
  const ok = new Set(rows.map((r) => r.id));
  return f.ids.filter((id) => !ok.has(id));
}
