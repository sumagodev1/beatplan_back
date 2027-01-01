import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { withoutNestedLoops } from '../../../prisma/without-nested-loops.js';
import { ScopeService } from '../../../rbac/scope.service.js';
import { PERM } from '../../../rbac/permission-keys.js';
import { byDataKey } from '../report-access.js';
import { ReportDatasets } from '../report-datasets.js';
import type { RawRow, ReportDataset, ReportRun } from '../report-types.js';

const SUBTREE = { ORG_REPORTING: 'REPORTING_SUBTREE', TERRITORY: 'TERRITORY_SUBTREE' } as const;
type Tree = keyof typeof SUBTREE;
const CUSTOMER_VIEW = 'customer.record.view';
/** Own filter of RPT-16 and 17: the rows are the nodes of these levels of the tree (keys of `hierarchy_levels`) */
export const LEVEL_FILTER = 'level';
/** Texts of the filter `level` per tree; those of the reporting tree are registered with RPT-23 (targets.ts) */
const LEVEL_TEXTS = { ORG_REPORTING: 'hierarchy_levels', TERRITORY: 'territory_levels' } as const;
/** Own filter of RPT-14: the smallest number of planned visits of a row in the period (§4.2c) */
export const MIN_PLANNED = 'min_planned';
const PLANNED = 'planned_visits';

/**
 * Who manages a node (§4.2, "manager" of RPT-16 and 17): the people placed on the node itself today (primary or not)
 * who hold an active role whose data scope is the subtree of that tree. Names in tree order of nothing: by name.
 */
async function managers(tx: Tx, run: ReportRun, tree: Tree, ids: string[]): Promise<Map<string, string>> {
  const rows = await tx.$queryRaw<{ id: string; names: string }[]>`
    SELECT a.node_id::text AS id, string_agg(DISTINCT u.full_name, ', ' ORDER BY u.full_name) AS names
      FROM node_user_assignments a
      JOIN users u ON u.id = a.user_id AND u.status = 'ACTIVE'
     WHERE a.node_id = ANY(${ids}::uuid[]) AND a.tree_key = ${tree}
       AND a.effective_from <= ${run.c.today}::date AND (a.effective_to IS NULL OR a.effective_to >= ${run.c.today}::date)
       AND EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                    WHERE ur.user_id = a.user_id AND r.status = 'ACTIVE' AND r.data_scope::text = ${SUBTREE[tree]})
     GROUP BY a.node_id`;
  return new Map(rows.map((r) => [r.id, r.names]));
}

/** People with their primary place of the tree in the node's subtree today, as far as the caller may see them. */
async function people(scope: ScopeService, tx: Tx, run: ReportRun, tree: Tree, ids: string[]) {
  const open = run.open.map((v) => scope.figureUserSql(v, Prisma.sql`a.user_id`, run.c.today));
  const rows = await tx.$queryRaw<{ id: string; n: number }[]>`
    SELECT c.ancestor_id::text AS id, count(DISTINCT a.user_id)::int AS n
      FROM hierarchy_closure c
      JOIN node_user_assignments a ON a.node_id = c.descendant_id AND a.tree_key = ${tree} AND a.is_primary
       AND a.effective_from <= ${run.c.today}::date AND (a.effective_to IS NULL OR a.effective_to >= ${run.c.today}::date)
      JOIN users u ON u.id = a.user_id AND u.status = 'ACTIVE'
     WHERE c.ancestor_id = ANY(${ids}::uuid[]) AND (${open.length ? Prisma.join(open, ' OR ') : Prisma.sql`FALSE`})
     GROUP BY c.ancestor_id`;
  return new Map(rows.map((r) => [r.id, r.n]));
}

/**
 * Customers of the territory subtree of the node that the caller may see (`customer.record.view`, or `report.data.view`
 * in its place); in a file also within the scope of every export key (§6.1, review of c47bf95).
 */
async function customers(scope: ScopeService, tx: Tx, run: ReportRun, ids: string[]) {
  const keys = [
    ...(run.c.viewer.permissions.has(CUSTOMER_VIEW) ? [CUSTOMER_VIEW] : []),
    // in place of the report's own view key, in its scope (§4.1, P11-B204)
    ...(byDataKey(run.def, run.c.viewer) ? [PERM.reportDataView] : []),
  ];
  const see = keys.map((k) => scope.customerSql(scope.visible(run.c.auth, [k, ...run.fileKeys]), 'x'));
  if (!see.length) return new Map<string, number>();
  const rows = await tx.$queryRaw<{ id: string; n: number }[]>`
    SELECT c.ancestor_id::text AS id, count(*)::int AS n
      FROM hierarchy_closure c JOIN customers x ON x.territory_node_id = c.descendant_id AND x.deleted_at IS NULL
     WHERE c.ancestor_id = ANY(${ids}::uuid[]) AND (${Prisma.join(see, ' OR ')})
     GROUP BY c.ancestor_id`;
  return new Map(rows.map((r) => [r.id, r.n]));
}

const nodeRows = (scope: ScopeService, key: string, tree: Tree, count: 'people' | 'customers'): ReportDataset => ({
  key,
  subject: 'NODE',
  breakdown: { by: 'CHILD_NODES', tree, levels: LEVEL_FILTER },
  columns: ['node'],
  lateColumns: ['manager', count],
  filters: ['target_type', LEVEL_FILTER],
  async late(run: ReportRun, tx: Tx, rows: RawRow[]) {
    const ids = rows.map((r) => r.key);
    if (!ids.length) return;
    const asked = new Set(run.columns.map((c) => c.key));
    // without statistics PostgreSQL would compare every person with every other, and every customer with every node
    const [names, counts] = await withoutNestedLoops(tx, async () => [
      asked.has('manager') ? await managers(tx, run, tree, ids) : new Map<string, string>(),
      !asked.has(count)
        ? new Map<string, number>()
        : count === 'people'
          ? await people(scope, tx, run, tree, ids)
          : await customers(scope, tx, run, ids),
    ]);
    for (const r of rows) {
      r.values.manager = names.get(r.key) ?? null;
      r.values[count] = counts.get(r.key) ?? 0;
    }
  },
});

/** RPT-14 Employee Productivity, RPT-16 Team and RPT-17 Territory Performance (§4.2, §4.2c). */
@Injectable()
export class PerformanceReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly scope: ScopeService,
  ) {}

  onModuleInit(): void {
    this.datasets.register({
      key: 'performance.people',
      subject: 'PERSON',
      breakdown: { by: 'PEOPLE', tree: 'ORG_REPORTING', atLeast: { [MIN_PLANNED]: PLANNED } },
      columns: [],
      filters: ['target_type', MIN_PLANNED],
      // a limit on the planned visits is for whoever may see them, never a way to learn them
      filterColumns: { [MIN_PLANNED]: PLANNED },
    });
    this.datasets.register(nodeRows(this.scope, 'performance.teams', 'ORG_REPORTING', 'people'));
    this.datasets.register(nodeRows(this.scope, 'performance.territories', 'TERRITORY', 'customers'));
    // the levels of the territory tree, for the filter `level` of RPT-17
    this.datasets.registerTexts(LEVEL_TEXTS.TERRITORY, async (tx) => {
      const rows = await tx.hierarchyLevel.findMany({
        where: { treeKey: TERRITORY_TREE, removedAt: null },
        orderBy: [{ levelOrder: 'asc' }, { key: 'asc' }],
        select: { key: true, labels: true },
      });
      return new Map(rows.map((r) => [r.key, r.labels as Record<string, string>]));
    });
  }
}
