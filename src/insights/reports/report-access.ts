import { Injectable } from '@nestjs/common';
import { BeatsService } from '../../beats/beats.service.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import type { IsoDay } from '../../common/dates.js';
import { AppError } from '../../common/errors/app-error.js';
import type { FilterKind } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { narrowerThan } from '../exports/narrower.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequestContext } from '../../common/context/request-context.js';
import { grantsFor } from '../../rbac/scope.js';
import { REPORTING_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import { opensNodesOf, seesAll, type Visible } from '../../rbac/scope.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import { FigureAccess } from '../kpi/figure-access.js';
import type { Filters } from '../kpi/figure-reader.js';
import { type FigureContext, NEVER_STOOD_IN } from '../kpi/figures.service.js';
import type { LoadedReport } from './report-definitions.js';
import type { ColumnDef, ReportDef, ReportRun } from './report-types.js';

/**
 * Why a report is closed: the key that is missing, the module that is off, or (rows that are nodes of one tree) no opening
 * whose scope opens nodes of that tree.
 */
type Refusal = { module: string } | { missing: string[] } | { tree: string };

/** What a run is for: the screen, or a file that leaves the system */
export type Purpose = 'VIEW' | 'EXPORT';
/** The keys that a file needs besides those that open the report. */
export const exportKeys = (def: Pick<ReportDef, 'exportKeys'>): string[] => [PERM.reportExport, ...def.exportKeys];

/**
 * The sets of keys that open a report (§4.1, §8.2b): its own view keys, or `report.data.view` in their place. For a file
 * each set also holds the keys of the export: a row is in it only when it lies in the scope of every one of them (a part
 * of the reporting tree and a part of the territory tree: in both).
 */
export function reportSets(
  def: Pick<ReportDef, 'module' | 'viewModules' | 'viewKeys' | 'openWithDataView' | 'exportKeys'>,
  v: Viewer,
  purpose: Purpose,
  /** Rows that are nodes of this tree (RPT-16, RPT-17, `LoadedReport.nodeTree`) */
  tree: string | null = null,
) {
  // also the modules of its view keys: they take those keys away, and `report.data.view` must not get around that
  const off = [def.module, ...def.viewModules].find((m) => !v.modules.has(m));
  if (off) return { sets: [], refusal: { module: off } satisfies Refusal };
  const standard = PERM.reportStandardView;
  const file = purpose === 'EXPORT' ? exportKeys(def) : [];
  const lacks = (keys: string[]) => keys.filter((k) => !v.permissions.has(k));
  const missing = lacks([standard, ...def.viewKeys, ...file]);
  const sets: string[][] = missing.length ? [] : [[standard, ...def.viewKeys, ...file]];
  const byData = [standard, PERM.reportDataView, ...file];
  if (def.openWithDataView && !lacks(byData).length) sets.push(byData);
  if (!sets.length) return { sets, refusal: { missing } satisfies Refusal };
  // §4.1: a report whose rows are nodes of a tree needs an opening that opens nodes of it, as the figures do
  const scopes = RequestContext.get()?.scopes;
  const fit = tree ? sets.filter((keys) => opensNodesOf({ grants: grantsFor(scopes, keys, 'all') }, tree)) : sets;
  return { sets: fit, refusal: fit.length ? null : ({ tree: tree! } satisfies Refusal) };
}

export function refuseReport(r: Refusal): AppError {
  if ('module' in r) return new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { module: r.module });
  if ('tree' in r) return new AppError('FORBIDDEN', 'You do not have access to this report', { tree: r.tree });
  return new AppError('FORBIDDEN', 'You do not have access to this report', {
    permission: r.missing[0],
    missing: r.missing,
  });
}

/** An opening that shows the caller's own work and nothing else */
export const onlyOwn = (v: Visible): boolean => v.grants.every((g) => g.scope === 'OWN');

/** May the caller see this column at all? A key of its own is needed whatever opened the report (but `byDataView`). */
export const columnOpen = (c: ColumnDef, v: Viewer): boolean =>
  !c.off &&
  (!c.module || v.modules.has(c.module)) &&
  (c.modules ?? []).every((m) => v.modules.has(m)) &&
  columnSets(c, v).length > 0;

/**
 * The sets of keys by which the caller may see a column with keys of its own; its values are open in the scope of each.
 * `report.data.view` never takes the place of a key for location data.
 */
export const columnSets = (c: ColumnDef, v: Viewer): string[][] =>
  [
    c.requires ?? [],
    ...(c.byDataView ? [[PERM.reportDataView, ...(c.requires ?? []).filter((k) => NEVER_STOOD_IN.includes(k))]] : []),
  ].filter((keys) => keys.every((k) => v.permissions.has(k)));

/** Does `report.data.view` open this report for the caller (beside, or in place of, its view keys)? */
export const byDataKey = (def: Pick<ReportDef, 'openWithDataView'>, v: Viewer): boolean =>
  def.openWithDataView && v.permissions.has(PERM.reportDataView);

/**
 * The context in which a report whose rows are figures asks for them (RPT-14, 16, 17, 23; P11-B204): `report.data.view`
 * opens them in its scope as it opens the report, and a figure's own keys count together with those of the report. The
 * screens of the figures, the dashboards and the targets never get it.
 */
export const reportFigures = (run: Pick<ReportRun, 'c' | 'def'>): FigureContext => ({
  ...run.c,
  surfaces: [PERM.reportStandardView],
  report: {
    viewKeys: run.def.viewKeys,
    standIn: byDataKey(run.def, run.c.viewer) ? [PERM.reportStandardView, PERM.reportDataView] : null,
  },
});

/**
 * The report with an order that the caller may use: its default order, or, when that column is closed to them (or the
 * figure is switched off), the name of the person, node or customer, else the first open column. Everything that falls back
 * to the default order reads it from here, also the order of rows with equal values: it would tell something about a closed column.
 */
export function withOpenOrder<T extends Pick<ReportDef, 'columns' | 'defaultSort'>>(def: T, v: Viewer): T {
  const by = def.columns.find((c) => c.key === def.defaultSort.key);
  if (!by || columnOpen(by, v)) return def;
  const able = def.columns.filter((c) => c.sortable && columnOpen(c, v));
  const next = able.find((c) => ['PERSON', 'NODE', 'SUBJECT', 'CUSTOMER'].includes(c.type)) ?? able[0];
  return next ? { ...def, defaultSort: { key: next.key, dir: 'ASC' } } : def;
}

/** Common filters → what is chosen. */
export const PICKER_OF = {
  nodeId: 'NODE',
  territoryNodeId: 'TERRITORY_NODE',
  teamId: 'TEAM',
  userId: 'EMPLOYEE',
  customerId: 'CUSTOMER',
  beatId: 'BEAT',
} as const satisfies Record<string, FilterKind>;
export const CUSTOMERS_MODULE = 'customers';
const PICKER_MODULE: Partial<Record<FilterKind, string>> = { CUSTOMER: CUSTOMERS_MODULE, BEAT: 'beat_planning' };
/** The common filters of a report for this organization: none of a module that is off. */
export const pickersOf = (def: Pick<ReportDef, 'pickers'>, v: Viewer): FilterKind[] =>
  def.pickers.filter((k) => !PICKER_MODULE[k] || v.modules.has(PICKER_MODULE[k]));

/** Who may read which rows of a report. The scope of every key counts, and one of several openings is enough. */
@Injectable()
export class ReportAccess {
  constructor(
    readonly figures: FigureAccess,
    private readonly beats: BeatsService,
  ) {}

  visible(auth: AuthContext, sets: readonly string[][]): Visible[] {
    const all = sets.map((keys) => this.figures.scope.visible(auth, keys, 'all'));
    return [...new Map(all.map((v) => [JSON.stringify(v.grants), v])).values()];
  }

  /**
   * The openings of a file are not those of the screen: it holds only the area that the caller may export. It says
   * nothing about rows, only about scopes. null: no file for the caller.
   */
  narrower(auth: AuthContext, r: Pick<LoadedReport, 'def' | 'nodeTree'>, v: Viewer): boolean | null {
    const [view, file] = (['VIEW', 'EXPORT'] as const).map((p) =>
      this.visible(auth, reportSets(r.def, v, p, r.nodeTree).sets),
    );
    if (!file!.length) return null;
    // one rule for every source of exports (P11-C84)
    return narrowerThan(view!, file!);
  }

  /** "The rows of this person are open to the caller today." */
  person(open: readonly Visible[], user: Prisma.Sql, today: IsoDay): Prisma.Sql {
    return Prisma.sql`(${Prisma.join(
      open.map((v) => this.figures.scope.figureUserSql(v, user, today)),
      ' OR ',
    )})`;
  }

  /** "This customer is open to the caller": in the customer list of every key of one opening (§4.2b, RPT-10). */
  customer(open: readonly Visible[], alias: string): Prisma.Sql {
    return Prisma.sql`(${Prisma.join(
      open.map((v) => this.figures.scope.customerSql(v, alias)),
      ' OR ',
    )})`;
  }

  node(open: readonly Visible[], tree: string, node: Prisma.Sql, today: IsoDay): Prisma.Sql {
    return Prisma.sql`(${Prisma.join(
      open.map((v) => this.figures.scope.figureNodeSql(v, tree, node, today)),
      ' OR ',
    )})`;
  }

  /**
   * "The targets of this node are open to the caller" (RPT-23): the nodes of their figures, and for somebody who sees only
   * their own work the node they are placed at, as on the screen of the targets. No figure of it is open to them.
   */
  target(open: readonly Visible[], node: Prisma.Sql, today: IsoDay): Prisma.Sql {
    const own = open.filter(onlyOwn);
    const placed = own.map(
      (v) => Prisma.sql`${node} IN (SELECT a.node_id FROM node_user_assignments a
         WHERE a.user_id = ${v.actorId}::uuid AND a.tree_key = ${REPORTING_TREE} AND ${validOn('a', today)})`,
    );
    return Prisma.sql`(${Prisma.join([this.node(open, REPORTING_TREE, node, today), ...placed], ' OR ')})`;
  }

  /** Beat `alias` can be chosen by this opening: the beat list with the keys of the report (§4.2a). */
  beat(v: Visible, alias: string, today: IsoDay): Prisma.Sql {
    const b = Prisma.raw(alias);
    return Prisma.sql`(${b}.deleted_at IS NULL AND ${this.beats.beatSql({ visible: v, actorId: v.actorId, today }, alias)})`;
  }

  /** Customer `alias` can be chosen by this opening. */
  choice(v: Visible, alias: string): Prisma.Sql {
    return Prisma.sql`(${Prisma.raw(alias)}.deleted_at IS NULL AND ${this.figures.scope.customerSql(v, alias)})`;
  }

  private async offers(tx: Tx, v: Visible, key: string, id: string, today: IsoDay): Promise<boolean> {
    if (key !== 'customerId' && key !== 'beatId') return this.figures.offers(tx, v, { [key]: id }, today);
    const [r] = await tx.$queryRaw<{ ok: boolean }[]>(
      key === 'beatId'
        ? Prisma.sql`SELECT EXISTS (SELECT 1 FROM beats b WHERE b.id = ${id}::uuid AND ${this.beat(v, 'b', today)}) AS ok`
        : Prisma.sql`SELECT EXISTS (SELECT 1 FROM customers c WHERE c.id = ${id}::uuid AND ${this.choice(v, 'c')}) AS ok`,
    );
    return r?.ok === true;
  }

  /** An id that the filter options of this report do not offer answers 404 (§4.1, §8.2b). */
  async assertFilters(
    tx: Tx,
    auth: AuthContext,
    open: readonly Visible[],
    f: Filters & { customerId?: string; beatId?: string },
    today: IsoDay,
  ): Promise<void> {
    const ids = Object.entries(f).filter(([, id]) => id !== undefined);
    if (!ids.length) return;
    // myself, also when nobody else is open to me (no choice is offered then): whoever opens the report sees their own rows
    if (open.length && ids.every(([key, id]) => key === 'userId' && id === auth.userId)) return;
    const able = await this.figures.takesFilters(tx, auth, open, today);
    for (const [key, id] of ids) {
      let ok = false;
      for (const v of able) ok ||= await this.offers(tx, v, key, id, today);
      if (!ok) throw new AppError('NOT_FOUND', 'Not found');
    }
  }

  all(open: readonly Visible[]): boolean {
    return open.some((v) => seesAll(v));
  }
}
