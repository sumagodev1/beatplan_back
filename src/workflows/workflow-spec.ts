import { WorkflowDefinition } from '../contracts/bootstrap.js';
import { checkLogic } from '../form-engine/index.js';

export type WorkflowSpec = WorkflowDefinition;
export type WorkflowIssue = { path: string; code: string; params?: Record<string, unknown> };
type Transition = WorkflowSpec['transitions'][number];

/** Stored JSON → definition (Phase 1 rows parse unchanged); invalid → null. */
export function parseWorkflow(v: unknown): WorkflowSpec | null {
  const r = WorkflowDefinition.safeParse(v);
  return r.success ? r.data : null;
}

/** The initial state: the one marked initial, else the first (Phase 1 definitions). */
export function initialStateOf(w: WorkflowSpec): string {
  return (w.states.find((s) => s.initial) ?? w.states[0]!).code;
}

export function transitionOf(w: WorkflowSpec, from: string | null, action: string): Transition | null {
  return w.transitions.find((t) => t.from === from && t.action === action) ?? null;
}

export function transitionsFrom(w: WorkflowSpec, from: string | null): Transition[] {
  return w.transitions.filter((t) => t.from === from);
}

/**
 * Publish-time checks (PHASE6_CONTRACT §4): unique state codes, exactly one initial, transitions between known
 * states, no duplicate (from, action), terminal states without outgoing transitions, every state reachable from the
 * initial one, safe guards. Permission / form / rule references are checked by the caller (they need the database).
 */
export function workflowIssues(w: WorkflowSpec): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const codes = new Set<string>();
  w.states.forEach((s, i) => {
    if (codes.has(s.code)) issues.push({ path: `states.${i}.code`, code: 'DUPLICATE_KEY', params: { key: s.code } });
    codes.add(s.code);
  });
  const initials = w.states.filter((s) => s.initial);
  if (initials.length > 1) issues.push({ path: 'states', code: 'MULTIPLE_INITIAL' });
  const terminal = new Set(w.states.filter((s) => s.terminal).map((s) => s.code));
  const pairs = new Set<string>();
  w.transitions.forEach((t, i) => {
    const p = `transitions.${i}`;
    if (!codes.has(t.from)) issues.push({ path: `${p}.from`, code: 'UNKNOWN_STATE', params: { state: t.from } });
    if (!codes.has(t.to)) issues.push({ path: `${p}.to`, code: 'UNKNOWN_STATE', params: { state: t.to } });
    if (t.rejectTo && !codes.has(t.rejectTo))
      issues.push({ path: `${p}.rejectTo`, code: 'UNKNOWN_STATE', params: { state: t.rejectTo } });
    if (terminal.has(t.from))
      issues.push({ path: `${p}.from`, code: 'TERMINAL_HAS_TRANSITIONS', params: { state: t.from } });
    const pair = `${t.from}/${t.action}`;
    if (pairs.has(pair))
      issues.push({ path: `${p}.action`, code: 'DUPLICATE_TRANSITION', params: { from: t.from, action: t.action } });
    pairs.add(pair);
    if (t.guard !== undefined) {
      for (const g of checkLogic(t.guard, `${p}.guard`)) issues.push(g);
    }
  });
  if (!issues.length) {
    const seen = new Set([initialStateOf(w)]);
    const queue = [...seen];
    while (queue.length) {
      const s = queue.shift()!;
      for (const t of w.transitions) {
        if (t.from !== s) continue;
        for (const n of [t.to, t.rejectTo]) {
          if (n && !seen.has(n)) {
            seen.add(n);
            queue.push(n);
          }
        }
      }
    }
    w.states.forEach((s, i) => {
      if (!seen.has(s.code))
        issues.push({ path: `states.${i}.code`, code: 'UNREACHABLE_STATE', params: { state: s.code } });
    });
  }
  return issues;
}

/** Studio diff between two versions: states / transitions added and removed. */
export function workflowDiff(from: WorkflowSpec | null, to: WorkflowSpec) {
  const sa = new Set(from?.states.map((s) => s.code) ?? []);
  const sb = new Set(to.states.map((s) => s.code));
  const ta = new Set(from?.transitions.map((t) => `${t.from}/${t.action}→${t.to}`) ?? []);
  const tb = new Set(to.transitions.map((t) => `${t.from}/${t.action}→${t.to}`));
  return {
    statesAdded: [...sb].filter((s) => !sa.has(s)),
    statesRemoved: [...sa].filter((s) => !sb.has(s)),
    transitionsAdded: [...tb].filter((t) => !ta.has(t)),
    transitionsRemoved: [...ta].filter((t) => !tb.has(t)),
  };
}
