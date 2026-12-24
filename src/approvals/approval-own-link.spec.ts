import { describe, expect, it } from 'vitest';
import { approvalOwnLink, approvalPeriod } from './approval-own-link.js';

describe('approvalOwnLink (simulator part 2 N3): the requester opens their own item', () => {
  const R = 'req-1';
  it.each([
    ['leave_request', {}, { route: 'leave', params: { id: 'rec', requestId: R } }],
    ['expense_claim', {}, { route: 'expenses', params: { id: 'rec', requestId: R } }],
    [
      'attendance_correction',
      { date: '2026-12-29' },
      { route: 'attendance', params: { date: '2026-12-29', requestId: R } },
    ],
    [
      'plan',
      { periodStart: '2026-12-28' },
      { route: 'plans', params: { id: 'rec', date: '2026-12-28', requestId: R } },
    ],
    [
      'plan_change',
      { planId: 'p1', periodStart: '2026-12-28' },
      { route: 'plans', params: { id: 'p1', date: '2026-12-28', requestId: R } },
    ],
    ['visit', {}, { route: 'visit', params: { id: 'rec', requestId: R } }],
    ['task', {}, { route: 'tasks', params: { id: 'rec', requestId: R } }],
    ['carry_forward', {}, { route: 'exceptions', params: { id: 'rec', requestId: R } }],
    ['target', {}, { route: 'targets', params: { requestId: R } }],
    ['customer_verification', {}, { route: 'customer', params: { id: 'rec', requestId: R } }],
    ['asset_check', {}, { route: 'record', params: { entityKey: 'asset_check', id: 'rec', requestId: R } }],
  ])('%s', (key, data, link) => {
    expect(approvalOwnLink(key, 'rec', R, data)).toEqual(link);
  });

  it('a missing day is left out, never an empty param', () => {
    expect(approvalOwnLink('attendance_correction', 'rec', R, {})).toEqual({
      route: 'attendance',
      params: { requestId: R },
    });
  });

  it('period: leave / plan / single day; none without a day', () => {
    expect(approvalPeriod({ fromDate: '2026-12-29', toDate: '2026-12-31' })).toEqual({
      from: '2026-12-29',
      to: '2026-12-31',
    });
    expect(approvalPeriod({ periodStart: '2026-12-28', periodEnd: '2027-01-03' })).toEqual({
      from: '2026-12-28',
      to: '2027-01-03',
    });
    expect(approvalPeriod({ date: '2026-12-29' })).toEqual({ from: '2026-12-29', to: '2026-12-29' });
    expect(approvalPeriod({ number: 'CL-1' })).toBeNull();
  });
});
