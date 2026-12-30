import type { IsoDay } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import type { DashboardFilter } from '../../contracts/dashboards.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { Visible } from '../../rbac/scope.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import type { FigureAccess } from '../kpi/figure-access.js';

export type CardFilters = Partial<Record<DashboardFilter, string>>;
export type CardBase = {
  tx: Tx;
  auth: AuthContext;
  viewer: Viewer;
  now: Date;
  today: IsoDay;
  timezone: string;
  language: string;
};

/** What a card about work, attendance or alerts may read (PHASE11_CONTRACT §3.3). */
export type Card = CardBase & {
  visible: Visible;
  filters: CardFilters;
  /** Person `id` is in the scope of the dashboard key and of every key of the card */
  inScope: (id: Prisma.Sql) => Prisma.Sql;
  /** Person `id` passes the filters node, territory node, team and employee, as placed today */
  chosen: (id: Prisma.Sql) => Prisma.Sql;
  /** Both */
  people: (id: Prisma.Sql) => Prisma.Sql;
  /** The record of customer `id` passes the customer filter */
  customer: (id: Prisma.Sql) => Prisma.Sql;
};

const and = (parts: Prisma.Sql[]) => (parts.length ? Prisma.sql`(${Prisma.join(parts, ' AND ')})` : Prisma.sql`TRUE`);

/** Person `id` has the primary place in the subtree of `node` today. */
const under = (treeKey: string, node: string, id: Prisma.Sql, today: IsoDay) => Prisma.sql`${id} IN (
  SELECT a.user_id FROM node_user_assignments a JOIN hierarchy_closure c ON c.descendant_id = a.node_id
   WHERE c.ancestor_id = ${node}::uuid AND a.tree_key = ${treeKey} AND a.is_primary AND ${validOn('a', today)})`;

export function chosenSql(f: CardFilters, id: Prisma.Sql, today: IsoDay): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (f.nodeId) parts.push(under(REPORTING_TREE, f.nodeId, id, today));
  if (f.territoryNodeId) parts.push(under(TERRITORY_TREE, f.territoryNodeId, id, today));
  if (f.teamId)
    parts.push(Prisma.sql`${id} IN (SELECT tm.user_id FROM team_memberships tm
      WHERE tm.team_id = ${f.teamId}::uuid AND ${validOn('tm', today)})`);
  if (f.userId) parts.push(Prisma.sql`${id} = ${f.userId}::uuid`);
  return and(parts);
}

/**
 * Opens a card through one of the keys of the dashboard AND every key of the card. Every filter must be in that scope,
 * a customer also in the scope of the key of customers; null = none of the keys opens them all.
 */
export async function openCard(
  access: FigureAccess,
  base: CardBase,
  surfaces: readonly string[],
  requires: readonly string[],
  filters: CardFilters,
): Promise<Card | null> {
  for (const surface of surfaces) {
    const visible = access.scope.visible(base.auth, [surface, ...requires], 'all');
    const { customerId, ...people } = filters;
    if (!(await access.filtersOpen(base.tx, visible, people, base.today))) continue;
    if (customerId) {
      const customers = access.scope.visible(base.auth, [surface, ...requires, PERM.customerView], 'all');
      if (!(await access.filtersOpen(base.tx, customers, { customerId }, base.today))) continue;
    }
    return card(access, base, visible, filters);
  }
  return null;
}

/** A card about the signed-in person: needs no key and takes no filter. */
export const ownCard = (access: FigureAccess, base: CardBase): Card =>
  card(access, base, { actorId: base.auth.userId, grants: [{ scope: 'OWN', maxDepth: null }] }, {});

function card(access: FigureAccess, base: CardBase, visible: Visible, filters: CardFilters): Card {
  const inScope = (id: Prisma.Sql) => access.scope.figureUserSql(visible, id, base.today);
  const chosen = (id: Prisma.Sql) => chosenSql(filters, id, base.today);
  return {
    ...base,
    visible,
    filters,
    inScope,
    chosen,
    people: (id) => and([inScope(id), chosen(id)]),
    customer: (id) => (filters.customerId ? Prisma.sql`${id} = ${filters.customerId}::uuid` : Prisma.sql`TRUE`),
  };
}
