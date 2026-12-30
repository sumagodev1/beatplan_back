import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import type { IsoDay } from '../../common/dates.js';
import { AppError } from '../../common/errors/app-error.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { seesAll, type Visible } from '../../rbac/scope.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import { FigureAccess } from '../kpi/figure-access.js';
import type { Filters } from '../kpi/figure-reader.js';
import type { ColumnDef, ReportDef } from './report-types.js';

/** Why a report is closed: the key that is missing, or the module that is off. */
type Refusal = { module: string } | { missing: string[] };

/** The sets of keys that open a report (§4.1, §8.2b): its own view keys, or `report.data.view` in their place. */
export function reportSets(def: Pick<ReportDef, 'module' | 'viewKeys' | 'openWithDataView'>, v: Viewer) {
  if (!v.modules.has(def.module)) return { sets: [], refusal: { module: def.module } satisfies Refusal };
  const standard = PERM.reportStandardView;
  const missing = [standard, ...def.viewKeys].filter((k) => !v.permissions.has(k));
  const sets: string[][] = missing.length ? [] : [[standard, ...def.viewKeys]];
  if (def.openWithDataView && v.permissions.has(standard) && v.permissions.has(PERM.reportDataView))
    sets.push([standard, PERM.reportDataView]);
  return { sets, refusal: sets.length ? null : ({ missing } satisfies Refusal) };
}

export function refuseReport(r: Refusal): AppError {
  return 'module' in r
    ? new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { module: r.module })
    : new AppError('FORBIDDEN', 'You do not have access to this report', {
        permission: r.missing[0],
        missing: r.missing,
      });
}

/** May the caller see this column at all? A key of its own is needed whatever opened the report. */
export const columnOpen = (c: ColumnDef, v: Viewer): boolean =>
  !c.off &&
  (!c.module || v.modules.has(c.module)) &&
  (c.modules ?? []).every((m) => v.modules.has(m)) &&
  (c.requires ?? []).every((k) => v.permissions.has(k));

/** Who may read which rows of a report. The scope of every key counts, and one of several openings is enough. */
@Injectable()
export class ReportAccess {
  constructor(readonly figures: FigureAccess) {}

  visible(auth: AuthContext, sets: readonly string[][]): Visible[] {
    const all = sets.map((keys) => this.figures.scope.visible(auth, keys, 'all'));
    return [...new Map(all.map((v) => [JSON.stringify(v.grants), v])).values()];
  }

  /** "The rows of this person are open to the caller today." */
  person(open: readonly Visible[], user: Prisma.Sql, today: IsoDay): Prisma.Sql {
    return Prisma.sql`(${Prisma.join(
      open.map((v) => this.figures.scope.figureUserSql(v, user, today)),
      ' OR ',
    )})`;
  }

  node(open: readonly Visible[], tree: string, node: Prisma.Sql, today: IsoDay): Prisma.Sql {
    return Prisma.sql`(${Prisma.join(
      open.map((v) => this.figures.scope.figureNodeSql(v, tree, node, today)),
      ' OR ',
    )})`;
  }

  /** An id that the filter options of this report do not offer answers 404 (§4.1, §8.2b). */
  async assertFilters(tx: Tx, auth: AuthContext, open: readonly Visible[], f: Filters, today: IsoDay): Promise<void> {
    const ids = Object.entries(f).filter(([, id]) => id !== undefined);
    if (!ids.length) return;
    const able: Visible[] = [];
    for (const v of open) if (await this.figures.takesFilters(tx, auth, v, today)) able.push(v);
    for (const [key, id] of ids) {
      let ok = false;
      for (const v of able) ok ||= await this.figures.offers(tx, v, { [key]: id }, today);
      if (!ok) throw new AppError('NOT_FOUND', 'Not found');
    }
  }

  all(open: readonly Visible[]): boolean {
    return open.some((v) => seesAll(v));
  }
}
