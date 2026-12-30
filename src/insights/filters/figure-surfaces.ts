import type { IsoDay } from '../../common/dates.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { FILTER_FOR, FilterKind } from '../../contracts/insights.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { derive, kpiAccess, type Viewer } from '../kpi/catalogue.js';
import { formulasOn, versionOn } from '../kpi/definitions.js';
import { pickersOf, refuseReport, reportSets } from '../reports/report-access.js';
import type { ReportDefinitions } from '../reports/report-definitions.js';
import type { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';

export type FilterFor = (typeof FILTER_FOR)[number];
export type SurfaceContext = {
  tx: Tx;
  today: IsoDay;
  viewer: Viewer;
  /** Surface keys of the figures that the caller holds */
  surfaces: readonly string[];
  definitions: KpiDefinitionsService;
  reports: ReportDefinitions;
};
/**
 * A screen with filters (PHASE11_CONTRACT §8.2b): which keys open its options. Every set holds only keys the caller has,
 * of modules that are on; an option is offered when one set opens it. No set → the screen itself refuses the caller, so
 * `sets` throws the same error.
 */
export type FigureSurface = {
  kinds: (c: SurfaceContext, key: string | undefined) => Promise<readonly FilterKind[]>;
  sets: (c: SurfaceContext, key: string | undefined) => Promise<string[][]>;
};
/** The kinds that figures can be filtered by; a customer is no filter of a KPI. */
const FIGURE_KINDS: readonly FilterKind[] = ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE'];
const MAX_CODES = 30;

/** Every KPI of the screen with every held surface key: the options of all of them together. */
async function kpiSets(c: SurfaceContext, key: string | undefined): Promise<string[][]> {
  const codes = [...new Set((key ?? '').split(',').filter(Boolean))];
  if (!codes.length) throw invalid('Name the figures of the screen', [{ path: 'key', code: 'REQUIRED' }]);
  if (codes.length > MAX_CODES)
    throw invalid('Too many figures', [{ path: 'key', code: 'OUT_OF_RANGE', params: { max: MAX_CODES } }]);
  const all = await c.definitions.load(c.tx);
  const formulas = formulasOn(all, c.today);
  const sets: string[][] = [];
  let off = false;
  for (const code of codes) {
    const k = all.find((x) => x.code === code);
    if (!k) throw invalid('Unknown figure', [{ path: 'key', code: 'UNKNOWN_KPI', params: { code } }]);
    const f = k.active ? versionOn(k.versions, c.today)?.formula : null;
    if (!f) continue;
    const a = kpiAccess(f, formulas, c.viewer);
    if (!a.allowed) {
      off ||= a.reason === 'MODULE';
      continue;
    }
    // a component whose module is off is no part of the score, so its key is not needed
    const requires =
      f.kind === 'COMPOSITE'
        ? Object.keys(f.components ?? {})
            .filter((x) => !a.leftOut.includes(x))
            .flatMap((x) => derive(formulas.get(x) ?? null, formulas).requires)
        : derive(f, formulas).requires;
    for (const s of c.surfaces) sets.push([...new Set([s, ...requires])]);
  }
  if (sets.length) return sets;
  if (off && c.surfaces.length) throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { key: codes });
  throw new AppError('FORBIDDEN', 'You do not have access to this function');
}

/** The report whose filters these are; hidden or unknown is 404, as for its run. */
async function reportOf(c: SurfaceContext, key: string | undefined) {
  if (!key) throw invalid('Name the report', [{ path: 'key', code: 'REQUIRED' }]);
  const [r] = await c.reports.load(c.tx, key);
  if (!r || r.hidden) throw new AppError('NOT_FOUND', 'Report not found');
  return r;
}
async function reportSetsOf(c: SurfaceContext, key: string | undefined): Promise<string[][]> {
  const { sets, refusal } = reportSets((await reportOf(c, key)).def, c.viewer, 'VIEW');
  if (refusal) throw refuseReport(refusal);
  return sets;
}

/** B5 adds DASHBOARD, B8 DATASET, B9 CALENDAR and MAP: one entry each. */
export const FIGURE_SURFACES: Partial<Record<FilterFor, FigureSurface>> = {
  KPI: { kinds: () => Promise.resolve(FIGURE_KINDS), sets: kpiSets },
  REPORT: { kinds: async (c, key) => pickersOf((await reportOf(c, key)).def, c.viewer), sets: reportSetsOf },
};
