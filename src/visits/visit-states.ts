import { WorkflowDefinition } from '../contracts/bootstrap.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';

export type VisitState = WorkflowDefinition['states'][number];

/**
 * The visit is in a state of this category, in the version of the workflow it runs in. The states are read once per
 * statement, not once per visit; a version or a code nobody knows is in no category.
 */
export const visitInCategory = (visit: Prisma.Sql, category: string): Prisma.Sql =>
  Prisma.sql`(${visit}.workflow_version, ${visit}.status) IN (
    SELECT wd.version, s ->> 'code' FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
     WHERE wd.key = 'visit' AND s ->> 'category' = ${category} AND s ->> 'code' IS NOT NULL)`;

/** What the states of these visits mean (as `visitInCategory`), by visit. */
export async function visitCategories(tx: Tx, ids: string[]): Promise<Map<string, VisitState['category']>> {
  const rows = await tx.$queryRaw<{ id: string; category: VisitState['category'] }[]>`
    SELECT v.id::text, s ->> 'category' AS category
      FROM visits v
      JOIN workflow_definitions wd ON wd.key = 'visit' AND wd.version = v.workflow_version,
           jsonb_array_elements(wd.definition -> 'states') s
     WHERE v.id = ANY(${ids}::uuid[]) AND s ->> 'code' = v.status`;
  return new Map(rows.map((r) => [r.id, r.category]));
}

/**
 * The state of a visit in the version of the workflow it runs in (P11-C78): an older version can use other codes, or the
 * same code for something else.
 */
export async function visitStates(tx: Tx) {
  const rows = await tx.workflowDefinition.findMany({
    where: { key: 'visit' },
    select: { version: true, definition: true },
  });
  const states = new Map<string, VisitState>();
  for (const r of rows) {
    const d = WorkflowDefinition.safeParse(r.definition);
    for (const s of d.success ? d.data.states : []) states.set(`${r.version}:${s.code}`, s);
  }
  return {
    of: (v: { workflowVersion: number; status: string }): VisitState | undefined =>
      states.get(`${v.workflowVersion}:${v.status}`),
  };
}
