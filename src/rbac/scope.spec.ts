import { subtreeOf, visibleUsers, wouldCycle } from './scope.js';

// a ← b ← c ← d ; a ← e ; f (top, separate)
const tree = new Map<string, string | null>([
  ['a', null],
  ['b', 'a'],
  ['c', 'b'],
  ['d', 'c'],
  ['e', 'a'],
  ['f', null],
]);

describe('scope resolver (interim reports_to)', () => {
  it('subtree is the root plus every transitive report', () => {
    expect([...subtreeOf(tree, 'a')].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect([...subtreeOf(tree, 'c')].sort()).toEqual(['c', 'd']);
    expect([...subtreeOf(tree, 'f')]).toEqual(['f']);
    expect([...subtreeOf(tree, 'unknown')]).toEqual(['unknown']);
  });
  it('OWN = actor, ORG = everyone (null), REPORTING / TERRITORY = subtree', () => {
    expect([...visibleUsers('OWN', 'b', tree)!]).toEqual(['b']);
    expect(visibleUsers('ORG', 'b', tree)).toBeNull();
    expect([...visibleUsers('REPORTING_SUBTREE', 'b', tree)!].sort()).toEqual(['b', 'c', 'd']);
    expect([...visibleUsers('TERRITORY_SUBTREE', 'b', tree)!].sort()).toEqual(['b', 'c', 'd']);
  });
  it('cycles are detected (self, direct, transitive); a sideways move is fine', () => {
    expect(wouldCycle(tree, 'b', 'b')).toBe(true);
    expect(wouldCycle(tree, 'b', 'c')).toBe(true);
    expect(wouldCycle(tree, 'a', 'd')).toBe(true);
    expect(wouldCycle(tree, 'c', 'e')).toBe(false);
    expect(wouldCycle(tree, 'f', 'a')).toBe(false);
  });
  it('a corrupt cyclic graph never loops forever', () => {
    const bad = new Map<string, string | null>([
      ['x', 'y'],
      ['y', 'x'],
    ]);
    expect([...subtreeOf(bad, 'x')].sort()).toEqual(['x', 'y']);
  });
});
