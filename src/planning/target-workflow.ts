import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import { AppError } from '../common/errors/app-error.js';
import { Prisma } from '../generated/prisma/client.js';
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
