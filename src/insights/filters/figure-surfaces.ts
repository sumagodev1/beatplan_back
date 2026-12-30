import type { IsoDay } from '../../common/dates.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { DashboardFilter } from '../../contracts/dashboards.js';
import { type FILTER_FOR, FILTER_KINDS, type FilterKind } from '../../contracts/insights.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { compareGrants, type ScopeGrant } from '../../rbac/scope.js';
import {
  alertsFor,
  cardOn,
  codesFor,
  countsFor,
  filtersOf,
  openingKeys,
  shows,
  surfacesOf,
  templatesFor,
  widgetsOf,
} from '../dashboards/store.js';
import { derive, kpiAccess, type KpiFormula, type Viewer } from '../kpi/catalogue.js';
import { formulasOn, versionOn } from '../kpi/definitions.js';
import type { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';
import { ALERT_ACCESS, COUNT_ACCESS, WIDGET_CATALOGUE } from '../widgets/catalogue.js';

export type FilterFor = (typeof FILTER_FOR)[number];
export type SurfaceContext = {
  tx: Tx;
  today: IsoDay;
  viewer: Viewer;
  /** Surface keys of the figures that the caller holds */
  surfaces: readonly string[];
  definitions: KpiDefinitionsService;
  grantOf: (key: string) => ScopeGrant;
  authz: EffectiveAuthz;
  /** The signed-in session: the phone has its own dashboards */
  channel: 'WEB' | 'MOBILE';
  /** The kind that is asked for */
  kind: FilterKind;
};
/**
 * Keys that open options together. `direct`: the ids are checked on their own (cards about work, §3.3). Otherwise they
 * are filters of figures, which also need a subject that can be filtered (`FigureAccess.takesFilters`).
 */
export type KeySet = string[] | { keys: string[]; direct: true };
/**
 * A screen with filters (PHASE11_CONTRACT §8.2b): which keys open its options. Every set holds only keys the caller has,
 * of modules that are on; an option is offered when one set opens it. No set → the screen itself refuses the caller, so
 * `sets` throws the same error.
 */
export type FigureSurface = {
  kinds: (c: SurfaceContext, key: string | undefined) => Promise<readonly FilterKind[]>;
  sets: (c: SurfaceContext, key: string | undefined) => Promise<KeySet[]>;
};
/** The kinds that figures can be filtered by; a customer is no filter of a KPI. */
const FIGURE_KINDS: readonly FilterKind[] = ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE'];
const MAX_CODES = 30;

/** Keys of a figure; a component whose module is off is no part of the score, so its key is not needed. */
const keysOf = (f: KpiFormula, formulas: ReadonlyMap<string, KpiFormula | null>, leftOut: readonly string[]) =>
  f.kind === 'COMPOSITE'
    ? Object.keys(f.components ?? {})
        .filter((x) => !leftOut.includes(x))
        .flatMap((x) => derive(formulas.get(x) ?? null, formulas).requires)
    : derive(f, formulas).requires;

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
    const requires = keysOf(f, formulas, a.leftOut);
    for (const s of c.surfaces) sets.push([...new Set([s, ...requires])]);
  }
  if (sets.length) return sets;
  if (off && c.surfaces.length) throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { key: codes });
  throw new AppError('FORBIDDEN', 'You do not have access to this function');
}

const FILTER_OF: Record<FilterKind, DashboardFilter> = {
  NODE: 'nodeId',
  TERRITORY_NODE: 'territoryNodeId',
  TEAM: 'teamId',
  EMPLOYEE: 'userId',
  CUSTOMER: 'customerId',
};

/**
 * Every card of the dashboard that the person sees and that takes this kind of filter, with the keys that its data
 * checks (`DashboardsService.card`). A dashboard that is not theirs is 404, as for its layout.
 */
async function dashboardSets(c: SurfaceContext, key: string | undefined): Promise<KeySet[]> {
  if (!key) throw invalid('Name the dashboard', [{ path: 'key', code: 'REQUIRED' }]);
  const t = (await templatesFor(c.tx, c.authz, c.channel)).find((x) => x.key === key);
  if (!t) throw new AppError('NOT_FOUND', 'Not found');
  const surfaces = surfacesOf(t, c.authz.permissions);
  const kpis = await c.definitions.load(c.tx);
  const formulas = formulasOn(kpis, c.today);
  const show = { viewer: c.viewer, surfaces, kpis, today: c.today };
  const sets: KeySet[] = [];
  for (const w of await widgetsOf(c.tx, t.id)) {
    const e = WIDGET_CATALOGUE[w.widget];
    if (!cardOn(w, c.channel) || !shows(w, show) || !filtersOf(w, c.viewer).includes(FILTER_OF[c.kind])) continue;
    const add = (keys: readonly string[], direct: boolean) => {
      for (const s of surfaces) {
        const all = [...new Set([s, ...keys, ...(c.kind === 'CUSTOMER' ? [PERM.customerView] : [])])];
        sets.push(direct ? { keys: all, direct } : all);
      }
    };
    if (w.widget === 'org_counts') for (const k of countsFor(w, show)) add([COUNT_ACCESS[k].requires], true);
    else if (w.widget === 'alerts') for (const x of alertsFor(w, show)) add([ALERT_ACCESS[x.alert].requires], true);
    else if (e.codes) {
      // people in a ranking are named: the widest of its keys has to open them too
      const [also] = openingKeys(w, c.viewer).sort((a, b) => compareGrants(c.grantOf(b), c.grantOf(a)));
      for (const code of codesFor(w, show)) {
        const f = formulas.get(code)!;
        const a = kpiAccess(f, formulas, c.viewer);
        if (a.allowed) add([...keysOf(f, formulas, a.leftOut), ...(also ? [also] : [])], false);
      }
    } else if (e.anyOf) for (const k of openingKeys(w, c.viewer)) add([k], true);
    else add(e.requires, true);
  }
  return sets;
}

/** B6a adds REPORT, B8 DATASET, B9 CALENDAR and MAP: one entry each. */
export const FIGURE_SURFACES: Partial<Record<FilterFor, FigureSurface>> = {
  KPI: { kinds: () => Promise.resolve(FIGURE_KINDS), sets: kpiSets },
  DASHBOARD: { kinds: () => Promise.resolve(FILTER_KINDS), sets: dashboardSets },
};
