import type { IsoDay } from '../../common/dates.js';
import type { CALENDAR_LAYERS } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { measureOf } from '../kpi/catalogue.js';
import type { LoadedKpi } from '../kpi/definitions.js';
import type { FigureOptions } from '../kpi/figures.service.js';

export type CalendarLayerKey = (typeof CALENDAR_LAYERS)[number];
/** What a cell shows: its count, and beside it "of these, moved on" or "of these, missed". */
export type Part = 'count' | 'movedOn' | 'missed';

/**
 * A layer of the calendar (PHASE11_CONTRACT §7.1) and the §2.4 measures of its cell. A cell is read through the KPI
 * figures, so it is the KPI of that day; the view key and module of a layer are those of its measures (catalogue).
 */
export type CalendarLayerDef = { layer: CalendarLayerKey; parts: Partial<Record<Part, string>> & { count: string } };

export const LAYER_DEFS: readonly CalendarLayerDef[] = [
  { layer: 'planned_visits', parts: { count: 'planned_visits', movedOn: 'carry_forward_count' } },
  { layer: 'completed_visits', parts: { count: 'completed_visits' } },
  { layer: 'pending_visits', parts: { count: 'pending_visits', missed: 'missed_visits' } },
  // today and later: every task of the due day that is not cancelled (§7.1), CalendarService.tasksAhead
  { layer: 'tasks', parts: { count: 'tasks_due' } },
  { layer: 'leave', parts: { count: 'leave_days' } },
  { layer: 'attendance', parts: { count: 'attended_days' } },
];

export const layerDef = (l: CalendarLayerKey): CalendarLayerDef => LAYER_DEFS.find((d) => d.layer === l)!;

/** The view key and module of a layer: those of its measures. */
export function layerAccess(l: CalendarLayerKey): { key: string; module: string } {
  const m = measureOf(layerDef(l).parts.count)!;
  return { key: m.requires, module: m.module };
}

/** Code of the KPI that reads one measure for the calendar: never stored, never listed. */
export const measureCode = (measure: string) => `calendar_${measure}`;
const FIRST = '2000-01-01';

/**
 * Σ measure, one per measure of the calendar, not saved. Like a preview (§2.3) they go through the same figures as a
 * saved KPI (scope, depth, closed weeks, BUILDING, RETENTION, hidden people): nothing is counted a second time here.
 */
export function measureKpis(): LoadedKpi[] {
  const measures = [...new Set(LAYER_DEFS.flatMap((d) => Object.values(d.parts)))];
  return measures.map((measure) => ({
    id: '',
    code: measureCode(measure),
    labels: measureOf(measure)!.labels,
    storedLabels: measureOf(measure)!.labels,
    unit: 'COUNT',
    aggregation: 'SUM',
    active: true,
    sortOrder: 0,
    version: 0,
    definition: {},
    versions: [
      {
        version: 1,
        effectiveFrom: FIRST,
        formula: { kind: 'SUM', numerator: { [measure]: 1 }, scale: 1 },
        direction: 'NONE',
        thresholds: null,
        plannedSource: null,
        changeNote: null,
        release: null,
        actorUserId: null,
        createdAt: new Date(0),
      },
    ],
  }));
}

/**
 * The figures as seen by one layer: its view key is the only surface (each layer has its own key and scope, §7.1), and
 * the measure KPIs are known. Everything else is FiguresService itself.
 */
export function layerOptions(surface: string, kpis: readonly LoadedKpi[]): FigureOptions {
  return { surfaces: [surface], kpis };
}

/** "3.00" → "3", "0.50" → "0.5". */
export const plainCount = (v: string): string => {
  const s = v.includes('.') ? v.replace(/0+$/, '').replace(/\.$/, '') : v;
  return s === '-0' ? '0' : s;
};

/**
 * A time that falls on a day from `from` to `to` in the organization's time zone. A range on the time itself so the index
 * (tenant_id, due_at) is used (review of the speed, point 3), widened by some hours because a local midnight can come
 * twice or not at all (clock back over midnight: Atlantic/Azores, America/Havana); the day condition decides.
 */
export function dueWithinSql(at: Prisma.Sql, from: IsoDay, to: IsoDay, timezone: string): Prisma.Sql {
  return Prisma.sql`${at} >= (${from}::date::timestamp AT TIME ZONE ${timezone}) - interval '6 hours'
    AND ${at} < ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone}) + interval '6 hours'
    AND (${at} AT TIME ZONE ${timezone})::date BETWEEN ${from}::date AND ${to}::date`;
}
