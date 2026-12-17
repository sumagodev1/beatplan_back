import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKFLOWS } from '../../prisma/seed-workflows.js';
import { VISIT_WORKFLOW } from '../../prisma/seed-catalogue.js';
import {
  initialStateOf,
  orderedEffects,
  parseWorkflow,
  publishedWorkflowView,
  transitionOf,
  workflowDiff,
  workflowIssues,
} from './workflow-spec.js';

const L = (en: string) => ({ en });

describe('workflow definitions', () => {
  it('every seeded default (and the Phase 1 visit workflow) passes the publish checks', () => {
    for (const w of DEFAULT_WORKFLOWS) expect([w.key, workflowIssues(w.definition)]).toEqual([w.key, []]);
    const visit = parseWorkflow(VISIT_WORKFLOW)!;
    // Phase 7: UNPLANNED is an entry state (OPEN, nothing leads to it) — reachable only under the visit rule
    expect(workflowIssues(visit, { openEntryStates: true })).toEqual([]);
    expect(workflowIssues(visit).map((i) => i.params?.state)).toEqual(['UNPLANNED']);
    expect(initialStateOf(visit)).toBe('PLANNED');
    expect(transitionOf(visit, 'PLANNED', 'check_in')?.to).toBe('IN_PROGRESS');
  });

  it('finds structural issues', () => {
    const w = parseWorkflow({
      states: [
        { code: 'A', category: 'OPEN', labels: L('A'), initial: true },
        { code: 'A', category: 'OPEN', labels: L('A2') },
        { code: 'B', category: 'DONE', labels: L('B'), initial: true },
      ],
      transitions: [
        { from: 'A', to: 'B', action: 'go' },
        { from: 'A', to: 'B', action: 'go' },
      ],
    })!;
    expect(workflowIssues(w).map((i) => `${i.path}:${i.code}`)).toEqual([
      'states.1.code:DUPLICATE_KEY',
      'states:MULTIPLE_INITIAL',
      'transitions.1.action:DUPLICATE_TRANSITION',
    ]);
    const unreachable = parseWorkflow({
      states: [
        { code: 'A', category: 'OPEN', labels: L('A') },
        { code: 'B', category: 'OPEN', labels: L('B') },
      ],
      transitions: [],
    })!;
    expect(workflowIssues(unreachable)).toEqual([
      { path: 'states.1.code', code: 'UNREACHABLE_STATE', params: { state: 'B' } },
    ]);
    expect(parseWorkflow({ states: [] })).toBeNull();
  });

  it('diff lists added / removed states and transitions', () => {
    const a = parseWorkflow(VISIT_WORKFLOW)!;
    const b = {
      ...a,
      states: a.states.filter((x) => x.code !== 'MISSED'),
      transitions: a.transitions.filter((t) => t.to !== 'MISSED'),
    };
    expect(workflowDiff(a, b)).toEqual({
      statesAdded: [],
      statesRemoved: ['MISSED'],
      transitionsAdded: [],
      transitionsRemoved: ['PLANNED/mark_missed→MISSED'],
    });
  });
});

describe('state actions and the record-facing workflow view (§11.9, §11.10.1)', () => {
  const fx = (hours: number) => ({ type: 'startSla', config: { hours } });
  const spec = parseWorkflow({
    states: [
      { code: 'NEW', category: 'OPEN', labels: L('New'), initial: true, onExit: [fx(1)] },
      { code: 'WORK', category: 'IN_PROGRESS', labels: L('Work'), color: '#112233', onEnter: [fx(2)] },
      { code: 'DONE', category: 'DONE', labels: L('Done'), terminal: true },
    ],
    transitions: [
      { from: 'NEW', to: 'WORK', action: 'start', labels: L('Start'), sideEffects: [fx(3)] },
      { from: 'WORK', to: 'DONE', action: 'finish' },
    ],
  })!;

  it('orderedEffects: from.onExit → transition side effects → to.onEnter', () => {
    const t = spec.transitions[0]!;
    expect(orderedEffects(spec, 'NEW', 'WORK', t, true).map((e) => `${e.trigger}:${e.state}`)).toEqual([
      'EXIT:NEW',
      'TRANSITION:null',
      'ENTER:WORK',
    ]);
  });

  it('orderedEffects: no state change → no entry / exit; not applied (rejected to rejectTo) → no transition effects', () => {
    const t = spec.transitions[0]!;
    expect(orderedEffects(spec, 'NEW', 'NEW', t, true).map((e) => e.trigger)).toEqual(['TRANSITION']);
    expect(orderedEffects(spec, 'NEW', 'WORK', t, false).map((e) => e.trigger)).toEqual(['EXIT', 'ENTER']);
    expect(orderedEffects(spec, null, 'WORK', t, false).map((e) => e.trigger)).toEqual(['ENTER']);
  });

  it('publishedWorkflowView: current states first, retired states of older versions, no guards / permissions', () => {
    const old = {
      states: [
        { code: 'NEW', category: 'OPEN', labels: L('Old new'), initial: true },
        { code: 'PARKED', category: 'CANCELLED', labels: L('Parked') },
      ],
      transitions: [{ from: 'NEW', to: 'PARKED', action: 'park' }],
    };
    const v = publishedWorkflowView('asset_flow', [
      { version: 2, isPublished: true, definition: spec },
      { version: 1, isPublished: false, definition: old },
      { version: 3, isPublished: false, definition: { broken: true } },
    ])!;
    expect(v.key).toBe('asset_flow');
    expect(v.version).toBe(2);
    expect(v.states.map((s) => `${s.code}:${s.labels.en}:${s.retired}`)).toEqual([
      'NEW:New:false',
      'WORK:Work:false',
      'DONE:Done:false',
      'PARKED:Parked:true',
    ]);
    expect(v.states[0]).toMatchObject({ initial: true, terminal: false, color: null, category: 'OPEN' });
    expect(v.states[1]!.color).toBe('#112233');
    expect(v.states[2]!.terminal).toBe(true);
    expect(v.transitions).toEqual([
      { action: 'start', from: 'NEW', to: 'WORK', labels: { en: 'Start' } },
      { action: 'finish', from: 'WORK', to: 'DONE', labels: {} },
    ]);
    expect(JSON.stringify(v)).not.toMatch(/sideEffects|onEnter|permissions|guard/);
  });

  it('publishedWorkflowView: nothing published → null', () => {
    expect(publishedWorkflowView('x', [{ version: 1, isPublished: false, definition: spec }])).toBeNull();
    expect(publishedWorkflowView('x', [])).toBeNull();
  });
});
