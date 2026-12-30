import type { IsoDay } from '../../common/dates.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { CALENDAR_LAYERS, type FILTER_FOR, type FilterKind, MAP_LAYERS } from '../../contracts/insights.js';
import { layerAccess } from '../calendar/calendar-layers.js';
import { derive, kpiAccess, type Viewer } from '../kpi/catalogue.js';
import { MAP_LAYER_ACCESS } from '../map/map-layers.js';
import { formulasOn, versionOn } from '../kpi/definitions.js';
import { BUILDER_MODULE, datasetOpen, fieldOpen, loadDatasets } from '../builder/catalogue.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { PERM } from '../../rbac/permission-keys.js';
import { refuseReport, reportSets } from '../reports/report-access.js';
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
  /**
   * The choice names the screen's subject (a calendar or map of this person or node), not a filter of figures: it is
   * offered wherever the scope opens it, also when the caller's figures could not be filtered (P11-B9-10).
   */
  subject?: true;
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
  const { sets, refusal } = reportSets((await reportOf(c, key)).def, c.viewer);
  if (refusal) throw refuseReport(refusal);
  return sets;
}

/**
 * B9 (§7.1, §7.2): one set per layer whose module is on and whose key the caller holds — the layer's own key, so a
 * person or node is offered when one layer of the screen opens it. No layer at all: the screen refuses the caller (one's
 * own calendar needs no filter).
 */
function layerSets(layers: readonly { key: string; module: string | null }[]) {
  return (c: SurfaceContext): Promise<string[][]> => {
    const on = layers.filter((l) => !l.module || c.viewer.modules.has(l.module));
    const sets = [...new Set(on.filter((l) => c.viewer.permissions.has(l.key)).map((l) => l.key))].map((k) => [k]);
    if (sets.length) return Promise.resolve(sets);
    if (!on.length && layers.length)
      return Promise.reject(new AppError('MODULE_NOT_ENABLED', 'This module is not enabled'));
    return Promise.reject(new AppError('FORBIDDEN', 'You do not have access to this function'));
  };
}
/** A calendar or map is of a person or a node of either tree; teams and customers are no subject of theirs. */
const PLACE_KINDS: readonly FilterKind[] = ['NODE', 'TERRITORY_NODE', 'EMPLOYEE'];

/** B8 (§8.2b): the dataset of the builder; unknown 404, closed as the builder answers. */
async function datasetOf(c: SurfaceContext, key: string | undefined) {
  if (!key) throw invalid('Name the dataset', [{ path: 'key', code: 'REQUIRED' }]);
  const d = (await loadDatasets(c.tx)).find((x) => x.key === key);
  if (!d) throw new AppError('NOT_FOUND', 'Not found');
  const off = [BUILDER_MODULE, d.module].find((m) => m && !c.viewer.modules.has(m));
  if (off) throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { module: off });
  if (!datasetOpen(d, c.viewer, PERM.reportBuilderUse))
    throw new AppError('FORBIDDEN', 'You do not have access to this function');
  return d;
}
/** The kinds a dataset can be filtered by: its open fields of people, customers and nodes of either tree. */
async function datasetKinds(c: SurfaceContext, key: string | undefined): Promise<readonly FilterKind[]> {
  const d = await datasetOf(c, key);
  const kinds = new Set<FilterKind>();
  for (const f of d.fields.filter((x) => fieldOpen(x, c.viewer))) {
    if (f.type === 'user') kinds.add('EMPLOYEE');
    if (f.type === 'customer') kinds.add('CUSTOMER');
    if (f.type === 'node' && f.tree === REPORTING_TREE) kinds.add('NODE');
    if (f.type === 'node' && f.tree === TERRITORY_TREE) kinds.add('TERRITORY_NODE');
  }
  return [...kinds];
}

/** B5 adds DASHBOARD, B8 DATASET: one entry each. */
export const FIGURE_SURFACES: Partial<Record<FilterFor, FigureSurface>> = {
  KPI: { kinds: () => Promise.resolve(FIGURE_KINDS), sets: kpiSets },
  REPORT: { kinds: async (c, key) => (await reportOf(c, key)).def.pickers, sets: reportSetsOf },
  DATASET: {
    kinds: datasetKinds,
    sets: async (c, key) => [[PERM.reportBuilderUse, ...(await datasetOf(c, key)).viewKeys]],
  },
  CALENDAR: {
    kinds: () => Promise.resolve(PLACE_KINDS),
    sets: layerSets(CALENDAR_LAYERS.map(layerAccess)),
    subject: true,
  },
  MAP: {
    kinds: () => Promise.resolve(PLACE_KINDS),
    sets: layerSets(MAP_LAYERS.map((l) => MAP_LAYER_ACCESS[l])),
    subject: true,
  },
};
