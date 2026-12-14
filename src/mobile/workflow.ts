import { WorkflowDefinition } from '../contracts/bootstrap.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Latest published version of a tenant workflow (minimal store until the Workflow Engine, Phase 6). */
export async function loadPublishedWorkflow(
  tx: Tx,
  key: string,
): Promise<{ version: number; definition: WorkflowDefinition } | null> {
  const row = await tx.workflowDefinition.findFirst({
    where: { key, isPublished: true },
    orderBy: { version: 'desc' },
  });
  if (!row) return null;
  const parsed = WorkflowDefinition.safeParse(row.definition);
  return parsed.success ? { version: row.version, definition: parsed.data } : null;
}

export function findTransition(def: WorkflowDefinition, from: string, action: string) {
  return def.transitions.find((t) => t.from === from && t.action === action) ?? null;
}
