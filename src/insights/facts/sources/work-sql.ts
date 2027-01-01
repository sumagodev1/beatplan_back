import type { IsoDay } from '../../../common/dates.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { RetentionCuts } from '../../../tracking/tracking-policy.js';
import { type FactContext, emptiedBeforeSql } from '../facts-sql.js';

/** Columns this statement writes (B3c, PHASE11_CONTRACT §2.4): tasks, approvals, claims, distance. */
export const WORK_COLUMNS = [
  'tasks_due',
  'tasks_closed',
  'tasks_on_time',
  'approvals_decided',
  'approval_minutes',
  'expense_approved',
  'distance_km',
] as const;

/**
 * Tasks, approvals, claims and the daily distance of many (person, day) pairs in one set-based statement, written into
 * the LIVE rows that {@link writeFactsSql} has just written (same chunk, same transaction). States by **category** of
 * the record's workflow version (§2.2). All 0 for a day after today (v2.3). `distance_km`: the daily summary; today's
 * distance is written afterwards from the raw positions ({@link FactsService}); a past day without a summary is 0 (a
 * stored value stays), also when its raw positions are deleted — only the minutes depend on those (§2.6). A day older
 * than the summaries that retention keeps (`cuts.summaryFrom`) keeps its stored value, NULL included; so does every day
 * retention has emptied, also when the organization keeps them longer since ({@link emptiedBeforeSql}).
 */
export function writeWorkSql(c: FactContext, userIds: string[], days: IsoDay[], cuts: RetentionCuts): Prisma.Sql {
  // each source read for these people only, through its (tenant, person, …) index (P11-B112, as writeFactsSql)
  const people = [...new Set(userIds)];
  return Prisma.sql`
    WITH p AS (
      SELECT DISTINCT x.user_id, x.date FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)
       WHERE x.date <= ${c.today}::date),
    cat AS (
      SELECT wd.key, wd.version, s ->> 'code' AS code, s ->> 'category' AS category
        FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.key IN ('task', 'expense_claim')),
    -- tasks of assignee P with due day D (organization day) <= today, not CANCELLED; of these DONE; of these closed
    -- not later than due_at. Today: only DONE ones or those whose due_at has passed (v2.3)
    tk AS (
      SELECT p.user_id, p.date, count(*) AS due,
             count(*) FILTER (WHERE k.category = 'DONE') AS closed,
             count(*) FILTER (WHERE k.category = 'DONE' AND t.closed_at <= t.due_at) AS on_time
        FROM p JOIN tasks t ON t.tenant_id = ${c.tenantId}::uuid AND t.assignee_user_id = p.user_id
             AND t.assignee_user_id = ANY(${people}::uuid[]) AND t.deleted_at IS NULL
             AND (t.due_at AT TIME ZONE ${c.timezone})::date = p.date
        JOIN cat k ON k.key = 'task' AND k.version = t.workflow_version AND k.code = t.status
       WHERE k.category <> 'CANCELLED'
         AND (p.date < ${c.today}::date OR k.category = 'DONE' OR t.due_at <= ${c.now}::timestamptz)
       GROUP BY p.user_id, p.date),
    -- approval requests of requester P decided on D, APPROVED or REJECTED; the seconds are added per person and day,
    -- then divided by 60 with 3 decimals (never one request rounded, v2.3)
    ap AS (
      SELECT p.user_id, p.date, count(*) AS decided,
             round(COALESCE(sum(extract(epoch FROM (r.decided_at - r.created_at))), 0) / 60, 3) AS minutes
        FROM p JOIN approval_requests r ON r.tenant_id = ${c.tenantId}::uuid AND r.requester_user_id = p.user_id
             AND r.requester_user_id = ANY(${people}::uuid[]) AND r.decided_at IS NOT NULL
             AND (r.decided_at AT TIME ZONE ${c.timezone})::date = p.date
       WHERE r.status IN ('APPROVED', 'REJECTED')
       GROUP BY p.user_id, p.date),
    -- items dated D of claims that are decided with an approved amount and not CANCELLED (a rejected or returned claim
    -- has none); an item without its own approved amount counts with the claimed amount (v2.3)
    ex AS (
      SELECT p.user_id, p.date, COALESCE(sum(COALESCE(i.approved_amount, i.amount)), 0) AS approved
        FROM p JOIN expense_claims cl ON cl.tenant_id = ${c.tenantId}::uuid AND cl.user_id = p.user_id
             AND cl.user_id = ANY(${people}::uuid[]) AND cl.deleted_at IS NULL
             AND cl.decided_at IS NOT NULL AND cl.approved_amount IS NOT NULL
        JOIN cat k ON k.key = 'expense_claim' AND k.version = cl.workflow_version AND k.code = cl.status
        JOIN expense_items i ON i.claim_id = cl.id AND i.date = p.date
       WHERE k.category <> 'CANCELLED'
       GROUP BY p.user_id, p.date),
    ds AS (
      SELECT p.user_id, p.date, round(s.distance_km::numeric, 3) AS km
        FROM p JOIN location_daily_summaries s ON s.tenant_id = ${c.tenantId}::uuid AND s.user_id = p.user_id
             AND s.user_id = ANY(${people}::uuid[]) AND s.date = p.date)
    UPDATE kpi_daily_facts f
       SET tasks_due = COALESCE(tk.due, 0), tasks_closed = COALESCE(tk.closed, 0),
           tasks_on_time = COALESCE(tk.on_time, 0), approvals_decided = COALESCE(ap.decided, 0),
           approval_minutes = COALESCE(ap.minutes, 0), expense_approved = COALESCE(ex.approved, 0),
           distance_km = CASE WHEN p.date < ${emptiedBeforeSql(c.tenantId)} THEN f.distance_km
                              WHEN ds.km IS NOT NULL THEN ds.km
                              WHEN p.date < ${cuts.summaryFrom}::date THEN f.distance_km
                              ELSE COALESCE(f.distance_km, 0) END
      FROM p
      LEFT JOIN tk USING (user_id, date)
      LEFT JOIN ap USING (user_id, date)
      LEFT JOIN ex USING (user_id, date)
      LEFT JOIN ds USING (user_id, date)
     WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = p.user_id AND f.date = p.date AND f.edition = 'LIVE'`;
}

/** Days after today: every column of attendance, tasks, approvals, GPS and claims is 0 (v2.3). */
export function zeroFutureSql(c: FactContext, userIds: string[], days: IsoDay[]): Prisma.Sql {
  return Prisma.sql`
    UPDATE kpi_daily_facts f
       SET working_day = 0, attended_days = 0, half_days = 0, absent_days = 0, leave_days = 0, late_days = 0,
           early_exit_days = 0, late_minutes = 0, worked_minutes = 0, worked_off_days = 0, tasks_due = 0,
           tasks_closed = 0, tasks_on_time = 0, approvals_decided = 0, approval_minutes = 0, expense_approved = 0,
           distance_km = 0, expected_minutes = 0, tracked_minutes = 0, tracking_rule = NULL, tracking_gaps = NULL
      FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)
     WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = x.user_id AND f.date = x.date AND f.edition = 'LIVE'
       AND x.date > ${c.today}::date`;
}
