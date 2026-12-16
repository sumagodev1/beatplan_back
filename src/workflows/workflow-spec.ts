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
export function workflowIssues(w: WorkflowSpec, opts: { openEntryStates?: boolean } = {}): WorkflowIssue[] {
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
    // Visit workflow (Phase 7): OPEN states no transition leads to are entry states too (e.g. UNPLANNED)
    const targets = new Set(w.transitions.map((t) => t.to));
    const entries = opts.openEntryStates
      ? w.states.filter((s) => s.category === 'OPEN' && !targets.has(s.code)).map((s) => s.code)
      : [];
    const seen = new Set([initialStateOf(w), ...entries]);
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

/** PHASE6_CONTRACT §11.10.1 — the record-facing view of a workflow (no guards, permissions or side effects). */
export type PublishedWorkflowView = {
  key: string;
  version: number;
  states: {
    code: string;
    labels: Record<string, string>;
    category: string;
    color: string | null;
    initial: boolean;
    terminal: boolean;
    /** Only in an older version (records still on that version may sit in it) */
    retired: boolean;
  }[];
  transitions: { action: string; from: string; to: string; labels: Record<string, string> }[];
};

/**
 * Published version first (its states in studio order), then states that exist only in older versions (newest
 * version wins for labels), so every state code a record can carry has a label. No published version → null.
 */
export function publishedWorkflowView(
  key: string,
  rows: readonly { version: number; isPublished: boolean; definition: unknown }[],
): PublishedWorkflowView | null {
  const current = rows.find((r) => r.isPublished);
  const spec = current ? parseWorkflow(current.definition) : null;
  if (!current || !spec) return null;
  const init = initialStateOf(spec);
  const lbl = (v: unknown) => (v && typeof v === 'object' ? { ...(v as Record<string, string>) } : {});
  const states: PublishedWorkflowView['states'] = spec.states.map((s) => ({
    code: s.code,
    labels: lbl(s.labels),
    category: s.category,
    color: s.color ?? null,
    initial: s.code === init,
    terminal: !!s.terminal,
    retired: false,
  }));
  const seen = new Set(states.map((s) => s.code));
  for (const r of [...rows].filter((x) => x !== current).sort((a, b) => b.version - a.version)) {
    const old = parseWorkflow(r.definition);
    for (const s of old?.states ?? []) {
      if (seen.has(s.code)) continue;
      seen.add(s.code);
      states.push({
        code: s.code,
        labels: lbl(s.labels),
        category: s.category,
        color: s.color ?? null,
        initial: false,
        terminal: !!s.terminal,
        retired: true,
      });
    }
  }
  return {
    key,
    version: current.version,
    states,
    transitions: spec.transitions.map((t) => ({ action: t.action, from: t.from, to: t.to, labels: lbl(t.labels) })),
  };
}

/**
 * State-action ordering (S01-528, §11.9): from.onExit → transition.sideEffects → to.onEnter. Entry / exit actions run
 * only when the state really changes (a reject that stays in `from` runs none); transition effects only when the
 * transition was applied (not on an approval rejection to `rejectTo`).
 */
export function orderedEffects(
  spec: WorkflowSpec,
  from: string | null,
  to: string,
  t: Pick<Transition, 'sideEffects'>,
  applied: boolean,
): { trigger: 'EXIT' | 'TRANSITION' | 'ENTER'; state: string | null; raw: unknown }[] {
  const moved = to !== from;
  const stateOf = (code: string | null) => (code ? spec.states.find((x) => x.code === code) : undefined);
  return [
    ...(moved ? (stateOf(from)?.onExit ?? []).map((raw) => ({ trigger: 'EXIT' as const, state: from, raw })) : []),
    ...(applied ? (t.sideEffects ?? []).map((raw) => ({ trigger: 'TRANSITION' as const, state: null, raw })) : []),
    ...(moved ? (stateOf(to)?.onEnter ?? []).map((raw) => ({ trigger: 'ENTER' as const, state: to, raw })) : []),
  ];
}
