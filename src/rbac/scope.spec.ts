import { compareGrants, grantFor, grantOf } from './scope.js';

describe('scope grants', () => {
  it('depth only on subtree scopes (CR-002)', () => {
    expect(grantOf('REPORTING_SUBTREE', 1).maxDepth).toBe(1);
    expect(grantOf('ORG', 1).maxDepth).toBeNull();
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
