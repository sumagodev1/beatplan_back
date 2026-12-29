import type { WIDGET_SIZES, WidgetKey } from '../../contracts/dashboards.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { configOf } from '../widgets/catalogue.js';

type L3 = { en: string; hi: string; mr: string };
/** Who gets a template (§3.1); every part that is set must hold. `{}` = everybody. */
export type TemplateMatch = {
  permission?: string;
  /** Data scope of the role that gives `permission` */
  scopes?: string[];
  /** true: only a scope that ends some levels below the person */
  limitedDepth?: boolean;
  /** Template of one of the person's roles */
  roleTemplateKeys?: string[];
};
export type WidgetSeed = {
  widget: WidgetKey;
  size: (typeof WIDGET_SIZES)[number];
  labels?: L3;
  config?: Record<string, unknown>;
};
export type TemplateSeed = {
  key: string;
  labels: L3;
  surface: 'WEB' | 'MOBILE' | 'BOTH';
  match: TemplateMatch;
  priority: number;
  widgets: WidgetSeed[];
};
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });
const w = (
  widget: WidgetKey,
  size: WidgetSeed['size'] = 'M',
  config?: Record<string, unknown>,
  labels?: L3,
): WidgetSeed => ({ widget, size, ...(config ? { config } : {}), ...(labels ? { labels } : {}) });
const kpis = (codes: string[], labels?: L3) => w('kpi_row', 'FULL', { codes }, labels);

/** Everybody gets this one when nothing else fits, so it cannot be switched off. */
export const FALLBACK_TEMPLATE = 'EMPLOYEE';
export const DEFAULT_PERIOD = 'THIS_MONTH';

/**
 * The templates of an organization (PHASE11_CONTRACT §3.2). The dashboard of the platform is no row of an organization.
 * Every ranking starts with the adherence: the Team Leader may see no other KPI with a base.
 */
export const DASHBOARD_TEMPLATES: readonly TemplateSeed[] = [
  {
    key: 'ORG_ADMIN',
    labels: L('Organization', 'संगठन', 'संस्था'),
    surface: 'WEB',
    match: { permission: 'dashboard.org.view', roleTemplateKeys: ['ORG_ADMIN'] },
    priority: 10,
    widgets: [
      w('org_counts', 'FULL'),
      w('attendance_today'),
      w('team_live'),
      kpis(
        ['planned_visits', 'completed_visits', 'pending_visits', 'missed_visits', 'carry_forward_count'],
        L('Visits', 'विज़िट', 'भेटी'),
      ),
      w('visit_trend', 'L'),
      w('coverage'),
      w('target_achievement', 'L'),
      w('node_comparison', 'L', undefined, L('Team performance', 'टीम का प्रदर्शन', 'टीमची कामगिरी')),
      kpis(['collection_value', 'sales_value', 'new_customers'], L('Business', 'व्यवसाय', 'व्यवसाय')),
      w('tasks_open', 'S'),
      w('approvals_waiting', 'S'),
      w('open_issues', 'S'),
      w('alerts'),
    ],
  },
  {
    key: 'BUSINESS_HEAD',
    labels: L('Business', 'व्यवसाय', 'व्यवसाय'),
    surface: 'BOTH',
    match: { permission: 'dashboard.org.view' },
    priority: 20,
    widgets: [
      w('target_achievement', 'L'),
      kpis([
        'target_achievement_pct',
        'gap',
        'coverage_pct',
        'productive_visit_pct',
        'sales_value',
        'collection_value',
      ]),
      w('node_comparison', 'L', { tree: 'TERRITORY' }, L('Territories', 'क्षेत्र', 'प्रदेश')),
      w('target_trend', 'L'),
      w('attendance_today'),
      w('team_live'),
      w('tasks_open', 'S'),
      w('ranking'),
      w('exceptions_open'),
    ],
  },
  {
    key: 'REGIONAL',
    labels: L('My region', 'मेरा क्षेत्र', 'माझा प्रदेश'),
    surface: 'BOTH',
    match: { permission: 'dashboard.team.view', scopes: ['TERRITORY_SUBTREE'] },
    priority: 30,
    widgets: [
      w('node_comparison', 'L', { tree: 'TERRITORY' }, L('Areas', 'इलाके', 'विभाग')),
      w('target_achievement', 'L'),
      w('coverage'),
      w('attendance_today'),
      w('exceptions_open'),
      kpis(['visit_adherence_pct', 'productive_visit_pct', 'missed_visits', 'carry_forward_count']),
      w('ranking'),
      w('approvals_waiting', 'S'),
    ],
  },
  {
    key: 'TEAM_LEADER',
    labels: L('My team today', 'आज मेरी टीम', 'आज माझी टीम'),
    surface: 'BOTH',
    match: { permission: 'dashboard.team.view', limitedDepth: true },
    priority: 40,
    widgets: [
      w('visits_today'),
      kpis(['visit_adherence_pct']),
      w('absent_today'),
      w('missed_today'),
      w('replanning_actions'),
      w('team_live'),
      w('ranking'),
    ],
  },
  {
    key: 'MANAGER',
    labels: L('My team', 'मेरी टीम', 'माझी टीम'),
    surface: 'BOTH',
    match: { permission: 'dashboard.team.view', scopes: ['REPORTING_SUBTREE', 'ORG'] },
    priority: 50,
    widgets: [
      w('team_live'),
      w('attendance_today'),
      w('visits_today'),
      kpis([
        'planned_visits',
        'completed_visits',
        'pending_visits',
        'missed_visits',
        'visit_adherence_pct',
        'productive_visit_pct',
      ]),
      w('visit_trend', 'L'),
      w('target_achievement', 'L'),
      w('ranking'),
      w('approvals_waiting', 'S'),
      w('alerts'),
    ],
  },
  {
    key: 'EMPLOYEE',
    labels: L('My day', 'मेरा दिन', 'माझा दिवस'),
    surface: 'BOTH',
    match: {},
    priority: 90,
    widgets: [
      w('my_beat_today'),
      w('my_visits', 'S'),
      w('my_tasks', 'S'),
      w('my_target'),
      w('my_kpis', 'FULL'),
      w('my_pending_work', 'S'),
      w('my_attendance', 'S'),
    ],
  },
];

/** Rows of `dashboard_widgets` for the default of one template; the settings are stored complete. */
export const widgetRows = (t: TemplateSeed) =>
  t.widgets.map((x, i) => ({
    widgetKey: x.widget,
    labels: x.labels ?? null,
    config: configOf(x.widget, x.config ?? {}) as Prisma.InputJsonObject,
    enabled: true,
    sortOrder: (i + 1) * 10,
    size: x.size as string,
    surface: 'BOTH',
    extraPermissions: [] as string[],
  }));

/** A new organization: the templates it does not have yet (safe to run twice). */
export async function applyDashboardDefaults(
  db: Pick<PrismaClient, 'dashboardTemplate' | 'dashboardWidget'>,
  tenantId: string,
): Promise<void> {
  const have = new Set(
    (await db.dashboardTemplate.findMany({ where: { tenantId }, select: { key: true } })).map((t) => t.key),
  );
  for (const t of DASHBOARD_TEMPLATES) {
    if (have.has(t.key)) continue;
    const { id } = await db.dashboardTemplate.create({
      data: { tenantId, key: t.key, labels: t.labels, surface: t.surface, match: t.match, priority: t.priority },
    });
    await db.dashboardWidget.createMany({
      data: widgetRows(t).map(({ labels, ...x }) => ({
        tenantId,
        templateId: id,
        ...x,
        ...(labels ? { labels } : {}),
      })),
    });
  }
}
