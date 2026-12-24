import type { IsoDay } from '../../../common/dates.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { FactContext } from '../facts-sql.js';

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
 * the record's workflow version (§2.2). Counts are 0 without rows; `distance_km` is NULL on a day without a daily
 * summary (no value, never 0).
 */
export function writeWorkSql(c: FactContext, userIds: string[], days: IsoDay[]): Prisma.Sql {
  return Prisma.sql`
    WITH p AS (
      SELECT DISTINCT x.user_id, x.date FROM unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)),
    cat AS (
      SELECT wd.key, wd.version, s ->> 'code' AS code, s ->> 'category' AS category
        FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.key IN ('task', 'expense_claim')),
    -- tasks of assignee P with due day D (organization day) <= today, not CANCELLED; of these DONE; of these closed
    -- not later than due_at
    tk AS (
      SELECT p.user_id, p.date, count(*) AS due,
             count(*) FILTER (WHERE k.category = 'DONE') AS closed,
             count(*) FILTER (WHERE k.category = 'DONE' AND t.closed_at <= t.due_at) AS on_time
        FROM p JOIN tasks t ON t.assignee_user_id = p.user_id AND t.deleted_at IS NULL
             AND (t.due_at AT TIME ZONE ${c.timezone})::date = p.date
        JOIN cat k ON k.key = 'task' AND k.version = t.workflow_version AND k.code = t.status
       WHERE p.date <= ${c.today}::date AND k.category <> 'CANCELLED'
       GROUP BY p.user_id, p.date),
    -- approval requests of requester P decided on D, APPROVED or REJECTED; minutes from created_at to decided_at
    ap AS (
      SELECT p.user_id, p.date, count(*) AS decided,
             COALESCE(sum(round(extract(epoch FROM (r.decided_at - r.created_at)) / 60)), 0) AS minutes
        FROM p JOIN approval_requests r ON r.requester_user_id = p.user_id AND r.decided_at IS NOT NULL
             AND (r.decided_at AT TIME ZONE ${c.timezone})::date = p.date
       WHERE r.status IN ('APPROVED', 'REJECTED')
       GROUP BY p.user_id, p.date),
    -- approved amounts of items dated D of decided claims that are neither cancelled nor rejected (category)
    ex AS (
      SELECT p.user_id, p.date, COALESCE(sum(i.approved_amount), 0) AS approved
        FROM p JOIN expense_claims cl ON cl.user_id = p.user_id AND cl.deleted_at IS NULL AND cl.decided_at IS NOT NULL
        JOIN cat k ON k.key = 'expense_claim' AND k.version = cl.workflow_version AND k.code = cl.status
        JOIN expense_items i ON i.claim_id = cl.id AND i.date = p.date
       WHERE k.category <> 'CANCELLED'
       GROUP BY p.user_id, p.date),
    ds AS (
      SELECT p.user_id, p.date, round(s.distance_km, 3) AS km
        FROM p JOIN location_daily_summaries s ON s.user_id = p.user_id AND s.date = p.date)
    UPDATE kpi_daily_facts f
       SET tasks_due = COALESCE(tk.due, 0), tasks_closed = COALESCE(tk.closed, 0),
           tasks_on_time = COALESCE(tk.on_time, 0), approvals_decided = COALESCE(ap.decided, 0),
           approval_minutes = COALESCE(ap.minutes, 0), expense_approved = COALESCE(ex.approved, 0),
           distance_km = ds.km
      FROM p
      LEFT JOIN tk USING (user_id, date)
      LEFT JOIN ap USING (user_id, date)
      LEFT JOIN ex USING (user_id, date)
      LEFT JOIN ds USING (user_id, date)
     WHERE f.tenant_id = ${c.tenantId}::uuid AND f.user_id = p.user_id AND f.date = p.date AND f.edition = 'LIVE'`;
}
