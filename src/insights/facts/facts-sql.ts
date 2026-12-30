import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { countedItemSql, plannedOnceSql } from '../../planning/kpi-engine.js';
import { visitPlannedSql } from '../../visits/visit-counts.js';
import { missedExceptionSql, missedItemSql, pendingItemSql } from '../../planning/plan-item-states.js';

/**
 * Daily facts of plans, visits, forms and customers (PHASE11_CONTRACT §2.4, B3b): one set-based statement for many
 * (person, day) pairs that writes the LIVE rows. "Today" is a parameter (§2.10a: no now() in figure queries). The
 * columns of B3c (attendance, tasks, approvals, tracking, claims) are left as they are (NULL until B3c fills them).
 */
export type FactContext = {
  tenantId: string;
  today: IsoDay;
  /** the moment of the run (tasks of today whose due_at has passed, the window of today's tracking) */
  now: Date;
  timezone: string;
  /** `version:code` of the plan states in force (IN_PROGRESS / DONE category) */
  liveKeys: string[];
  /** `outcome:<code>` / `field:<key>` measures of the active definitions (`dyn`) */
  dynKeys: string[];
};

/** Columns this module writes (B3b). */
export const B3B_COLUMNS = [
  'planned_visits',
  'planned_to_date',
  'completed_visits',
  'completed_planned_visits',
  'unplanned_visits',
  'productive_visits',
  'missed_visits',
  'pending_visits',
  'carry_forward_count',
  'rescheduled_visits',
  'reassigned_visits',
  'planned_activities',
  'activities_done',
  'new_customers',
] as const;

/**
 * `marked`: only the pairs among these that this condition on `kpi_dirty_marks m` names (a mark of a change), read in
 * the same statement as the sources — the final pass of {@link FactsService.writeSourcesSteady}.
 */
export function writeFactsSql(c: FactContext, userIds: string[], days: IsoDay[], marked?: Prisma.Sql): Prisma.Sql {
  const outcomes = c.dynKeys.filter((k) => k.startsWith('outcome:')).map((k) => k.slice('outcome:'.length));
  const fields = c.dynKeys.filter((k) => k.startsWith('field:')).map((k) => k.slice('field:'.length));
  const set = [...B3B_COLUMNS, 'org_node_id', 'territory_node_id', 'dyn', 'computed_at']
    .map((k) => `"${k}" = EXCLUDED."${k}"`)
    .join(', ');
  // the people and days of these pairs: every source is read for them only, through its (tenant, user, date) index
  // (P11-B112: PostgreSQL reads the list of pairs as a few rows; a source left unbounded was read whole for each slice)
  const people = [...new Set(userIds)];
  const dates = [...new Set(days)];
  const pairs = Prisma.sql`unnest(${userIds}::uuid[], ${days}::date[]) AS x(user_id, date)`;
  // the final pass: the marked pairs only, a few; every source bounded by them (`p` is materialized: read once)
  const inPeople = (col: Prisma.Sql) =>
    marked ? Prisma.sql`${col} IN (SELECT user_id FROM p)` : Prisma.sql`${col} = ANY(${people}::uuid[])`;
  const inDates = (col: Prisma.Sql) =>
    marked ? Prisma.sql`${col} IN (SELECT date FROM p)` : Prisma.sql`${col} = ANY(${dates}::date[])`;
  return Prisma.sql`
    WITH p AS MATERIALIZED (
      SELECT DISTINCT x.user_id, x.date FROM ${pairs}
      ${
        marked
          ? Prisma.sql`WHERE EXISTS (SELECT 1 FROM kpi_dirty_marks m WHERE m.tenant_id = ${c.tenantId}::uuid
                          AND m.user_id = x.user_id AND m.date = x.date AND ${marked})`
          : Prisma.empty
      }),
    done AS (
      SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
    -- visits of the person with planned date D, category DONE, never a rejected unplanned visit (§2.4)
    vv AS (
      SELECT v.id, v.user_id, v.planned_date AS date, v.outcome, v.productive, ${visitPlannedSql(Prisma.sql`v`)} AS planned
        FROM p JOIN visits v ON v.user_id = p.user_id AND v.planned_date = p.date
       -- bounded to the slice: unbounded, the inner side of a nested loop held every done visit of the organization
       -- for each pair (84 million rows compared at 1 000 people)
       WHERE v.tenant_id = ${c.tenantId}::uuid AND ${inPeople(Prisma.sql`v.user_id`)} AND ${inDates(Prisma.sql`v.planned_date`)}
         AND v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags))
         AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status)),
    va AS (
      SELECT user_id, date, count(*) AS completed, count(*) FILTER (WHERE planned) AS completed_planned,
             count(*) FILTER (WHERE NOT planned) AS unplanned, count(*) FILTER (WHERE productive) AS productive
        FROM vv GROUP BY user_id, date),
    -- plan items of plans in force, each counted item once (countedItemSql / plannedOnceSql, as the week closure)
    ii AS (
      SELECT i.user_id, i.date, i.item_type, i.state,
             ${plannedOnceSql(Prisma.sql`i`, Prisma.sql`pl`, c.liveKeys)} AS once,
             ${missedExceptionSql(Prisma.sql`i`)} AS missed_ex,
             EXISTS (SELECT 1 FROM carry_forward_records cf
                      WHERE cf.from_item_id = i.id AND cf.decision = 'CARRY_FORWARD') AS carried
        FROM p JOIN plan_items i ON i.user_id = p.user_id AND i.date = p.date
        JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
             AND (pl.workflow_version || ':' || pl.status) = ANY(${c.liveKeys}::text[])
       WHERE i.tenant_id = ${c.tenantId}::uuid AND ${inPeople(Prisma.sql`i.user_id`)} AND ${inDates(Prisma.sql`i.date`)}
         AND i.deleted_at IS NULL),
    ia AS (
      SELECT user_id, date,
             count(*) FILTER (WHERE item_type = 'VISIT' AND once) AS planned,
             count(*) FILTER (WHERE item_type = 'VISIT' AND once AND state NOT IN ('PLANNED', 'PENDING')) AS planned_settled,
             count(*) FILTER (WHERE item_type = 'VISIT' AND once
                                AND ${missedItemSql(Prisma.sql`state`, Prisma.sql`missed_ex`)}) AS missed,
             count(*) FILTER (WHERE item_type = 'VISIT' AND once
                                AND ${pendingItemSql(Prisma.sql`state`, Prisma.sql`date`, c.today)}) AS pending,
             count(*) FILTER (WHERE item_type = 'VISIT' AND state NOT IN ('EXECUTED', 'CANCELLED') AND carried) AS carried,
             count(*) FILTER (WHERE item_type = 'VISIT' AND state = 'RESCHEDULED') AS rescheduled,
             count(*) FILTER (WHERE item_type = 'VISIT' AND state = 'REASSIGNED') AS reassigned,
             count(*) FILTER (WHERE item_type = 'ACTIVITY' AND state <> 'CANCELLED') AS activities,
             count(*) FILTER (WHERE item_type = 'ACTIVITY' AND state = 'EXECUTED') AS activities_done
        FROM ii GROUP BY user_id, date),
    -- new customers: the day the customer became valid (first VERIFIED history row; the creation day when created
    -- without a verification state or directly in a DONE state), organization day; each customer once
    vdone AS (
      SELECT s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.key = 'customer_verification' AND s ->> 'category' = 'DONE'),
    nc AS (
      SELECT c.created_by AS user_id, (x.at AT TIME ZONE ${c.timezone})::date AS date, count(*) AS n
        FROM customers c
       CROSS JOIN LATERAL (SELECT COALESCE(
               (SELECT min(h.created_at) FROM customer_history h WHERE h.customer_id = c.id AND h.action = 'VERIFIED'),
               CASE WHEN c.verification_status IS NULL OR c.verification_status IN (SELECT code FROM vdone)
                    THEN c.created_at END) AS at) x
       WHERE c.deleted_at IS NULL AND x.at IS NOT NULL AND c.created_by IN (SELECT user_id FROM p)
       GROUP BY 1, 2),
    -- own measures of the organization (dyn): outcome counts, numeric form fields (latest submission per visit)
    oc AS (
      SELECT user_id, date, 'outcome:' || outcome AS k, count(*)::numeric AS x
        FROM vv WHERE outcome = ANY(${outcomes}::text[]) GROUP BY 1, 2, 3),
    -- the latest submission of each form of the visit counts; a field left empty there is no value (review R3)
    ls AS (
      SELECT DISTINCT ON (fs.record_id, fs.form_key) vv.user_id, vv.date, fs.record_id, fs.data
        FROM vv JOIN form_submissions fs ON fs.record_id = vv.id AND fs.entity_key = 'visit'
       ORDER BY fs.record_id, fs.form_key, fs.created_at DESC, fs.id DESC),
    -- the same field in two different forms of one visit: both values are added (§2.4 v2.2)
    fv AS (
      SELECT ls.user_id, ls.date, fk.f,
             CASE WHEN (ls.data ->> fk.f) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (ls.data ->> fk.f)::numeric END AS x
        FROM ls CROSS JOIN unnest(${fields}::text[]) AS fk(f)
       WHERE ls.data ? fk.f),
    dy AS (
      SELECT p.user_id, p.date, jsonb_object_agg(k.k, COALESCE(z.x, 0)) AS dyn
        FROM p CROSS JOIN unnest(${c.dynKeys}::text[]) AS k(k)
        LEFT JOIN (SELECT user_id, date, k, x FROM oc
                   UNION ALL SELECT user_id, date, 'field:' || f, sum(x) FROM fv GROUP BY 1, 2, 3) z
               ON z.user_id = p.user_id AND z.date = p.date AND z.k = k.k
       GROUP BY p.user_id, p.date),
    -- placements of the day (§2.8): the primary place in each tree (a secondary place counts for neither)
    po AS (
      SELECT DISTINCT ON (p.user_id, p.date) p.user_id, p.date, a.node_id
        FROM p JOIN node_user_assignments a ON a.tenant_id = ${c.tenantId}::uuid AND a.user_id = p.user_id
             AND ${inPeople(Prisma.sql`a.user_id`)} AND a.tree_key = ${REPORTING_TREE} AND a.is_primary
             AND a.effective_from <= p.date AND (a.effective_to IS NULL OR a.effective_to >= p.date)
       ORDER BY p.user_id, p.date, a.effective_from DESC, a.created_at DESC),
    pt AS (
      SELECT DISTINCT ON (p.user_id, p.date) p.user_id, p.date, a.node_id
        FROM p JOIN node_user_assignments a ON a.tenant_id = ${c.tenantId}::uuid AND a.user_id = p.user_id
             AND ${inPeople(Prisma.sql`a.user_id`)} AND a.tree_key = ${TERRITORY_TREE} AND a.is_primary
             AND a.effective_from <= p.date AND (a.effective_to IS NULL OR a.effective_to >= p.date)
       ORDER BY p.user_id, p.date, a.effective_from DESC, a.created_at DESC)
    INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, territory_node_id,
      planned_visits, planned_to_date, completed_visits, completed_planned_visits, unplanned_visits, productive_visits,
      missed_visits, pending_visits, carry_forward_count, rescheduled_visits, reassigned_visits, planned_activities,
      activities_done, new_customers, dyn, computed_at)
    SELECT ${c.tenantId}::uuid, p.user_id, p.date, 'LIVE', po.node_id, pt.node_id,
           COALESCE(ia.planned, 0),
           CASE WHEN p.date < ${c.today}::date THEN COALESCE(ia.planned, 0)
                WHEN p.date = ${c.today}::date THEN COALESCE(ia.planned_settled, 0) ELSE 0 END,
           COALESCE(va.completed, 0), COALESCE(va.completed_planned, 0), COALESCE(va.unplanned, 0),
           COALESCE(va.productive, 0), COALESCE(ia.missed, 0), COALESCE(ia.pending, 0), COALESCE(ia.carried, 0),
           COALESCE(ia.rescheduled, 0), COALESCE(ia.reassigned, 0), COALESCE(ia.activities, 0),
           COALESCE(ia.activities_done, 0), COALESCE(nc.n, 0), COALESCE(dy.dyn, '{}'::jsonb), clock_timestamp()
      FROM p
      LEFT JOIN va USING (user_id, date)
      LEFT JOIN ia USING (user_id, date)
      LEFT JOIN nc USING (user_id, date)
      LEFT JOIN dy USING (user_id, date)
      LEFT JOIN po USING (user_id, date)
      LEFT JOIN pt USING (user_id, date)
    ON CONFLICT (date, tenant_id, user_id, edition) DO UPDATE SET ${Prisma.raw(set)}`;
}
