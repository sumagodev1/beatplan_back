import { describe, expect, it } from 'vitest';
import { ReportRunFilters } from '../../contracts/insights.js';
import { PICKER_OF } from '../reports/report-access.js';
import { STANDARD_IDS } from './views.service.js';

const UUID = '0b5c6a2e-1d3f-4a5b-8c7d-9e0f1a2b3c4d';

describe('shared standard views: every id filter is checked (§5.4, P11-B192)', () => {
  it('the id filters of a stored standard view are all common filters of the reports', () => {
    expect([...STANDARD_IDS].sort()).toEqual(Object.keys(PICKER_OF).sort());
  });

  it('every filter of a standard report that takes an id is among them', () => {
    const ids = Object.entries(ReportRunFilters.shape)
      .filter(([, schema]) => schema.safeParse(UUID).success && !schema.safeParse('not-an-id').success)
      .map(([k]) => k);
    expect(ids.length).toBeGreaterThanOrEqual(6);
    for (const k of ids) expect(STANDARD_IDS, k).toContain(k);
  });
});
