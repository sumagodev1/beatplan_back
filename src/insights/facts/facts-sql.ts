import type { IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import {
  countEach,
  countedItemsCte,
  countedVisitsCte,
  itemMeasures,
  visitFieldsCte,
  visitMeasures,
} from './counted-sql.js';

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

/**
 * The day up to which retention emptied the location figures of the facts (`gps_emptied_before`; none = no day): no
 * writer puts one back before it, whatever the organization keeps today (P11-B218). Without their sources they would be
 * 0, and the answer is RETENTION. Read by the statement itself, so a night that goes on beside it is seen.
 */
export const emptiedBeforeSql = (tenantId: string): Prisma.Sql => Prisma.sql`COALESCE(
  (SELECT k.gps_emptied_before FROM kpi_fact_state k WHERE k.tenant_id = ${tenantId}::uuid), '-infinity'::date)`;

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
  const items = itemMeasures(c.today);
  // in the order of B3B_COLUMNS; the last one, new customers, comes from `nc`
  const counted = B3B_COLUMNS.filter((m) => m !== 'new_customers').map((m) =>
    Prisma.raw(`COALESCE(${m in items ? 'ia' : 'va'}."${m}", 0)`),
  );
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
    -- bounded to the slice: unbounded, the inner side of a nested loop held every done visit of the organization
    -- for each pair (84 million rows compared at 1 000 people)
    ${countedVisitsCte(
      Prisma.sql`p JOIN visits v ON v.user_id = p.user_id AND v.planned_date = p.date`,
      Prisma.sql`AND v.tenant_id = ${c.tenantId}::uuid AND ${inPeople(Prisma.sql`v.user_id`)} AND ${inDates(Prisma.sql`v.planned_date`)}`,
    )},
    va AS (SELECT user_id, date, ${countEach(visitMeasures)} FROM vv GROUP BY user_id, date),
    ${countedItemsCte(
      c.liveKeys,
      Prisma.sql`p JOIN plan_items i ON i.user_id = p.user_id AND i.date = p.date`,
      Prisma.sql`AND i.tenant_id = ${c.tenantId}::uuid AND ${inPeople(Prisma.sql`i.user_id`)} AND ${inDates(Prisma.sql`i.date`)}`,
    )},
    ia AS (SELECT user_id, date, ${countEach(items)} FROM ii GROUP BY user_id, date),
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
    ${visitFieldsCte(fields)},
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
      ${Prisma.raw(B3B_COLUMNS.join(', '))}, dyn, computed_at)
    SELECT ${c.tenantId}::uuid, p.user_id, p.date, 'LIVE', po.node_id, pt.node_id,
           ${Prisma.join(counted, ', ')}, COALESCE(nc.n, 0), COALESCE(dy.dyn, '{}'::jsonb), clock_timestamp()
      FROM p
      LEFT JOIN va USING (user_id, date)
      LEFT JOIN ia USING (user_id, date)
      LEFT JOIN nc USING (user_id, date)
      LEFT JOIN dy USING (user_id, date)
      LEFT JOIN po USING (user_id, date)
      LEFT JOIN pt USING (user_id, date)
    ON CONFLICT (date, tenant_id, user_id, edition) DO UPDATE SET ${Prisma.raw(set)}`;
}
