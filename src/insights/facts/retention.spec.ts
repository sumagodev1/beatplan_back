import { describe, expect, it } from 'vitest';
import { firstWhole, gpsKpiCodes, monthsBefore } from './retention.js';

const sum = (m: string) => ({ formula: { kind: 'SUM', numerator: { [m]: 1 }, scale: 1 } });
const ratio = (n: string, d: string) => ({
  formula: { kind: 'RATIO', numerator: { [n]: 1 }, denominator: { [d]: 1 }, scale: 100 },
});
const score = (c: Record<string, number>) => ({ formula: { kind: 'COMPOSITE', components: c, scale: 1 } });

describe('GPS KPI codes for kpi_snapshots (§2.7 v2.5)', () => {
  it('directly, in a score, in any version; nothing else', () => {
    expect(
      gpsKpiCodes([
        { code: 'distance_travelled', definition: sum('distance_km') },
        { code: 'tracking_compliance_pct', definition: ratio('tracked_minutes', 'expected_minutes') },
        { code: 'completed', definition: sum('completed_visits') },
        { code: 'score_gps', definition: score({ completed: 50, tracking_compliance_pct: 50 }) },
        { code: 'score_plain', definition: score({ completed: 100 }) },
        // an old version used a GPS measure, the current one does not
        { code: 'changed', definition: sum('completed_visits') },
        { code: 'changed', definition: ratio('distance_km', 'completed_visits') },
        // no formula that can be calculated
        { code: 'broken', definition: { formula: { kind: 'SUM', numerator: { nope: 1 }, scale: 1 } } },
        { code: 'empty', definition: {} },
      ]),
    ).toEqual(['changed', 'distance_travelled', 'score_gps', 'tracking_compliance_pct']);
  });

  it('months before a day', () => {
    expect(monthsBefore('2026-12-29', 13)).toBe('2025-11-29');
    expect(monthsBefore('2026-12-01', -1)).toBe('2027-01-01');
    // end of a month: the last day of the shorter month, as PostgreSQL's date − interval (P11-C62 review)
    expect(['2027-03-29', '2027-03-30', '2027-03-31'].map((d) => monthsBefore(d, 13))).toEqual([
      '2026-02-28',
      '2026-02-28',
      '2026-02-28',
    ]);
    // a leap year: 29 February exists
    expect(['2029-03-29', '2029-03-30', '2029-03-31'].map((d) => monthsBefore(d, 13))).toEqual([
      '2028-02-29',
      '2028-02-29',
      '2028-02-29',
    ]);
    expect(monthsBefore('2027-03-28', 13)).toBe('2026-02-28');
  });
});

describe('the first month that is still whole (P11-C62)', () => {
  it('is the month of the cut only when the cut is its first day', () => {
    expect(['2026-11-01', '2026-11-02', '2026-11-30', '2026-12-31'].map(firstWhole)).toEqual([
      '2026-11-01',
      '2026-12-01',
      '2026-12-01',
      '2027-01-01',
    ]);
  });
});
