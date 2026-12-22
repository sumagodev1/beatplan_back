import { describe, expect, it } from 'vitest';
import { coreWorkflowIssues } from './core-workflows.js';
import type { WorkflowSpec } from './workflow-spec.js';

const st = (code: string, category: string, extra = {}) => ({ code, category, labels: { en: code }, ...extra });
const tr = (from: string, action: string, to: string, extra = {}) => ({
  from,
  action,
  to,
  labels: { en: action },
  ...extra,
});
const LEAVE = {
  states: [st('PENDING', 'OPEN', { initial: true }), st('APPROVED', 'DONE'), st('REJECTED', 'CANCELLED')],
  transitions: [tr('PENDING', 'approve', 'APPROVED'), tr('PENDING', 'reject', 'REJECTED')],
} as unknown as WorkflowSpec;

describe('core workflows (review M12 / M13)', () => {
  it('frozen keys: labels / colours / permissions may change, structure may not', () => {
    const relabel = {
      states: LEAVE.states.map((s) => ({ ...s, labels: { en: `${s.code}!` }, color: '#000000' })),
      transitions: LEAVE.transitions.map((t) => ({ ...t, permissions: ['leave.request.approve'] })),
    } as unknown as WorkflowSpec;
    expect(coreWorkflowIssues('leave_request', relabel, LEAVE, new Set())).toEqual([]);
    const renamed = {
      states: [...LEAVE.states.slice(0, 2), st('DECLINED', 'CANCELLED')],
      transitions: [LEAVE.transitions[0], tr('PENDING', 'reject', 'DECLINED')],
    } as unknown as WorkflowSpec;
    expect(coreWorkflowIssues('attendance_correction', renamed, LEAVE, new Set()).map((i) => i.code)).toEqual([
      'STRUCTURE_LOCKED',
      'STRUCTURE_LOCKED',
    ]);
  });

  it('required actions and states in use', () => {
    const claim = {
      states: [st('DRAFT', 'OPEN', { initial: true }), st('SUBMITTED', 'IN_PROGRESS'), st('APPROVED', 'DONE')],
      transitions: [tr('DRAFT', 'submit', 'SUBMITTED'), tr('SUBMITTED', 'approve', 'APPROVED')],
    } as unknown as WorkflowSpec;
    const issues = coreWorkflowIssues('expense_claim', claim, null, new Set(['DRAFT', 'RETURNED']));
    expect(issues).toEqual([
      { path: 'transitions', code: 'REQUIRED_ACTION', params: { action: 'withdraw' } },
      { path: 'transitions', code: 'REQUIRED_ACTION', params: { action: 'reject' } },
      { path: 'transitions', code: 'REQUIRED_ACTION', params: { action: 'mark_paid' } },
      { path: 'states', code: 'STATE_IN_USE', params: { state: 'RETURNED' } },
    ]);
    expect(coreWorkflowIssues('task', claim, null, new Set(['CLOSED'])).map((i) => i.code)).toEqual(['STATE_IN_USE']);
    expect(coreWorkflowIssues('work_order', claim, null, new Set(['X']))).toEqual([]);
  });
});
