import { compareGrants, grantFor, grantOf, subtreeOf, visibleUsers, wouldCycle } from './scope.js';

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
  it('max depth (CR-002): 1 = direct reports only, 2 = two levels; null = whole subtree', () => {
    expect([...subtreeOf(tree, 'a', 1)].sort()).toEqual(['a', 'b', 'e']);
    expect([...subtreeOf(tree, 'a', 2)].sort()).toEqual(['a', 'b', 'c', 'e']);
    expect([...visibleUsers('REPORTING_SUBTREE', 'a', tree, 1)!].sort()).toEqual(['a', 'b', 'e']);
    expect(grantOf('ORG', 1).maxDepth).toBeNull(); // depth only on subtree scopes
    expect(grantOf('OWN', 3).maxDepth).toBeNull();
  });
  it('grant order: breadth first, then depth (unlimited beats any depth)', () => {
    expect(compareGrants(grantOf('ORG', null), grantOf('REPORTING_SUBTREE', null))).toBeGreaterThan(0);
    expect(compareGrants(grantOf('REPORTING_SUBTREE', 1), grantOf('REPORTING_SUBTREE', null))).toBeLessThan(0);
    expect(compareGrants(grantOf('REPORTING_SUBTREE', 2), grantOf('REPORTING_SUBTREE', 1))).toBeGreaterThan(0);
    expect(compareGrants(grantOf('OWN', null), grantOf('OWN', null))).toBe(0);
  });
  it('per permission (CR-006): all-of = narrowest, any-of = broadest held, unknown → OWN', () => {
    const m = new Map([
      ['report.export.run', grantOf('ORG', null)],
      ['employee.record.edit', grantOf('REPORTING_SUBTREE', null)],
    ]);
    expect(grantFor(m, ['employee.record.edit']).scope).toBe('REPORTING_SUBTREE');
    expect(grantFor(m, ['employee.record.edit', 'report.export.run']).scope).toBe('REPORTING_SUBTREE');
    expect(grantFor(m, ['employee.record.edit', 'report.export.run'], 'any').scope).toBe('ORG');
    expect(grantFor(m, ['employee.record.edit', 'x.y.z']).scope).toBe('OWN');
    expect(grantFor(m, ['x.y.z'], 'any').scope).toBe('OWN');
    expect(grantFor(undefined, ['report.export.run']).scope).toBe('OWN');
  });
});
