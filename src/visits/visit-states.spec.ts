import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import { visitTransition } from './visit-states.js';

const labels = { en: 'x' };
const def = (states: [string, string][], transitions: [string, string, string, object?][]): WorkflowDefinition =>
  ({
    states: states.map(([code, category]) => ({ code, category, labels })),
    transitions: transitions.map(([from, action, to, more]) => ({ from, action, to, ...more })),
  }) as WorkflowDefinition;

const newest = {
  version: 9,
  definition: def(
    [
      ['PLANNED', 'OPEN'],
      ['UNPLANNED', 'OPEN'],
      ['ACTIVE', 'IN_PROGRESS'],
      ['DONE', 'DONE'],
      ['OFF', 'CANCELLED'],
    ],
    [
      ['PLANNED', 'check_in', 'ACTIVE', { labels }],
      ['UNPLANNED', 'check_in', 'ACTIVE'],
      ['ACTIVE', 'complete', 'DONE', { reasonRequired: true }],
      ['PLANNED', 'cancel', 'OFF'],
      ['UNPLANNED', 'cancel', 'OFF', { reasonRequired: true }],
    ],
  ),
};
const own = (states: [string, string][], transitions: [string, string, string, object?][]) => ({
  own: { version: 3, definition: def(states, transitions) },
  newest,
});
const pick = (x: ReturnType<typeof visitTransition>) => x && [x.version, x.transition.from, x.transition.to];

describe('the transition of an action on a visit under an older workflow version', () => {
  it('the own version decides, with its own state and evidence', () => {
    const w = own([['ACTIVE', 'IN_PROGRESS']], [['ACTIVE', 'complete', 'FINISHED']]);
    const t = visitTransition(w, 'ACTIVE', 'complete')!;
    expect(pick(t)).toEqual([3, 'ACTIVE', 'FINISHED']);
    expect(t.transition.reasonRequired).toBeUndefined();
  });
  it('no such action in it: the newest one, from the same state', () => {
    const w = own([['PLANNED', 'OPEN']], [['PLANNED', 'start', 'ACTIVE']]);
    expect(pick(visitTransition(w, 'PLANNED', 'check_in'))).toEqual([9, 'PLANNED', 'ACTIVE']);
    expect(pick(visitTransition(w, 'PLANNED', 'start'))).toEqual([3, 'PLANNED', 'ACTIVE']);
  });
  it('a state the newest one does not have: only when every candidate does the same', () => {
    const w = own([['WAITING', 'OPEN']], []);
    expect(pick(visitTransition(w, 'WAITING', 'check_in'))).toEqual([9, 'PLANNED', 'ACTIVE']);
    expect(visitTransition(w, 'WAITING', 'cancel')).toBeNull();
    expect(visitTransition(w, 'WAITING', 'complete')).toBeNull();
  });
  it('the same code with another meaning is no match', () => {
    const w = own([['PLANNED', 'CANCELLED']], []);
    expect(visitTransition(w, 'PLANNED', 'check_in')).toBeNull();
  });
  it('a state no version of the visit explains: only the same code in the newest one', () => {
    expect(pick(visitTransition(own([], []), 'ACTIVE', 'complete'))).toEqual([9, 'ACTIVE', 'DONE']);
    expect(visitTransition(own([], []), 'WAITING', 'check_in')).toBeNull();
  });
  it('the newest version itself: as before', () => {
    const w = { own: newest, newest };
    expect(pick(visitTransition(w, 'PLANNED', 'check_in'))).toEqual([9, 'PLANNED', 'ACTIVE']);
    expect(visitTransition(w, 'PLANNED', 'complete')).toBeNull();
  });
});
