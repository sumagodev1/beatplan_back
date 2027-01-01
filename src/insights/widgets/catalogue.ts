import { z } from 'zod';
import {
  DASHBOARD_ALERTS,
  type DashboardFilter,
  ORG_COUNT_KEYS,
  WIDGETS,
  type WidgetKey,
} from '../../contracts/dashboards.js';
import { EXCEPTION_KINDS } from '../../contracts/planning.js';
import { PERIOD_PRESETS } from '../../contracts/insights.js';
import { PERM } from '../../rbac/permission-keys.js';

type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

export const REPLANNING_TRIGGERS = ['MANUAL', 'LEAVE', 'NO_CHECK_IN'] as const;
/** Texts of the kinds of exceptions; the kinds are rules of the server, so their names are too. */
export const EXCEPTION_LABELS: Record<(typeof EXCEPTION_KINDS)[number], L3> = {
  MISSED: L('Missed visit', 'छूटी हुई विज़िट', 'चुकलेली भेट'),
  PENDING: L('Visit still open', 'विज़िट बाकी है', 'भेट बाकी आहे'),
  ABSENCE: L('Absence', 'अनुपस्थिति', 'अनुपस्थिती'),
  PRESENT_NO_VISIT: L('Present without a visit', 'उपस्थित, पर कोई विज़िट नहीं', 'उपस्थित, पण एकही भेट नाही'),
  PLANNED_MOVE: L('Planned work moved', 'नियोजित काम बदला गया', 'नियोजित काम हलवले'),
};
export type AlertKey = (typeof DASHBOARD_ALERTS)[number];
/** The view key and module of each alert and of each figure of the organization (§3.3): code, not configuration. */
export const ALERT_ACCESS: Record<AlertKey, { requires: string; module: string; days: boolean }> = {
  TASKS_OVERDUE: { requires: PERM.taskView, module: 'tasks', days: false },
  APPROVALS_LATE: { requires: PERM.approvalInbox, module: 'approvals', days: false },
  GPS_SILENT: { requires: PERM.gpsAlertView, module: 'gps_tracking', days: false },
  DEVICES_TO_CHECK: { requires: PERM.deviceView, module: 'gps_tracking', days: false },
  VISITS_MISSED: { requires: PERM.exceptionView, module: 'beat_planning', days: true },
  VISITS_FLAGGED: { requires: PERM.visitView, module: 'visits', days: true },
};
/** The module of each key in an `anyOf`; null = the key belongs to none. */
export const KEY_MODULE: Record<string, string | null> = {
  [PERM.employeeView]: null,
  [PERM.attendanceView]: 'attendance',
  [PERM.gpsLiveView]: 'gps_tracking',
  [PERM.visitView]: 'visits',
};
export type OrgCountKey = (typeof ORG_COUNT_KEYS)[number];
export const COUNT_ACCESS: Record<OrgCountKey, { requires: string; module: string | null }> = {
  EMPLOYEES_ACTIVE: { requires: PERM.employeeView, module: null },
  EMPLOYEES_INACTIVE: { requires: PERM.employeeView, module: null },
  TEAMS: { requires: PERM.teamView, module: null },
  TERRITORIES: { requires: PERM.territoryView, module: null },
  CUSTOMERS: { requires: PERM.customerView, module: 'customers' },
  BEATS: { requires: PERM.beatView, module: 'beat_planning' },
};

// ───────────────────────────── settings ─────────────────────────────

const KpiCode = z.string().min(1).max(64);
const unique = <T>(list: readonly T[]) => new Set(list).size === list.length;
const Codes = (max: number, d: string[]) => z.array(KpiCode).min(1).max(max).refine(unique, 'only once').default(d);
/** A period of the card itself; null = the period of the dashboard */
const Period = z.enum(PERIOD_PRESETS).nullable().default(null);
const Length = z.number().int().min(5).max(20).default(10);
const Window = z.number().int().min(1).max(7).default(1);
const some = <T extends string>(values: readonly [T, ...T[]]) =>
  z
    .array(z.enum(values))
    .min(1)
    .refine(unique, 'only once')
    .default([...values]);

export const CONFIG = {
  kpi_row: z
    .object({
      codes: Codes(8, ['planned_visits', 'completed_visits']),
      period: Period,
      /** For figures about targets; null = the first type of the master list */
      targetType: z.string().min(1).max(64).nullable().default(null),
    })
    .strict(),
  org_counts: z.object({ counts: some(ORG_COUNT_KEYS) }).strict(),
  attendance_today: z.object({ length: Length }).strict(),
  absent_today: z.object({ length: Length }).strict(),
  visits_today: z.object({}).strict(),
  missed_today: z.object({ windowDays: Window, length: Length }).strict(),
  visit_trend: z.object({ bucket: z.enum(['DAY', 'WEEK']).default('DAY'), period: Period }).strict(),
  coverage: z.object({ period: Period }).strict(),
  target_achievement: z
    .object({
      types: z.array(z.string().min(1).max(64)).max(12).refine(unique, 'only once').default([]),
      periodKind: z.enum(['MONTH', 'WEEK']).default('MONTH'),
    })
    .strict(),
  target_trend: z
    .object({
      type: z.string().min(1).max(64).nullable().default(null),
      months: z.number().int().min(3).max(12).default(6),
    })
    .strict(),
  node_comparison: z
    .object({
      tree: z.enum(['ORG_REPORTING', 'TERRITORY']).default('ORG_REPORTING'),
      codes: Codes(4, ['visit_adherence_pct', 'completed_visits', 'missed_visits']),
      period: Period,
    })
    .strict(),
  ranking: z
    .object({
      code: KpiCode.default('visit_adherence_pct'),
      direction: z.enum(['FIRST', 'LAST']).default('FIRST'),
      length: Length,
      /** People with a smaller base (12 of 19: base 19) are left out; only percentages have one */
      minBase: z.number().int().min(0).max(1000).default(5),
      period: Period,
    })
    .strict(),
  team_live: z.object({ depth: z.number().int().min(1).max(6).default(2) }).strict(),
  approvals_waiting: z.object({}).strict(),
  exceptions_open: z.object({ kinds: some(EXCEPTION_KINDS) }).strict(),
  replanning_actions: z.object({ kinds: some(REPLANNING_TRIGGERS), length: Length }).strict(),
  open_issues: z.object({}).strict(),
  tasks_open: z.object({}).strict(),
  alerts: z
    .object({
      alerts: z
        .array(z.object({ alert: z.enum(DASHBOARD_ALERTS), windowDays: Window }).strict())
        .min(1)
        .refine((l) => unique(l.map((x) => x.alert)), 'only once')
        .default(DASHBOARD_ALERTS.map((alert) => ({ alert, windowDays: 1 }))),
    })
    .strict(),
  live_map: z.object({}).strict(),
  my_beat_today: z.object({}).strict(),
  my_visits: z.object({}).strict(),
  my_tasks: z.object({}).strict(),
  my_target: z.object({}).strict(),
  my_kpis: z
    .object({
      codes: Codes(8, ['sales_value', 'collection_value', 'visit_adherence_pct', 'coverage_pct']),
      period: Period,
    })
    .strict(),
  my_pending_work: z.object({}).strict(),
  my_attendance: z.object({}).strict(),
} satisfies Record<WidgetKey, z.ZodType>;
export type ConfigOf<K extends WidgetKey> = z.output<(typeof CONFIG)[K]>;

/** What the settings screen draws for each setting. */
export type FieldView = {
  key: string;
  type: 'KPI' | 'KPIS' | 'INT' | 'CHOICE' | 'ALERTS' | 'COUNTS' | 'KINDS';
  labels: L3;
  options?: readonly string[];
  min?: number;
  max?: number;
};
const F = {
  codes: (max: number): FieldView => ({ key: 'codes', type: 'KPIS', labels: L('Figures', 'आँकड़े', 'आकडे'), min: 1, max }),
  code: { key: 'code', type: 'KPI', labels: L('Figure', 'आँकड़ा', 'आकडा') },
  period: {
    key: 'period',
    type: 'CHOICE',
    labels: L('Own period', 'अपनी अवधि', 'स्वतःचा कालावधी'),
    options: PERIOD_PRESETS,
  },
  length: { key: 'length', type: 'INT', labels: L('Rows', 'पंक्तियाँ', 'ओळी'), min: 5, max: 20 },
  /** Its options are the codes of the master list `target_type` (`TARGET_TYPE_FIELDS`) */
  targetType: { key: 'targetType', type: 'CHOICE', labels: L('Type of target', 'लक्ष्य का प्रकार', 'लक्ष्याचा प्रकार') },
  window: { key: 'windowDays', type: 'INT', labels: L('Days back', 'पिछले दिन', 'मागील दिवस'), min: 1, max: 7 },
} satisfies Record<string, FieldView | ((max: number) => FieldView)>;

/** Settings whose options are the organization's types of target */
export const TARGET_TYPE_FIELDS: ReadonlySet<string> = new Set(['targetType', 'type', 'types']);

// ───────────────────────────── the catalogue ─────────────────────────────

export type WidgetEntry = {
  labels: L3;
  /** View keys that are always needed; an organization can add keys, never take one away */
  requires: readonly string[];
  /** One of them is enough (`team_live`), when its module is on (`KEY_MODULE`) */
  anyOf?: readonly string[];
  module: string | null;
  filters: readonly DashboardFilter[];
  fields: readonly FieldView[];
  /** About the signed-in person: needs no key of a dashboard and takes no filter */
  own?: true;
  /** KPI codes of the settings: the card is shown when one of them may be seen */
  codes?: (config: Record<string, unknown>) => string[];
  /** Follows the period of the dashboard unless it has one of its own (targets: the week or month its last day is in) */
  period?: true;
  /** Has pages */
  paged?: true;
  /** Without KPI codes, but with a subject that is found as for figures: its filters follow the same rule */
  subject?: true;
};
const PEOPLE: readonly DashboardFilter[] = ['nodeId', 'territoryNodeId', 'teamId', 'userId'];
const ALL: readonly DashboardFilter[] = [...PEOPLE, 'customerId'];
const codesOf = (c: Record<string, unknown>) => c.codes as string[];
export const TREND_CODES = ['planned_visits', 'completed_visits', 'missed_visits'];

export const WIDGET_CATALOGUE: Record<WidgetKey, WidgetEntry> = {
  kpi_row: {
    labels: L('Key figures', 'मुख्य आँकड़े', 'मुख्य आकडे'),
    requires: [],
    module: null,
    filters: PEOPLE,
    fields: [F.codes(8), F.targetType, F.period],
    codes: codesOf,
    period: true,
  },
  org_counts: {
    labels: L('Organization at a glance', 'संगठन एक नज़र में', 'संस्था एका नजरेत'),
    requires: [],
    module: null,
    filters: ['nodeId', 'territoryNodeId'],
    fields: [{ key: 'counts', type: 'COUNTS', labels: L('Figures', 'आँकड़े', 'आकडे'), options: ORG_COUNT_KEYS }],
  },
  attendance_today: {
    labels: L('Attendance today', 'आज की उपस्थिति', 'आजची उपस्थिती'),
    requires: [PERM.attendanceView],
    module: 'attendance',
    filters: PEOPLE,
    fields: [F.length],
    paged: true,
  },
  absent_today: {
    labels: L('Not here today', 'आज अनुपस्थित', 'आज अनुपस्थित'),
    requires: [PERM.attendanceView],
    module: 'attendance',
    filters: PEOPLE,
    fields: [F.length],
    paged: true,
  },
  visits_today: {
    labels: L('Visits today', 'आज की विज़िट', 'आजच्या भेटी'),
    requires: [PERM.visitView],
    module: 'visits',
    filters: ALL,
    fields: [],
  },
  missed_today: {
    labels: L('Missed visits', 'छूटी हुई विज़िट', 'चुकलेल्या भेटी'),
    requires: [PERM.exceptionView],
    module: 'beat_planning',
    filters: ALL,
    fields: [F.window, F.length],
    paged: true,
  },
  visit_trend: {
    labels: L('Visits over time', 'समय के साथ विज़िट', 'कालानुसार भेटी'),
    requires: [PERM.visitView, PERM.planView],
    module: 'visits',
    filters: PEOPLE,
    fields: [{ key: 'bucket', type: 'CHOICE', labels: L('Steps', 'चरण', 'टप्पे'), options: ['DAY', 'WEEK'] }, F.period],
    codes: () => TREND_CODES,
    period: true,
  },
  coverage: {
    labels: L('Coverage', 'कवरेज', 'कव्हरेज'),
    requires: [PERM.customerView],
    module: 'customers',
    filters: ALL,
    fields: [F.period],
    codes: () => ['coverage_pct'],
    period: true,
  },
  target_achievement: {
    labels: L('Targets', 'लक्ष्य', 'लक्ष्ये'),
    requires: [PERM.targetView],
    module: 'targets',
    filters: PEOPLE,
    fields: [
      // no type chosen = all of them
      { ...F.targetType, key: 'types', type: 'KINDS', min: 0 },
      { key: 'periodKind', type: 'CHOICE', labels: L('Period', 'अवधि', 'कालावधी'), options: ['MONTH', 'WEEK'] },
    ],
    period: true,
    subject: true,
  },
  target_trend: {
    labels: L('Targets by month', 'महीनेवार लक्ष्य', 'महिन्यानुसार लक्ष्ये'),
    requires: [PERM.targetView],
    module: 'targets',
    filters: PEOPLE,
    fields: [
      { ...F.targetType, key: 'type' },
      { key: 'months', type: 'INT', labels: L('Months', 'महीने', 'महिने'), min: 3, max: 12 },
    ],
    subject: true,
  },
  node_comparison: {
    labels: L('Comparison', 'तुलना', 'तुलना'),
    requires: [],
    module: null,
    filters: PEOPLE,
    fields: [
      { key: 'tree', type: 'CHOICE', labels: L('Structure', 'संरचना', 'रचना'), options: ['ORG_REPORTING', 'TERRITORY'] },
      F.codes(4),
      F.period,
    ],
    codes: codesOf,
    period: true,
    paged: true,
  },
  ranking: {
    labels: L('Ranking', 'रैंकिंग', 'क्रमवारी'),
    requires: [],
    anyOf: [PERM.employeeView, PERM.attendanceView],
    module: null,
    filters: PEOPLE,
    fields: [
      F.code,
      { key: 'direction', type: 'CHOICE', labels: L('Order', 'क्रम', 'क्रम'), options: ['FIRST', 'LAST'] },
      F.length,
      { key: 'minBase', type: 'INT', labels: L('Smallest base', 'न्यूनतम आधार', 'किमान आधार'), min: 0, max: 1000 },
      F.period,
    ],
    codes: (c) => [c.code as string],
    period: true,
  },
  team_live: {
    labels: L('In the field now', 'अभी फ़ील्ड में', 'आत्ता फील्डवर'),
    requires: [],
    anyOf: [PERM.gpsLiveView, PERM.attendanceView, PERM.visitView],
    module: null,
    filters: PEOPLE,
    fields: [
      { key: 'depth', type: 'INT', labels: L('Levels below me', 'मेरे नीचे के स्तर', 'माझ्याखालील स्तर'), min: 1, max: 6 },
    ],
  },
  approvals_waiting: {
    labels: L('Waiting for my approval', 'मेरी स्वीकृति की प्रतीक्षा में', 'माझ्या मंजुरीच्या प्रतीक्षेत'),
    requires: [PERM.approvalInbox],
    module: 'approvals',
    filters: [],
    fields: [],
  },
  exceptions_open: {
    labels: L('Open exceptions', 'खुले अपवाद', 'खुले अपवाद'),
    requires: [PERM.exceptionView],
    module: 'beat_planning',
    filters: ALL,
    fields: [{ key: 'kinds', type: 'KINDS', labels: L('Kinds', 'प्रकार', 'प्रकार'), options: EXCEPTION_KINDS }],
  },
  replanning_actions: {
    labels: L('Replanning to decide', 'पुनर्योजना पर निर्णय बाकी', 'पुनर्नियोजनावर निर्णय बाकी'),
    requires: [PERM.exceptionView],
    module: 'beat_planning',
    filters: ALL,
    fields: [
      { key: 'kinds', type: 'KINDS', labels: L('Kinds', 'प्रकार', 'प्रकार'), options: REPLANNING_TRIGGERS },
      F.length,
    ],
    paged: true,
  },
  open_issues: {
    labels: L('Open issues', 'खुली समस्याएँ', 'खुल्या समस्या'),
    requires: [PERM.issueView],
    module: 'beat_planning',
    filters: ALL,
    fields: [],
  },
  tasks_open: {
    labels: L('Open tasks', 'खुले कार्य', 'खुली कामे'),
    requires: [PERM.taskView],
    module: 'tasks',
    filters: ALL,
    fields: [],
  },
  alerts: {
    labels: L('Alerts', 'अलर्ट', 'सूचना'),
    requires: [],
    module: null,
    filters: PEOPLE,
    fields: [
      { key: 'alerts', type: 'ALERTS', labels: L('Alerts', 'अलर्ट', 'सूचना'), options: DASHBOARD_ALERTS, min: 1, max: 7 },
    ],
  },
  live_map: {
    labels: L('Live map', 'लाइव मैप', 'लाइव्ह नकाशा'),
    requires: [PERM.gpsLiveView],
    module: 'gps_tracking',
    // no customer: the answer would say who visits this customer today, which needs the key of visits
    filters: PEOPLE,
    fields: [],
  },
  my_beat_today: {
    labels: L('My beat today', 'आज की मेरी बीट', 'आजची माझी बीट'),
    requires: [],
    module: 'visits',
    filters: [],
    fields: [],
    own: true,
  },
  my_visits: {
    labels: L('My visits', 'मेरी विज़िट', 'माझ्या भेटी'),
    requires: [],
    module: 'visits',
    filters: [],
    fields: [],
    own: true,
  },
  my_tasks: {
    labels: L('My tasks', 'मेरे कार्य', 'माझी कामे'),
    requires: [],
    module: 'tasks',
    filters: [],
    fields: [],
    own: true,
  },
  my_target: {
    labels: L('My target', 'मेरा लक्ष्य', 'माझे लक्ष्य'),
    requires: [],
    module: 'targets',
    filters: [],
    fields: [],
    own: true,
    period: true,
  },
  my_kpis: {
    labels: L('My figures', 'मेरे आँकड़े', 'माझे आकडे'),
    requires: [],
    module: null,
    filters: [],
    fields: [F.codes(8), F.period],
    own: true,
    codes: codesOf,
    period: true,
  },
  my_pending_work: {
    labels: L('My pending work', 'मेरा बाकी काम', 'माझे प्रलंबित काम'),
    requires: [],
    module: null,
    filters: [],
    fields: [],
    own: true,
  },
  my_attendance: {
    labels: L('My attendance', 'मेरी उपस्थिति', 'माझी उपस्थिती'),
    requires: [],
    module: 'attendance',
    filters: [],
    fields: [],
    own: true,
  },
};

export const isWidget = (key: string): key is WidgetKey => (WIDGETS as readonly string[]).includes(key);

/**
 * Stored settings with the defaults filled in. Settings that no longer fit (written by an older release) fall back to
 * the defaults: one old row must not take the whole dashboard away.
 */
export function configOf<K extends WidgetKey>(key: K, stored: unknown): ConfigOf<K> {
  const schema = CONFIG[key] as unknown as z.ZodType<ConfigOf<K>>;
  const r = schema.safeParse(stored ?? {});
  return r.success ? r.data : schema.parse({});
}
