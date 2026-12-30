import type { DashboardFilter, WidgetKey } from '../../contracts/dashboards.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { IsoDay } from '../../common/dates.js';
import { kpiAccess, type Viewer } from '../kpi/catalogue.js';
import { formulasOn, type LoadedKpi } from '../kpi/definitions.js';
import { ALERT_ACCESS, configOf, COUNT_ACCESS, isWidget, KEY_MODULE, WIDGET_CATALOGUE } from '../widgets/catalogue.js';
import { FALLBACK_TEMPLATE, type TemplateMatch } from './defaults.js';

/** Keys that open a dashboard. */
export const DASHBOARD_KEYS: readonly string[] = [PERM.dashboardOrgView, PERM.dashboardTeamView];
export type Channel = 'WEB' | 'MOBILE';
export type TemplateRow = {
  id: string;
  key: string;
  labels: Record<string, string>;
  surface: string;
  match: TemplateMatch;
  priority: number;
  active: boolean;
  version: number;
};
export type WidgetRow = {
  id: string;
  widget: WidgetKey;
  labels: Record<string, string> | null;
  config: Record<string, unknown>;
  enabled: boolean;
  sortOrder: number;
  size: 'S' | 'M' | 'L' | 'FULL';
  surface: string;
  extraPermissions: string[];
};

const onSurface = (surface: string, channel: Channel) => surface === 'BOTH' || surface === channel;

type TemplateDb = Awaited<ReturnType<Tx['dashboardTemplate']['findMany']>>[number];
type WidgetDb = Awaited<ReturnType<Tx['dashboardWidget']['findMany']>>[number];
export const templateRow = (t: TemplateDb): TemplateRow => ({
  id: t.id,
  key: t.key,
  labels: t.labels as Record<string, string>,
  surface: t.surface,
  match: t.match as TemplateMatch,
  priority: t.priority,
  active: t.active,
  version: t.version,
});
/** A card of a release that is no longer there is left out. */
export const widgetRow = (w: WidgetDb): WidgetRow[] =>
  isWidget(w.widgetKey)
    ? [
        {
          id: w.id,
          widget: w.widgetKey,
          labels: w.labels as Record<string, string> | null,
          config: configOf(w.widgetKey, w.config),
          enabled: w.enabled,
          sortOrder: w.sortOrder,
          size: w.size as WidgetRow['size'],
          surface: w.surface,
          extraPermissions: w.extraPermissions,
        },
      ]
    : [];

/** Does a template fit the person (§3.1)? Every part of `match` that is set must hold. */
export function matches(m: TemplateMatch, authz: EffectiveAuthz, roleTemplates: ReadonlySet<string>): boolean {
  if (m.permission && !authz.permissions.has(m.permission)) return false;
  if (m.scopes || m.limitedDepth !== undefined) {
    const g = m.permission ? authz.scopes.get(m.permission) : authz.dataScopeGrant;
    if (!g) return false;
    if (m.scopes && !m.scopes.includes(g.scope)) return false;
    if (m.limitedDepth !== undefined && m.limitedDepth !== (g.maxDepth != null)) return false;
  }
  return !m.roleTemplateKeys || m.roleTemplateKeys.some((k) => roleTemplates.has(k));
}

/** The active templates of a person on one surface, the default one first. Nobody is without a dashboard. */
export async function templatesFor(tx: Tx, authz: EffectiveAuthz, channel: Channel): Promise<TemplateRow[]> {
  const all = (await tx.dashboardTemplate.findMany({ orderBy: [{ priority: 'asc' }, { key: 'asc' }] })).map(
    templateRow,
  );
  const roles = await tx.role.findMany({
    where: { id: { in: authz.roles.map((r) => r.id) } },
    select: { key: true, templateKey: true, isSystem: true },
  });
  // the roles an organization starts with have no template_key: their own key is the one of the template
  const from = new Set(roles.flatMap((r) => r.templateKey ?? (r.isSystem ? r.key : [])));
  const fit = all.filter((t) => t.active && onSurface(t.surface, channel) && matches(t.match, authz, from));
  return fit.length ? fit : all.filter((t) => t.key === FALLBACK_TEMPLATE);
}

/** The keys that open the cards of a template: its own one, or without one every dashboard key the person holds. */
export const surfacesOf = (t: TemplateRow, permissions: ReadonlySet<string>): string[] =>
  (t.match.permission ? [t.match.permission] : DASHBOARD_KEYS).filter((k) => permissions.has(k));

export type ShowContext = {
  viewer: Viewer;
  surfaces: readonly string[];
  kpis: readonly LoadedKpi[];
  today: IsoDay;
};

/** KPI codes of a card that the person may see (keys and modules; the scope is checked with the data). */
export function codesFor(w: Pick<WidgetRow, 'widget' | 'config'>, c: ShowContext): string[] {
  const e = WIDGET_CATALOGUE[w.widget];
  const formulas = formulasOn(c.kpis, c.today);
  return (e.codes?.(w.config) ?? []).filter((code) => {
    const f = formulas.get(code);
    const active = c.kpis.some((k) => k.code === code && k.active);
    return !!f && active && kpiAccess(f, formulas, { ...c.viewer, own: e.own }).allowed;
  });
}

/**
 * May the person see this card (§3.3, §8.2)? The keys and the module of the catalogue, which no organization can loosen,
 * and the extra keys of the organization. The same rule for the layout, the data and the options of the filters.
 */
export function shows(w: WidgetRow, c: ShowContext): boolean {
  const e = WIDGET_CATALOGUE[w.widget];
  const { permissions, modules } = c.viewer;
  if (!w.enabled || e.waits) return false;
  if (!w.extraPermissions.every((k) => permissions.has(k))) return false;
  if (e.module && !modules.has(e.module)) return false;
  if (!e.own && !c.surfaces.length) return false;
  if (!e.requires.every((k) => permissions.has(k))) return false;
  if (e.anyOf && !openingKeys(w, c.viewer).length) return false;
  if (w.widget === 'my_pending_work') return modules.has('visits') || modules.has('tasks');
  if (e.codes) return codesFor(w, c).length > 0;
  if (w.widget === 'alerts') return alertsFor(w, c).length > 0;
  if (w.widget === 'org_counts') return countsFor(w, c).length > 0;
  return true;
}

export const alertsFor = (w: WidgetRow, c: Pick<ShowContext, 'viewer'>) =>
  configOf('alerts', w.config).alerts.filter(({ alert }) => {
    const a = ALERT_ACCESS[alert];
    return c.viewer.permissions.has(a.requires) && c.viewer.modules.has(a.module);
  });
export const countsFor = (w: WidgetRow, c: Pick<ShowContext, 'viewer'>) =>
  configOf('org_counts', w.config).counts.filter((k) => {
    const a = COUNT_ACCESS[k];
    return c.viewer.permissions.has(a.requires) && (!a.module || c.viewer.modules.has(a.module));
  });

export const widgetsOf = async (tx: Tx, templateId: string): Promise<WidgetRow[]> =>
  (
    await tx.dashboardWidget.findMany({ where: { templateId }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] })
  ).flatMap(widgetRow);

/** Keys of an `anyOf` card that the person holds and whose module is on. A key that the catalogue forgot opens nothing. */
export const openingKeys = (w: Pick<WidgetRow, 'widget'>, v: Viewer): string[] =>
  (WIDGET_CATALOGUE[w.widget].anyOf ?? []).filter((k) => {
    const module = KEY_MODULE[k];
    return module !== undefined && v.permissions.has(k) && (module === null || v.modules.has(module));
  });

/** Is one of the figures of the card about targets? */
export const showsTargets = (w: Pick<WidgetRow, 'widget' | 'config'>, c: ShowContext): boolean => {
  const formulas = formulasOn(c.kpis, c.today);
  return codesFor(w, c).some((code) => formulas.get(code)?.kind === 'TARGET');
};

/**
 * Filters of a card, as the person can use them: customers are only for somebody who may see customers. The same rule
 * for the layout, the data (everything else is in `filterIgnored`) and the options of the filters.
 */
export const filtersOf = (w: Pick<WidgetRow, 'widget'>, v: Viewer): DashboardFilter[] => {
  const { requires, module } = COUNT_ACCESS.CUSTOMERS;
  const customers = v.permissions.has(requires) && (!module || v.modules.has(module));
  return WIDGET_CATALOGUE[w.widget].filters.filter((f) => f !== 'customerId' || customers);
};
/** The channel a card is shown on. */
export const cardOn = (w: WidgetRow, channel: Channel) => onSurface(w.surface, channel);
