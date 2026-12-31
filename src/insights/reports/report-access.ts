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
import { opensNodesOf, seesAll, type Visible } from '../../rbac/scope.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import { FigureAccess } from '../kpi/figure-access.js';
import type { Filters } from '../kpi/figure-reader.js';
import type { LoadedReport } from './report-definitions.js';
import type { ColumnDef, ReportDef } from './report-types.js';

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
  def: Pick<ReportDef, 'module' | 'viewKeys' | 'openWithDataView' | 'exportKeys'>,
  v: Viewer,
  purpose: Purpose,
  /** Rows that are nodes of this tree (RPT-16, RPT-17, `LoadedReport.nodeTree`) */
  tree: string | null = null,
) {
  if (!v.modules.has(def.module)) return { sets: [], refusal: { module: def.module } satisfies Refusal };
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

/** May the caller see this column at all? A key of its own is needed whatever opened the report (but `byDataView`). */
export const columnOpen = (c: ColumnDef, v: Viewer): boolean =>
  !c.off &&
  (!c.module || v.modules.has(c.module)) &&
  (c.modules ?? []).every((m) => v.modules.has(m)) &&
  columnSets(c, v).length > 0;

/** The sets of keys by which the caller may see a column with keys of its own; its values are open in the scope of each. */
export const columnSets = (c: ColumnDef, v: Viewer): string[][] =>
  [c.requires ?? [], ...(c.byDataView ? [[PERM.reportDataView]] : [])].filter((keys) =>
    keys.every((k) => v.permissions.has(k)),
  );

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
