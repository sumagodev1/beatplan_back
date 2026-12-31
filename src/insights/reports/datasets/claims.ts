import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client.js';
import { among, codesOf, inDays, isFew, ReportDatasets } from '../report-datasets.js';
import type { ReportDataset, ReportRun } from '../report-types.js';
import { stateCategory } from './records-sql.js';

/** Own filter `level` of RPT-24: a row per claim (default) or per item; fixed codes of the software */
export const CLAIM_LEVELS = ['CLAIM', 'ITEM'] as const;
/** Type of a claim whose items have several types */
export const MIXED = 'MIXED';

/**
 * RPT-24 Expense Claims (§4.2, §4.2c). Person = the claimant. Day = the item date for items, the first item date for
 * claims. Approved only when the claim is decided with an approved amount and its state is not of the category
 * CANCELLED (the rule of `expense_approved`, work-sql.ts): an item without its own approved amount counts with the
 * claimed one. GPS distance is the distance of the day that the server stored with a distance-based item; the column
 * needs `gps.timeline.view` (its definition), and the frame writes the location log.
 * Receipt of a claim: every item has one. Pending: submitted, not decided and in a state of the category IN_PROGRESS
 * (claims only; their sum is the number of pending claims). A claim withdrawn or returned is a draft again: it keeps its
 * `submitted_at`, has no decision and is not pending.
 */
const claims = (): ReportDataset => ({
  key: 'expenses.claims',
  columns: [
    'claim',
    'item_date',
    'type',
    'claimed',
    'approved',
    'distance',
    'gps_km',
    'violation',
    'receipt',
    'state',
    'paid_on',
    'pending',
  ],
  lateColumns: ['decided_by'],
  extra: ['__claim'],
  filters: ['level', 'type', 'state', 'violation'],
  source(run: ReportRun) {
    const items = codesOf(run, 'level')?.includes('ITEM') ?? false;
    const [type, state] = [codesOf(run, 'type'), codesOf(run, 'state')];
    const violation = typeof run.own.violation === 'boolean' ? run.own.violation : null;
    const cat = stateCategory('expense_claim', Prisma.sql`cl.workflow_version`, Prisma.sql`cl.status`);
    const decided = Prisma.sql`(cl.decided_at IS NOT NULL AND cl.approved_amount IS NOT NULL
      AND COALESCE(${cat}, '') <> 'CANCELLED')`;
    const receipt = Prisma.sql`EXISTS (SELECT 1 FROM file_metadata fm
      WHERE fm.parent_type = 'expense_item' AND fm.parent_id = i.id AND fm.deleted_at IS NULL)`;
    const bad = Prisma.sql`jsonb_array_length(i.violations) > 0`;
    const claimsOf = Prisma.sql`
      SELECT cl.* FROM expense_claims cl
       WHERE cl.deleted_at IS NULL ${among(run, Prisma.sql`cl.user_id`)}
         ${state ? Prisma.sql`AND cl.status = ANY(${state}::text[])` : Prisma.empty}`;
    if (items)
      return Prisma.sql`
        SELECT i.id::text AS key, cl.user_id, i.date AS day, cl.number AS claim, i.date AS item_date, i.type_code AS type,
               i.amount AS claimed, CASE WHEN ${decided} THEN COALESCE(i.approved_amount, i.amount) END AS approved,
               i.distance_km AS distance, i.auto_distance_km AS gps_km, ${bad} AS violation, ${receipt} AS receipt,
               cl.status AS state, cl.paid_at AS paid_on, NULL::int AS pending, cl.id::text AS "__claim"
          FROM (${claimsOf}) cl JOIN expense_items i ON i.claim_id = cl.id
         WHERE ${inDays(run, Prisma.sql`i.date`)}
           ${type ? Prisma.sql`AND i.type_code = ANY(${type}::text[])` : Prisma.empty}
           ${violation === null ? Prisma.empty : violation ? Prisma.sql`AND ${bad}` : Prisma.sql`AND NOT ${bad}`}`;
    // a claim stands at its first item date; one that has no item yet at the start of its period. Looked up for each
    // claim on its own (index on the claim), so the plan does not hang on an estimate of how many there are
    const one = Prisma.sql`
      SELECT min(i.date) AS first, count(DISTINCT i.type_code) AS types, min(i.type_code) AS type,
             sum(i.distance_km) AS distance, sum(i.auto_distance_km) AS gps_km,
             COALESCE(bool_and(${receipt}), FALSE) AS receipt, COALESCE(bool_or(${type ? Prisma.sql`i.type_code = ANY(${type}::text[])` : Prisma.sql`TRUE`}), FALSE) AS typed
        FROM expense_items i WHERE i.claim_id = cl.id`;
    // only claims that can stand in the period: with an item on one of its days, or whose own period begins on one.
    // The day below decides; without this every claim the organization ever had would be added up
    // For few people the items are looked up claim by claim, not all of the period read first
    const itemNear = isFew(run)
      ? Prisma.sql`EXISTS (SELECT 1 FROM expense_items n WHERE n.claim_id = cl.id AND ${inDays(run, Prisma.sql`n.date`)})`
      : Prisma.sql`cl.id IN (SELECT n.claim_id FROM expense_items n WHERE ${inDays(run, Prisma.sql`n.date`)})`;
    const near = Prisma.sql`(${itemNear}
      OR ${inDays(run, Prisma.sql`cl.period_from`)})`;
    return Prisma.sql`
      SELECT cl.id::text AS key, cl.user_id, COALESCE(x.first, cl.period_from) AS day, cl.number AS claim,
             x.first AS item_date, CASE WHEN x.types = 1 THEN x.type WHEN x.types > 1 THEN ${MIXED} END AS type,
             cl.total_amount AS claimed, CASE WHEN ${decided} THEN cl.approved_amount END AS approved,
             x.distance, x.gps_km, cl.violation_count > 0 AS violation, x.receipt, cl.status AS state,
             cl.paid_at AS paid_on, (cl.submitted_at IS NOT NULL AND cl.decided_at IS NULL
               AND COALESCE(${cat}, '') = 'IN_PROGRESS')::int AS pending,
             cl.id::text AS "__claim"
        FROM (${claimsOf} AND ${near}) cl CROSS JOIN LATERAL (${one}) x
       WHERE ${inDays(run, Prisma.sql`COALESCE(x.first, cl.period_from)`)}
         ${type ? Prisma.sql`AND x.typed` : Prisma.empty}
         ${
           violation === null
             ? Prisma.empty
             : violation
               ? Prisma.sql`AND cl.violation_count > 0`
               : Prisma.sql`AND cl.violation_count = 0`
         }`;
  },
  async late(_run, tx, rows) {
    // who decided: the person of the transition nearest to the decision (an approver through the approval engine)
    const ids = [...new Set(rows.map((r) => r.values.__claim as string))];
    const by = ids.length
      ? await tx.$queryRaw<{ id: string; name: string | null }[]>`
          SELECT cl.id::text, (SELECT u.full_name FROM expense_claim_history h JOIN users u ON u.id = h.actor_user_id
                                WHERE h.claim_id = cl.id AND h.kind = 'TRANSITION'
                                ORDER BY abs(extract(epoch FROM (h.at - cl.decided_at))) LIMIT 1) AS name
            FROM expense_claims cl WHERE cl.id = ANY(${ids}::uuid[]) AND cl.decided_at IS NOT NULL`
      : [];
    const names = new Map(by.map((x) => [x.id, x.name]));
    for (const r of rows) r.values.decided_by = names.get(r.values.__claim as string) ?? null;
  },
});

@Injectable()
export class ClaimReports implements OnModuleInit {
  constructor(private readonly datasets: ReportDatasets) {}

  onModuleInit(): void {
    this.datasets.register(claims());
  }
}
