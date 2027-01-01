import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import { AppError } from '../common/errors/app-error.js';
import { Prisma } from '../generated/prisma/client.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Target statuses are the `target` workflow (data, review M9 / contract §0); "in force" = an IN_PROGRESS state. */
export const TARGET_WORKFLOW_KEY = 'target';

export type TargetWorkflow = { version: number; definition: WorkflowDefinition };

/** SQL "target `alias` is in force" (state of the target's own workflow version in the IN_PROGRESS category). */
export function targetInForceSql(alias: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM workflow_definitions twd, jsonb_array_elements(twd.definition -> 'states') tst
     WHERE twd.key = ${TARGET_WORKFLOW_KEY} AND twd.version = ${alias}.workflow_version
       AND tst ->> 'code' = ${alias}.status AND tst ->> 'category' = 'IN_PROGRESS')`;
}

/**
 * Target of each owner in one period (PHASE11_CONTRACT §2.8a, P11-C61): columns type_code, id, v; one row per type. A node
 * has its own target, without one its shares; a person their shares. Shares are added; of a type with the aggregation AVG
 * the share of the nearest target counts (the lowest node, then the one published last, then by id). `which` filters the
 * targets (alias `t`), always to those in force; `ids` null = every owner.
 */
export const targetValuesSql = (kind: 'NODE' | 'USER', ids: readonly string[] | null, which: Prisma.Sql): Prisma.Sql =>
  valuesSql(kind, ids, which, false);

/** `targetValuesSql` of people in each of several periods at once: also the column period_id. */
export const targetValuesOfPeriodsSql = (ids: readonly string[], periodIds: readonly string[], which: Prisma.Sql) =>
  valuesSql('USER', ids, Prisma.sql`t.period_id = ANY(${[...periodIds]}::uuid[]) AND ${which}`, true);

function valuesSql(
  kind: 'NODE' | 'USER',
  ids: readonly string[] | null,
  which: Prisma.Sql,
  periods: boolean,
): Prisma.Sql {
  const owner = kind === 'USER' ? Prisma.sql`x.user_id` : Prisma.sql`x.node_id`;
  const asked = (id: Prisma.Sql) => (ids ? Prisma.sql`${id} = ANY(${ids}::uuid[])` : Prisma.sql`${id} IS NOT NULL`);
  const live = Prisma.sql`t.deleted_at IS NULL AND ${targetInForceSql(Prisma.sql`t`)} AND ${which}`;
  // how deep the target's node lies: looked up for one owner, read once for several and for several periods
  const deep =
    ids?.length === 1 && !periods
      ? {
          value: Prisma.sql`(SELECT max(hc.depth) FROM hierarchy_closure hc
                     WHERE hc.tree_key = ${REPORTING_TREE} AND hc.descendant_id = t.node_id)`,
          from: Prisma.empty,
        }
      : {
          value: Prisma.sql`deep.depth`,
          from: Prisma.sql`LEFT JOIN (SELECT hc.descendant_id, max(hc.depth) AS depth FROM hierarchy_closure hc
                 WHERE hc.tree_key = ${REPORTING_TREE} GROUP BY hc.descendant_id) deep ON deep.descendant_id = t.node_id`,
        };
  const period = periods ? Prisma.sql`period_id, ` : Prisma.empty;
  const shares = Prisma.sql`
    SELECT DISTINCT ON (${period}type_code, id) ${period}type_code, id,
           CASE WHEN type_code IN (
                  SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
                   WHERE ml.key = 'target_type' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
                     AND mv.metadata ->> 'aggregation' = 'AVG')
                THEN value ELSE sum(value) OVER (PARTITION BY ${period}type_code, id) END AS v
      FROM (SELECT ${periods ? Prisma.sql`t.period_id, ` : Prisma.empty}t.type_code, ${owner} AS id, x.value, t.published_at, t.id AS target_id,
                   ${deep.value} AS depth
              FROM targets t JOIN target_allocations x ON x.target_id = t.id AND x.deleted_at IS NULL ${deep.from}
             WHERE ${live} AND ${asked(owner)}) s
     ORDER BY ${period}type_code, id, depth DESC NULLS LAST, published_at DESC NULLS LAST, target_id`;
  if (kind === 'USER') return shares;
  // one live target per period, node and type (index targets_one_live)
  return Prisma.sql`
    SELECT type_code, id, COALESCE(own.v, share.v) AS v
      FROM (SELECT t.type_code, t.node_id AS id, t.value AS v FROM targets t
             WHERE ${live} AND ${asked(Prisma.sql`t.node_id`)}) own
      FULL JOIN (${shares}) share USING (type_code, id)`;
}

/** The target workflow of a version (or the published one). */
export async function targetWorkflow(tx: Tx, version?: number): Promise<TargetWorkflow> {
  const row = await tx.workflowDefinition.findFirst({
    where: version ? { key: TARGET_WORKFLOW_KEY, version } : { key: TARGET_WORKFLOW_KEY, isPublished: true },
    orderBy: { version: 'desc' },
  });
  if (!row) throw new AppError('CONFLICT', 'The target workflow is not published', { reason: 'WORKFLOW_MISSING' });
  return { version: row.version, definition: row.definition as WorkflowDefinition };
}

export function stateOf(wf: TargetWorkflow, code: string) {
  return wf.definition.states.find((s) => s.code === code) ?? null;
}
export function inForce(wf: TargetWorkflow, code: string): boolean {
  return stateOf(wf, code)?.category === 'IN_PROGRESS';
}
export function transitionOf(wf: TargetWorkflow, from: string, action: string) {
  return wf.definition.transitions.find((t) => t.from === from && t.action === action) ?? null;
}
/** User-facing actions from a state (the engine outcomes approve / reject are not offered as buttons). */
export function userActions(wf: TargetWorkflow, from: string) {
  return wf.definition.transitions.filter(
    (t) => t.from === from && t.action !== 'approve' && t.action !== 'reject' && t.action !== 'submit',
  );
}
