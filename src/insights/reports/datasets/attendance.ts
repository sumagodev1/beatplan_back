import { Injectable, type OnModuleInit } from '@nestjs/common';
import { attendanceEmployeeSql } from '../../../attendance/attendance-context.js';
import type { StatusKind } from '../../../attendance/attendance-rules.js';
import { addDays } from '../../../common/dates.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../../hierarchy/hierarchy-sql.js';
import { FigureEngine } from '../../kpi/figure-engine.js';
import { among, inDays, ReportDatasets } from '../report-datasets.js';
import { dailyFacts } from '../report-facts.js';
import { placeOn } from '../report-reader.js';
import type { ReportDataset, ReportRun } from '../report-types.js';

/** Codes of the organization's attendance statuses of one kind (master data, kinds in its metadata). */
const codesOf = (
  ...kinds: StatusKind[]
) => Prisma.sql`(SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
   WHERE l.key = 'attendance_status' AND l.deleted_at IS NULL AND v.deleted_at IS NULL AND v.metadata ->> 'kind' = ANY(${kinds}::text[]))`;
const codes = (run: ReportRun, key: string): string[] | null => (run.own[key] as string[] | undefined) ?? null;
const pending = (user: Prisma.Sql, day: Prisma.Sql) => Prisma.sql`EXISTS (SELECT 1 FROM attendance_corrections ac
   WHERE ac.user_id = ${user} AND ac.date = ${day} AND ac.status = 'PENDING')`;

/** RPT-01: one row per person and day of the attendance register. */
export const attendanceDays: ReportDataset = {
  key: 'attendance.days',
  columns: [
    'shift',
    'status',
    'statuses',
    'check_in',
    'check_out',
    'worked',
    'late',
    'early',
    'work_type',
    'geofence',
    'selfie',
    'source',
    'flags',
    'correction',
  ],
  filters: ['status', 'flag', 'work_type'],
  source(run) {
    const [status, flag, work] = ['status', 'flag', 'work_type'].map((k) => codes(run, k));
    return Prisma.sql`
      SELECT a.id::text AS key, a.user_id, a.date AS day,
             (SELECT sh.name FROM shifts sh WHERE sh.id = a.shift_id) AS shift,
             a.status_code AS status, array_remove(a.status_codes, a.status_code) AS statuses,
             a.check_in_at AS check_in, a.check_out_at AS check_out, a.worked_minutes AS worked,
             a.late_minutes AS late, a.early_exit_minutes AS early, a.work_type_code AS work_type,
             a.check_in_geofence ->> 'result' AS geofence, (a.selfie_file_id IS NOT NULL) AS selfie, a.source, a.flags,
             ${pending(Prisma.sql`a.user_id`, Prisma.sql`a.date`)} AS correction
        FROM attendance_days a
       WHERE a.deleted_at IS NULL AND ${inDays(run, Prisma.sql`a.date`)} ${among(run, Prisma.sql`a.user_id`)}
         ${status ? Prisma.sql`AND (a.status_code = ANY(${status}::text[]) OR a.status_codes && ${status}::text[])` : Prisma.empty}
         ${flag ? Prisma.sql`AND a.flags && ${flag}::text[]` : Prisma.empty}
         ${work ? Prisma.sql`AND a.work_type_code = ANY(${work}::text[])` : Prisma.empty}`;
  },
};

const MONTH_FACTS = {
  working_days: 'working_day',
  attended: 'attended_days',
  half_days: 'half_days',
  absent: 'absent_days',
  leave: 'leave_days',
  worked_off: 'worked_off_days',
  late_days: 'late_days',
  early_days: 'early_exit_days',
  worked: 'worked_minutes',
} as const;

/**
 * RPT-02: one row per person and month. The figures are the stored daily facts of the days on which the person was placed
 * in the node that is asked for (§4.1), the percentage is the KPI itself for the same days.
 */
const attendanceMonths = (engine: FigureEngine): ReportDataset => {
  const facts = Object.entries(MONTH_FACTS);
  const last = (run: ReportRun) => (run.days.to < run.c.today ? run.days.to : run.c.today);
  /** The months of the period up to today, each with the reason why its figures are not complete */
  const months = (run: ReportRun) => {
    const list: { from: string; to: string; why: string | null }[] = [];
    for (let from = run.days.from; from <= last(run);) {
      const next = `${addDays(`${from.slice(0, 7)}-28`, 4).slice(0, 7)}-01`;
      const to = addDays(next, -1) < last(run) ? addDays(next, -1) : last(run);
      list.push({ from, to, why: engine.gap(run.c.since, { from, to }, run.c.today) });
      from = next;
    }
    return list;
  };
  return {
    key: 'attendance.months',
    columns: ['month', ...Object.keys(MONTH_FACTS), 'no_record', 'weekly_off', 'holidays'],
    reasons: [...Object.keys(MONTH_FACTS), 'no_record', 'weekly_off', 'holidays'],
    extra: ['__to', '__at'],
    filters: [],
    figures: true,
    within: 'SOURCE',
    gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
    source(run) {
      const parts = months(run);
      const sums = facts.map(([k, m]) =>
        Prisma.raw(`sum(f."${m}") AS "${k}", CASE WHEN count(f."${m}") < count(*) THEN 'RETENTION' END AS "${k}__x"`),
      );
      const why = (k: string) => Prisma.sql`COALESCE(w.why, g."__gap", ${Prisma.raw(`g."${k}__x"`)})`;
      const whys = [
        ...facts.map(([k]) => Prisma.sql`${why(k)} AS ${Prisma.raw(`"${k}__r"`)}`),
        Prisma.sql`${why('working_days')} AS "no_record__r"`,
        Prisma.sql`COALESCE(w.why, g."__gap") AS "weekly_off__r"`,
        Prisma.sql`COALESCE(w.why, g."__gap") AS "holidays__r"`,
      ];
      // who left the attendance since then keeps the months in which they had it
      const had = Prisma.raw(facts.map(([, m]) => `f."${m}" <> 0`).join(' OR '));
      return Prisma.sql`
        SELECT g.*, GREATEST(g.working_days - g.attended - g.absent - g.leave, 0) AS no_record,
               ${Prisma.join(whys, ', ')}
          FROM (
            SELECT f.user_id::text || '|' || m.d0 AS key, f.user_id, m.d0 AS day, m.d0 AS month, m.d1 AS "__to",
                   max(f.date) AS "__at", m.why AS "__why", max(f."__gap") AS "__gap", ${Prisma.join(sums, ', ')},
                   count(*) FILTER (WHERE a.status_code IN ${codesOf('WEEKLY_OFF')}) AS weekly_off,
                   count(*) FILTER (WHERE a.status_code IN ${codesOf('HOLIDAY')}) AS holidays
              FROM unnest(${parts.map((m) => m.from)}::date[], ${parts.map((m) => m.to)}::date[],
                          ${parts.map((m) => m.why)}::text[]) AS m(d0, d1, why)
              JOIN ${dailyFacts(run, Object.values(MONTH_FACTS))} f ON f.date BETWEEN m.d0 AND m.d1
              LEFT JOIN attendance_days a ON a.user_id = f.user_id AND a.date = f.date AND a.deleted_at IS NULL
               AND ${inDays(run, Prisma.sql`a.date`)}
               AND a.check_in_at IS NULL AND a.source <> 'CORRECTION'
             WHERE ${run.inside!({
               user: Prisma.sql`f.user_id`,
               org: Prisma.sql`f.org_node_id`,
               territory: Prisma.sql`f.territory_node_id`,
               day: Prisma.sql`f.date`,
             })}
             GROUP BY f.user_id, m.d0, m.d1, m.why
            HAVING bool_or(${had}) OR ${attendanceEmployeeSql(Prisma.sql`f.user_id`)}) g
         CROSS JOIN LATERAL (
           -- a month whose older days are not filled yet has no rows for them; who came later misses none
           SELECT CASE WHEN g."__why" IS NOT NULL AND EXISTS (
                    SELECT 1 FROM node_user_assignments pa
                     WHERE pa.user_id = g.user_id AND pa.tree_key = ${REPORTING_TREE} AND pa.is_primary
                       AND pa.effective_from < ${run.c.since.complete}::date
                       AND (pa.effective_to IS NULL OR pa.effective_to >= g.day)) THEN g."__why" END AS why) w`;
    },
    // somebody who was placed in the month and has no stored day of it at all; with one, the row is there
    missing(run) {
      const { complete, created } = run.c.since;
      const unfilled = months(run).filter((m) => m.why);
      return Prisma.sql`
        SELECT p.user_id, p.day
          FROM (SELECT pa.user_id, pa.node_id, GREATEST(pa.effective_from, m.d0, ${created}::date) AS day, m.d0, m.d1
                  FROM unnest(${unfilled.map((m) => m.from)}::date[], ${unfilled.map((m) => m.to)}::date[]) AS m(d0, d1)
                  JOIN node_user_assignments pa ON pa.tree_key = ${REPORTING_TREE} AND pa.is_primary
                   AND pa.effective_from <= m.d1 AND pa.effective_from < ${complete}::date
                   AND (pa.effective_to IS NULL OR pa.effective_to >= GREATEST(m.d0, ${created}::date))) p
         WHERE p.day <= p.d1 AND ${attendanceEmployeeSql(Prisma.sql`p.user_id`)}
           AND NOT EXISTS (SELECT 1 FROM kpi_daily_facts f
                            WHERE f.user_id = p.user_id AND f.edition = 'LIVE' AND f.date BETWEEN p.d0 AND p.d1)
           AND ${run.inside!({
             user: Prisma.sql`p.user_id`,
             org: Prisma.sql`p.node_id`,
             territory: placeOn('p', TERRITORY_TREE),
             day: Prisma.sql`p.day`,
           })}`;
    },
    daysOf: (_run, r) => ({ from: r.day, to: (r.values.__to as Date).toISOString().slice(0, 10) }),
  };
};

/**
 * RPT-03: one row per person, day and exception. "No check-in" holds the closed ABSENT days without a check-in and the
 * working days before today without any record (decided 2026-12-29), by the rule of "No record" in RPT-02: a day of leave
 * is none of them. These have no actual time and no minutes.
 */
const attendanceExceptions = (engine: FigureEngine): ReportDataset => ({
  key: 'attendance.exceptions',
  columns: ['exception', 'planned', 'actual', 'minutes', 'grace', 'correction'],
  filters: ['exception', 'min_minutes'],
  figures: true,
  once: true,
  // days that are not filled yet have no "no check-in": the answer says that the list is not complete
  gap: (run) => engine.gap(run.c.since, run.days, run.c.today),
  source(run) {
    const kinds = codes(run, 'exception');
    const least = run.own.min_minutes as number | undefined;
    const has = (...k: StatusKind[]) =>
      Prisma.sql`(d.status_code IN ${codesOf(...k)} OR d.status_codes && ARRAY${codesOf(...k)})`;
    const today = run.c.today;
    return Prisma.sql`
      SELECT x.user_id::text || '|' || x.day || '|' || x.exception AS key, x.user_id, x.day, x.exception, x.planned, x.actual,
             x.minutes, x.grace,
             (SELECT ac.status FROM attendance_corrections ac WHERE ac.user_id = x.user_id AND ac.date = x.day
               ORDER BY ac.created_at DESC, ac.id DESC LIMIT 1) AS correction
        FROM (
          SELECT d.user_id, d.date AS day, e.exception, e.planned, e.actual, e.minutes, sh.grace_minutes AS grace
            FROM attendance_days d LEFT JOIN shifts sh ON sh.id = d.shift_id
           CROSS JOIN LATERAL (VALUES
             ('LATE', d.expected_start, d.check_in_at, d.late_minutes, d.check_in_at IS NOT NULL AND ${has('LATE')}),
             ('EARLY_EXIT', d.expected_end, d.check_out_at, d.early_exit_minutes, d.check_out_at IS NOT NULL AND ${has('EARLY_EXIT')}),
             ('NO_CHECK_OUT', d.expected_end, NULL, NULL, d.check_in_at IS NOT NULL AND d.date < ${today}::date
                AND (d.check_out_at IS NULL OR d.auto_checked_out)),
             ('SHORT_HOURS', NULL, NULL,
                GREATEST(round(extract(epoch FROM d.expected_end - d.expected_start) / 60)::int - COALESCE(sh.break_minutes, 0)
                         - d.worked_minutes, 0),
                d.check_in_at IS NOT NULL AND d.worked_minutes IS NOT NULL AND ${has('HALF_DAY', 'ABSENT')}),
             ('NO_CHECK_IN', d.expected_start, NULL, NULL, d.check_in_at IS NULL AND d.source <> 'CORRECTION'
                AND d.status_code IN ${codesOf('ABSENT')})
           ) AS e(exception, planned, actual, minutes, applies)
           WHERE d.deleted_at IS NULL AND ${inDays(run, Prisma.sql`d.date`)} AND e.applies
             ${among(run, Prisma.sql`d.user_id`)}
          UNION ALL
          SELECT f.user_id, f.date, 'NO_CHECK_IN', NULL, NULL, NULL, NULL
            FROM ${dailyFacts(run, ['working_day', 'attended_days', 'absent_days', 'leave_days'])} f
           WHERE f.working_day - f.attended_days - f.absent_days - f.leave_days > 0 AND f."__gap" IS NULL
             AND f.date < ${today}::date AND NOT EXISTS (SELECT 1 FROM attendance_days d
                              WHERE d.user_id = f.user_id AND d.date = f.date AND d.deleted_at IS NULL
                                AND ${inDays(run, Prisma.sql`d.date`)})) x
       WHERE TRUE ${kinds ? Prisma.sql`AND x.exception = ANY(${kinds}::text[])` : Prisma.empty}
         ${least === undefined ? Prisma.empty : Prisma.sql`AND x.minutes >= ${least}`}`;
  },
});

@Injectable()
export class AttendanceReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly engine: FigureEngine,
  ) {}

  onModuleInit(): void {
    for (const d of [attendanceDays, attendanceMonths(this.engine), attendanceExceptions(this.engine)])
      this.datasets.register(d);
  }
}
