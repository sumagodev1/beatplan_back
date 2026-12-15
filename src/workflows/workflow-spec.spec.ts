import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKFLOWS } from '../../prisma/seed-workflows.js';
import { VISIT_WORKFLOW } from '../../prisma/seed-catalogue.js';
import { initialStateOf, parseWorkflow, transitionOf, workflowDiff, workflowIssues } from './workflow-spec.js';

const L = (en: string) => ({ en });

describe('workflow definitions', () => {
  it('every seeded default (and the Phase 1 visit workflow) passes the publish checks', () => {
    for (const w of DEFAULT_WORKFLOWS) expect([w.key, workflowIssues(w.definition)]).toEqual([w.key, []]);
    const visit = parseWorkflow(VISIT_WORKFLOW)!;
    expect(workflowIssues(visit)).toEqual([]);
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
    const b = { ...a, states: a.states.slice(0, 3), transitions: a.transitions.slice(0, 2) };
    expect(workflowDiff(a, b)).toEqual({
      statesAdded: [],
      statesRemoved: ['MISSED'],
      transitionsAdded: [],
      transitionsRemoved: ['PLANNED/mark_missed→MISSED'],
    });
  });
});
