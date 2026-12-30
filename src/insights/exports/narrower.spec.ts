import type { DataScope } from '../../generated/prisma/client.js';
import { grantOf, intersectGrants } from '../../rbac/scope.js';
import type { Visible } from '../../rbac/scope.service.js';
import { narrowerLine, narrowerThan } from './narrower.js';

const open = (...scopes: [DataScope, number?][]): Visible => ({
  actorId: 'a',
  grants: intersectGrants(scopes.map(([s, d]) => grantOf(s, d ?? null))),
});

describe('narrowerThan (P11-C84): by scopes, never by rows', () => {
  it('equal scopes, also when a wider export key changes nothing', () => {
    expect(narrowerThan([open(['ORG'])], [open(['ORG'], ['ORG'])])).toBe(false);
    expect(narrowerThan([open(['REPORTING_SUBTREE'])], [open(['REPORTING_SUBTREE'], ['ORG'])])).toBe(false);
    expect(
      narrowerThan([open(['TERRITORY_SUBTREE', 2])], [open(['TERRITORY_SUBTREE', 2], ['TERRITORY_SUBTREE'])]),
    ).toBe(false);
  });

  it('a smaller scope, a smaller depth, or a second tree is narrower', () => {
    expect(narrowerThan([open(['ORG'])], [open(['ORG'], ['REPORTING_SUBTREE'])])).toBe(true);
    expect(narrowerThan([open(['REPORTING_SUBTREE'])], [open(['REPORTING_SUBTREE'], ['REPORTING_SUBTREE', 1])])).toBe(
      true,
    );
    expect(narrowerThan([open(['REPORTING_SUBTREE'])], [open(['REPORTING_SUBTREE'], ['TERRITORY_SUBTREE'])])).toBe(
      true,
    );
    expect(narrowerThan([open(['ORG'])], [open(['OWN'])])).toBe(true);
  });

  it('several openings: compared as a set, in any order', () => {
    const [a, b] = [open(['REPORTING_SUBTREE']), open(['TERRITORY_SUBTREE'])];
    expect(narrowerThan([a, b], [b, a, b])).toBe(false);
    expect(narrowerThan([a, b], [a])).toBe(true);
  });

  it('the line in each language, English otherwise', () => {
    expect(narrowerLine('en').label).toBe('Records');
    expect(narrowerLine('hi').label).toBe('रिकॉर्ड');
    expect(narrowerLine('mr').label).toBe('नोंदी');
    expect(narrowerLine('xx')).toEqual(narrowerLine('en'));
  });
});
