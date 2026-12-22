import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { WorkflowIssue, WorkflowSpec } from './workflow-spec.js';

/**
 * Workflows that drive core records (review M12 / M13, DECISIONS 2026-12-22). The studio keeps them editable, within
 * what the code that runs them understands:
 * - `frozen`: the state codes, categories and transitions (from / action / to) are the code's vocabulary (leave
 *   balances, the attendance register and replanning read them): only labels, colours, permissions, reason / evidence
 *   rules and SLAs may change. Structural edits are refused (STRUCTURE_LOCKED).
 * - `requiredActions`: actions the code runs by name; a definition without one of them is refused (REQUIRED_ACTION).
 * - every core key: a state that live records are in cannot be dropped (STATE_IN_USE).
 */
export const CORE_WORKFLOWS: Record<string, { table: string; frozen?: boolean; requiredActions?: readonly string[] }> =
  {
    task: { table: 'tasks' },
    expense_claim: {
      table: 'expense_claims',
      requiredActions: ['submit', 'withdraw', 'approve', 'reject', 'mark_paid'],
    },
    leave_request: { table: 'leave_requests', frozen: true },
    attendance_correction: { table: 'attendance_corrections', frozen: true },
  };

const shape = (s: WorkflowSpec) => ({
  states: s.states.map((x) => `${x.code}:${x.category}`).sort(),
  transitions: s.transitions.map((t) => `${t.from}>${t.action}>${t.to}`).sort(),
});

/** Pure part (unit-tested): issues of `spec` for the core key against the published definition and live states. */
export function coreWorkflowIssues(
  key: string,
  spec: WorkflowSpec,
  published: WorkflowSpec | null,
  liveStates: ReadonlySet<string>,
): WorkflowIssue[] {
  const core = CORE_WORKFLOWS[key];
  if (!core) return [];
  const issues: WorkflowIssue[] = [];
  if (core.frozen && published) {
    const a = shape(published);
    const b = shape(spec);
    if (a.states.join('|') !== b.states.join('|'))
      issues.push({ path: 'states', code: 'STRUCTURE_LOCKED', params: { expected: a.states } });
    if (a.transitions.join('|') !== b.transitions.join('|'))
      issues.push({ path: 'transitions', code: 'STRUCTURE_LOCKED', params: { expected: a.transitions } });
  }
  const actions = new Set(spec.transitions.map((t) => t.action));
  for (const action of core.requiredActions ?? [])
    if (!actions.has(action)) issues.push({ path: 'transitions', code: 'REQUIRED_ACTION', params: { action } });
  const codes = new Set(spec.states.map((s) => s.code));
  for (const state of liveStates)
    if (!codes.has(state)) issues.push({ path: 'states', code: 'STATE_IN_USE', params: { state } });
  return [...new Map(issues.map((i) => [`${i.path}|${i.code}|${JSON.stringify(i.params)}`, i])).values()];
}

/** States that records of the core key are in right now (closed records included: their history stays readable). */
export async function liveStatesOf(tx: Tx, key: string): Promise<Set<string>> {
  const core = CORE_WORKFLOWS[key];
  if (!core) return new Set();
  const rows = await tx.$queryRaw<{ status: string }[]>`
    SELECT DISTINCT status FROM ${Prisma.raw(`"${core.table}"`)}`;
  return new Set(rows.map((r) => r.status));
}
