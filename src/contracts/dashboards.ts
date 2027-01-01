import { z } from 'zod';
import { LanguageLabels } from './common.js';
import { FigurePeriod, KpiBreakdown, KpiDirection, KpiLevel, KpiValue, KpiValues, PERIOD_PRESETS } from './insights.js';
import { TeamLiveSummary } from './monitoring.js';
import { TargetAchievement, TargetTypeInfo } from './planning.js';
import { LIVE_STATUSES } from './tracking.js';

/** Phase 11 B5 (PHASE11_CONTRACT §3, §8.2): dashboards, the data of their widgets, the dashboard of the phone. */

const N = z.number().int();
const Preset = z.enum(PERIOD_PRESETS);
export const DASHBOARD_FILTERS = ['nodeId', 'territoryNodeId', 'teamId', 'userId', 'customerId'] as const;
const FilterName = z.enum(DASHBOARD_FILTERS);
export type DashboardFilter = (typeof DASHBOARD_FILTERS)[number];
export const WIDGET_SIZES = ['S', 'M', 'L', 'FULL'] as const;
const Size = z.enum(WIDGET_SIZES);
export const WIDGETS = [
  'kpi_row',
  'org_counts',
  'attendance_today',
  'absent_today',
  'visits_today',
  'missed_today',
  'visit_trend',
  'coverage',
  'target_achievement',
  'target_trend',
  'node_comparison',
  'ranking',
  'team_live',
  'approvals_waiting',
  'exceptions_open',
  'replanning_actions',
  'open_issues',
  'tasks_open',
  'alerts',
  'live_map',
  'my_beat_today',
  'my_visits',
  'my_tasks',
  'my_target',
  'my_kpis',
  'my_pending_work',
  'my_attendance',
] as const;
export type WidgetKey = (typeof WIDGETS)[number];
export const DASHBOARD_SURFACES = ['WEB', 'MOBILE', 'BOTH'] as const;

// ───────────────────────────── layout ─────────────────────────────

/** GET /dashboards — the templates that match me; the first one is mine by default. */
export const DashboardList = z
  .array(z.object({ key: z.string(), title: z.string(), surface: z.enum(DASHBOARD_SURFACES) }))
  .meta({ id: 'DashboardList' });

export const DashboardWidget = z
  .object({
    id: z.uuid(),
    widget: z.enum(WIDGETS),
    title: z.string(),
    size: Size,
    /** Settings of the organization, complete (defaults filled in). Never sent back with a request for data */
    config: z.record(z.string(), z.unknown()),
    /** The card follows the period of the dashboard; false: it is about today or has a period of its own */
    usesPeriod: z.boolean(),
    /** Filters the card can use; the others come back as `filterIgnored` */
    usesFilters: z.array(FilterName),
    /** I switched it off (PUT /dashboards/:key/me); shown only in "Edit my view" */
    hidden: z.literal(true).optional(),
  })
  .meta({ id: 'DashboardWidget' });
export const DashboardLayout = z
  .object({
    key: z.string(),
    title: z.string(),
    /** Changes when the organization changes the template */
    version: N,
    /** My choice, else the default */
    period: z.object({ preset: Preset }),
    /** Filters that at least one card of this dashboard can use */
    filters: z.array(FilterName),
    /** Only what I may see, in my order */
    widgets: z.array(DashboardWidget),
  })
  .meta({ id: 'DashboardLayout' });

const Ids = z.array(z.uuid()).max(40);
export const DashboardChoiceRequest = z
  .object({
    hidden: Ids.default([]),
    /** Cards that are not named follow in the order of the organization */
    order: Ids.default([]),
    /** null = the default */
    period: Preset.nullable().default(null),
  })
  .strict()
  .meta({ id: 'DashboardChoiceRequest' });

// ───────────────────────────── data of a widget ─────────────────────────────

/** Settings (`config`, KPI codes, …) are the organization's: a request that sends them answers 400. */
export const WidgetDataRequest = z
  .object({
    /** Left out: the period of the dashboard */
    period: FigurePeriod.optional(),
    nodeId: z.uuid().optional(),
    territoryNodeId: z.uuid().optional(),
    teamId: z.uuid().optional(),
    userId: z.uuid().optional(),
    customerId: z.uuid().optional(),
    /** Only cards with a list */
    page: z.number().int().min(1).max(1000).default(1),
  })
  .strict()
  .meta({ id: 'WidgetDataRequest' });

const Who = { userId: z.uuid(), name: z.string(), employeeCode: z.string().nullable() };
const Counted = z.object({ code: z.string(), label: z.string(), count: N });
const Paged = { page: N, pageSize: N, total: N };

export const ATTENDANCE_TODAY_STATES = ['ATTENDED', 'NOT_CHECKED_IN', 'ON_LEAVE', 'ABSENT', 'DAY_OFF'] as const;
/** `expected` = attended + notCheckedIn + absent; people on leave or with a day off who work count as attended. */
export const WidgetAttendance = z
  .object({
    date: z.string(),
    people: N,
    expected: N,
    attended: N,
    /** Of those attended */
    late: N,
    notCheckedIn: N,
    onLeave: N,
    /** The day is closed without a check-in */
    absent: N,
    dayOff: N,
    /** attendance_today: not here yet first; absent_today: only people who are missing (not checked in, leave, absent) */
    list: z.array(
      z.object({
        ...Who,
        state: z.enum(ATTENDANCE_TODAY_STATES),
        checkInAt: z.string().nullable(),
        lateMinutes: N.nullable(),
      }),
    ),
    ...Paged,
  })
  .meta({ id: 'WidgetAttendance' });
export const WidgetVisits = z
  .object({
    date: z.string(),
    planned: N,
    /** done = plannedDone + unplannedDone, by the rule of the KPIs */
    done: N,
    plannedDone: N,
    unplannedDone: N,
    inProgress: N,
    missed: N,
  })
  .meta({ id: 'WidgetVisits' });
const ExceptionLine = z.object({
  exceptionId: z.uuid(),
  date: z.string(),
  userId: z.uuid(),
  userName: z.string(),
  customerId: z.uuid().nullable(),
  customerName: z.string().nullable(),
  /** Text of the reason in my language */
  reason: z.string().nullable(),
});
export const WidgetMissed = z
  .object({ from: z.string(), to: z.string(), items: z.array(ExceptionLine), ...Paged })
  .meta({ id: 'WidgetMissed' });
/** The KPI "Coverage %" with its counts of customers; with a customer filter only this customer counts. */
export const WidgetCoverage = z
  .object({
    figures: KpiValues,
    value: KpiValue.nullable(),
    covered: N.nullable(),
    due: N.nullable(),
    notVisited: N.nullable(),
  })
  .meta({ id: 'WidgetCoverage' });
export const ORG_COUNT_KEYS = [
  'EMPLOYEES_ACTIVE',
  'EMPLOYEES_INACTIVE',
  'TEAMS',
  'TERRITORIES',
  'CUSTOMERS',
  'BEATS',
] as const;
export const WidgetOrgCounts = z
  .object({ items: z.array(z.object({ key: z.enum(ORG_COUNT_KEYS), value: N })) })
  .meta({ id: 'WidgetOrgCounts' });
/** KpiBreakdown by people, best (or last) first; `belowBase` people with a smaller base than the setting are not in it. */
export const WidgetRanking = KpiBreakdown.extend({ minBase: N, belowBase: N }).meta({ id: 'WidgetRanking' });
export const WidgetApprovals = z
  .object({ waiting: N, delegated: N, overdue: N, oldestAt: z.string().nullable() })
  .meta({ id: 'WidgetApprovals' });
export const WidgetExceptions = z
  .object({ total: N, escalated: N, byKind: z.array(Counted) })
  .meta({ id: 'WidgetExceptions' });
export const WidgetReplanning = z
  .object({
    items: z.array(
      z.object({
        id: z.uuid(),
        userId: z.uuid(),
        userName: z.string(),
        from: z.string(),
        to: z.string(),
        trigger: z.string(),
        openVisits: N,
      }),
    ),
    ...Paged,
  })
  .meta({ id: 'WidgetReplanning' });
export const WidgetIssues = z.object({ open: N, overdue: N, byState: z.array(Counted) }).meta({ id: 'WidgetIssues' });
export const WidgetTasks = z.object({ open: N, dueToday: N, overdue: N }).meta({ id: 'WidgetTasks' });
export const DASHBOARD_ALERTS = [
  'TASKS_OVERDUE',
  'APPROVALS_LATE',
  'GPS_SILENT',
  'DEVICES_TO_CHECK',
  'VISITS_MISSED',
  'VISITS_FLAGGED',
] as const;
/** Only the alerts I have the key for; 0 is sent too. */
export const WidgetAlerts = z
  .object({ items: z.array(z.object({ alert: z.enum(DASHBOARD_ALERTS), count: N, windowDays: N.nullable() })) })
  .meta({ id: 'WidgetAlerts' });
export const WidgetLiveMap = z
  .object({
    points: z.array(
      z.object({ ...Who, lat: z.number(), lng: z.number(), status: z.enum(LIVE_STATUSES), lastSeenAt: z.string() }),
    ),
    /** People with a position; more than `points` when the map is full */
    total: N,
  })
  .meta({ id: 'WidgetLiveMap' });
export const WidgetMyBeat = z
  .object({
    date: z.string(),
    beats: z.array(z.object({ id: z.uuid(), name: z.string() })),
    visits: WidgetVisits,
    /** The next visit that is not done, in the order of the plan */
    next: z.object({ visitId: z.uuid(), customerId: z.uuid(), customerName: z.string() }).nullable(),
  })
  .meta({ id: 'WidgetMyBeat' });
/** Targets in force of the period; without a target of the type there is no line. */
export const WidgetMyTarget = z
  .object({
    periodKind: z.enum(['WEEK', 'MONTH']),
    from: z.string(),
    to: z.string(),
    items: z.array(
      z.object({
        type: TargetTypeInfo,
        target: z.number(),
        planned: z.number().nullable(),
        actual: z.number().nullable(),
        gap: z.number().nullable(),
        achievementPct: z.number().nullable(),
      }),
    ),
  })
  .meta({ id: 'WidgetMyTarget' });
/** Whose targets a card shows. */
const TargetsOf = z
  .object({
    /**
     * NODE, USER, ME: this node or person. PEOPLE: the sum of the chosen people with a target who are open to me (a
     * territory, a team, or several filters together, which have no target of their own). ORG: the sum of several top nodes
     */
    kind: z.enum(['ORG', 'NODE', 'USER', 'ME', 'PEOPLE']),
    /** NODE, USER and ME */
    id: z.uuid().optional(),
    name: z.string().optional(),
  })
  .meta({ id: 'WidgetTargetsOf' });
/** The judgement of the server, the same as on the tile "Target achievement" (P11-B220): nothing is compared elsewhere. */
const Judgement = {
  /** DOWN = the target is an allowed maximum: up to 100 it is kept */
  direction: KpiDirection,
  /** Only with a percentage, and only when the organization has limits for it */
  level: KpiLevel.optional(),
};
export const WidgetTargetItem = TargetAchievement.extend(Judgement).meta({ id: 'WidgetTargetItem' });
/**
 * The targets in force of one week or month, as on the targets screens; without a target of a type there is no line. A
 * missing value always has its reason. In a sum: `people` is how many are in it, and percentages (aggregation AVG) cannot
 * be added (NO_BASE).
 */
export const WidgetTargetAchievement = z
  .object({
    of: TargetsOf,
    periodKind: z.enum(['WEEK', 'MONTH']),
    from: z.string(),
    to: z.string(),
    /** The week or month is closed: its targets and results are kept */
    closed: z.boolean(),
    /** Only with a sum (ORG: nodes, PEOPLE: people): how many have a target that is counted here */
    count: N.optional(),
    items: z.array(WidgetTargetItem),
  })
  .meta({ id: 'WidgetTargetAchievement' });
/** One type of target (`targetType` beside `data`) month by month, the running month last. */
export const WidgetTargetTrend = z
  .object({
    of: TargetsOf,
    /** null = the organization has no type of target, then there are no points */
    type: TargetTypeInfo.nullable(),
    points: z.array(
      z.object({
        from: z.string(),
        to: z.string(),
        /** null = no target in this month (`reason` NO_BASE) */
        target: z.number().nullable(),
        actual: z.number().nullable(),
        gap: z.number().nullable(),
        achievementPct: z.number().nullable(),
        reason: TargetAchievement.shape.reason,
        hiddenPeople: TargetAchievement.shape.hiddenPeople,
        /** Only with a target */
        direction: Judgement.direction.optional(),
        level: Judgement.level,
      }),
    ),
  })
  .meta({ id: 'WidgetTargetTrend' });
export const WidgetMyPending = z
  .object({ visitsPending: N, visitsMissed: N, tasksOverdue: N, total: N })
  .meta({ id: 'WidgetMyPending' });
export const WidgetMyAttendance = z
  .object({
    date: z.string(),
    state: z.enum(['NOT_CHECKED_IN', 'CHECKED_IN', 'ON_BREAK', 'CHECKED_OUT']),
    dayOff: z.enum(['HOLIDAY', 'WEEKLY_OFF', 'LEAVE']).nullable(),
    checkInAt: z.string().nullable(),
    checkOutAt: z.string().nullable(),
    lateMinutes: N.nullable(),
  })
  .meta({ id: 'WidgetMyAttendance' });

const Head = {
  id: z.uuid(),
  generatedAt: z.string(),
  /** Chosen filters this card does not use: "This card does not use the filter …" */
  filterIgnored: z.array(FilterName),
  /**
   * Only with figures about targets: the type they are about, the one of the settings or else the first of the
   * organization. null = the organization has no type of target, so these figures are not in `data` ("not set up")
   */
  targetType: z.object({ code: z.string(), label: z.string() }).nullable().optional(),
};
const answer = <W extends readonly WidgetKey[], D extends z.ZodType>(widgets: W, data: D) =>
  z.object({ ...Head, widget: z.enum(widgets), data });
/** POST /dashboards/widgets/:id/data — `widget` says which shape `data` has. */
export const WidgetData = z
  .discriminatedUnion('widget', [
    answer(['kpi_row', 'my_kpis', 'visit_trend'], KpiValues),
    answer(['node_comparison'], KpiBreakdown),
    answer(['ranking'], WidgetRanking),
    answer(['coverage'], WidgetCoverage),
    answer(['org_counts'], WidgetOrgCounts),
    answer(['attendance_today', 'absent_today'], WidgetAttendance),
    answer(['visits_today', 'my_visits'], WidgetVisits),
    answer(['missed_today'], WidgetMissed),
    answer(['team_live'], TeamLiveSummary),
    answer(['approvals_waiting'], WidgetApprovals),
    answer(['exceptions_open'], WidgetExceptions),
    answer(['replanning_actions'], WidgetReplanning),
    answer(['open_issues'], WidgetIssues),
    answer(['tasks_open', 'my_tasks'], WidgetTasks),
    answer(['alerts'], WidgetAlerts),
    answer(['live_map'], WidgetLiveMap),
    answer(['my_beat_today'], WidgetMyBeat),
    answer(['my_target'], WidgetMyTarget),
    answer(['target_achievement'], WidgetTargetAchievement),
    answer(['target_trend'], WidgetTargetTrend),
    answer(['my_pending_work'], WidgetMyPending),
    answer(['my_attendance'], WidgetMyAttendance),
  ])
  .meta({ id: 'WidgetData' });

// ───────────────────────────── the phone ─────────────────────────────

/** GET /mobile/dashboard — layout and data in one answer. */
export const MobileDashboardQuery = z.object({
  /** Left out: the first template that matches me */
  key: z.string().min(1).max(64).optional(),
  period: Preset.optional(),
  /** Only for team templates: a node in my scope */
  nodeId: z.uuid().optional(),
});
export const MobileDashboard = z
  .object({
    templates: DashboardList,
    /** Hidden cards are in the layout without data */
    layout: DashboardLayout,
    /** One entry per card that is not hidden, in the same order; a card that failed never blocks the others */
    data: z.array(z.object({ id: z.uuid(), data: WidgetData.nullable(), error: z.string().nullable() })),
  })
  .meta({ id: 'MobileDashboard' });

// ───────────────────────────── settings of the organization (§3.4) ─────────────────────────────

const Match = z.object({
  permission: z.string().optional(),
  scopes: z.array(z.string()).optional(),
  limitedDepth: z.boolean().optional(),
  roleTemplateKeys: z.array(z.string()).optional(),
});
const TemplateHead = {
  key: z.string(),
  labels: LanguageLabels,
  surface: z.enum(DASHBOARD_SURFACES),
  /** Who gets it; not changeable */
  match: Match,
  priority: N,
  active: z.boolean(),
  version: N,
  /** Differs from the default */
  changed: z.boolean(),
};
export const DashboardTemplateList = z
  .array(z.object({ ...TemplateHead, widgetCount: N }))
  .meta({ id: 'DashboardTemplateList' });
const ConfigField = z.object({
  key: z.string(),
  /** KPIS / ALERTS / COUNTS: a list with order out of `options` (KPIS: the codes of GET /admin/kpi-definitions) */
  type: z.enum(['KPI', 'KPIS', 'INT', 'CHOICE', 'ALERTS', 'COUNTS', 'KINDS']),
  labels: LanguageLabels,
  options: z.array(z.string()).optional(),
  min: N.optional(),
  max: N.optional(),
  default: z.unknown(),
});
const OptionKey = z.object({ key: z.string(), requires: z.string(), module: z.string().nullable() });
export const DashboardTemplate = z
  .object({
    ...TemplateHead,
    widgets: z.array(
      z.object({
        id: z.uuid(),
        widget: z.enum(WIDGETS),
        /** Own name; null = the name of the catalogue */
        labels: LanguageLabels.nullable(),
        enabled: z.boolean(),
        size: Size,
        surface: z.enum(DASHBOARD_SURFACES),
        config: z.record(z.string(), z.unknown()),
        /** Keys on top of the keys of the catalogue: they can only make the card stricter */
        extraPermissions: z.array(z.string()),
      }),
    ),
    /** What can be added */
    catalogue: z.array(
      z.object({
        widget: z.enum(WIDGETS),
        labels: LanguageLabels,
        /** Always needed, not changeable */
        requires: z.array(z.string()),
        /** One of them is needed too */
        anyOf: z.array(z.string()).optional(),
        module: z.string().nullable(),
        fields: z.array(ConfigField),
        /** Can be set up already, but is shown on no dashboard yet (today no card is like that) */
        available: z.literal(false).optional(),
      }),
    ),
    /** The key and module of each alert and each figure of the organization: without them the line is left out */
    optionKeys: z.object({ alerts: z.array(OptionKey), counts: z.array(OptionKey) }),
    maxWidgets: N,
  })
  .meta({ id: 'DashboardTemplate' });

/** Cards of one dashboard */
export const MAX_WIDGETS = 20;
const OwnLabels = z
  .object({
    en: z.string().trim().min(1).max(80),
    hi: z.string().trim().max(80).optional(),
    mr: z.string().trim().max(80).optional(),
  })
  .strict();
export const DashboardTemplateUpdateRequest = z
  .object({
    version: z.number().int().min(1),
    active: z.boolean().optional(),
    labels: OwnLabels.optional(),
    /** The complete list in the new order. Without `id` a card is added; one that is left out is removed */
    widgets: z
      .array(
        z
          .object({
            id: z.uuid().optional(),
            widget: z.enum(WIDGETS),
            labels: OwnLabels.nullish(),
            enabled: z.boolean().default(true),
            size: Size.default('M'),
            surface: z.enum(DASHBOARD_SURFACES).default('BOTH'),
            config: z.record(z.string(), z.unknown()).default({}),
            extraPermissions: z.array(z.string().min(1).max(80)).max(5).default([]),
          })
          .strict(),
      )
      .max(MAX_WIDGETS)
      .optional(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict()
  .meta({ id: 'DashboardTemplateUpdateRequest' });
export const DashboardResetRequest = z
  .object({ version: z.number().int().min(1), reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'DashboardResetRequest' });
