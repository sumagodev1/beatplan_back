import { compareGrants, escalation, grantOf, grantsFor, grantWithin, intersectGrants, OWN_GRANT } from './scope.js';

describe('scope grants', () => {
  it('depth only on subtree scopes (CR-002)', () => {
    expect(grantOf('REPORTING_SUBTREE', 1).maxDepth).toBe(1);
    expect(grantOf('ORG', 1).maxDepth).toBeNull();
    expect(grantOf('OWN', 3).maxDepth).toBeNull();
  });
  it('inside: ORG contains all, OWN is in all, a depth in a larger one, never one tree in the other', () => {
    const all = [
      OWN_GRANT,
      grantOf('REPORTING_SUBTREE', 1),
      grantOf('REPORTING_SUBTREE', null),
      grantOf('TERRITORY_SUBTREE', 1),
      grantOf('TERRITORY_SUBTREE', null),
      grantOf('ORG', null),
    ];
    // row: wanted, column: own
    expect(all.map((w) => all.map((own) => (grantWithin(w, own) ? 1 : 0)).join(''))).toEqual([
      '111111',
      '011001',
      '001001',
      '000111',
      '000011',
      '000001',
    ]);
    expect(escalation('a.b.c', all[1]!, all[4]!).why).toBe(
      'for a.b.c it covers the people of a reporting line, 1 level(s) deep; yours covers the people and customers of a territory, and neither contains the other',
    );
  });

  it('grant order: breadth first, then depth (unlimited beats any depth)', () => {
    expect(compareGrants(grantOf('ORG', null), grantOf('REPORTING_SUBTREE', null))).toBeGreaterThan(0);
    expect(compareGrants(grantOf('REPORTING_SUBTREE', 1), grantOf('REPORTING_SUBTREE', null))).toBeLessThan(0);
    expect(compareGrants(grantOf('REPORTING_SUBTREE', 2), grantOf('REPORTING_SUBTREE', 1))).toBeGreaterThan(0);
    expect(compareGrants(grantOf('OWN', null), grantOf('OWN', null))).toBe(0);
  });
  it('per permission (CR-006): all-of = every scope, any-of = broadest held, unknown → OWN', () => {
    const m = new Map([
      ['report.export.run', grantOf('ORG', null)],
      ['employee.record.edit', grantOf('REPORTING_SUBTREE', null)],
    ]);
    const of = (keys: string[], mode?: 'all' | 'any') => grantsFor(m, keys, mode).map((g) => g.scope);
    expect(of(['employee.record.edit'])).toEqual(['REPORTING_SUBTREE']);
    expect(of(['employee.record.edit', 'report.export.run'])).toEqual(['REPORTING_SUBTREE']);
    expect(of(['employee.record.edit', 'report.export.run'], 'any')).toEqual(['ORG']);
    expect(of(['employee.record.edit', 'x.y.z'])).toEqual(['OWN']);
    expect(of(['x.y.z'], 'any')).toEqual(['OWN']);
    expect(of([])).toEqual(['OWN']);
    expect(grantsFor(undefined, ['report.export.run'])).toEqual([OWN_GRANT]);
  });
  it('intersection: only a grant another one implies is dropped; reporting line and territory both stay', () => {
    const [own, org] = [grantOf('OWN', null), grantOf('ORG', null)];
    const line = (d: number | null) => grantOf('REPORTING_SUBTREE', d);
    const area = (d: number | null) => grantOf('TERRITORY_SUBTREE', d);
    expect(intersectGrants([])).toEqual([OWN_GRANT]);
    expect(intersectGrants([org, org])).toEqual([org]);
    expect(intersectGrants([area(null), line(null)])).toEqual([line(null), area(null)]);
    expect(intersectGrants([org, area(2), line(null), line(1), area(null)])).toEqual([line(1), area(2)]);
    expect(intersectGrants([area(null), own, line(1), org])).toEqual([own]);
  });
});
