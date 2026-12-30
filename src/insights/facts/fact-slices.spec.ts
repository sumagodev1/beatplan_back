import { FACT_WRITE_SLICE, slices } from './facts.service.js';

describe('slices of person-days (P11-B112)', () => {
  const DAYS = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10'];
  /** n people × the seven days of a week, person by person (as the closure and the preview build them) */
  const week = (n: number) => ({
    userIds: Array.from({ length: n }, (_, i) => DAYS.map(() => `u${i}`)).flat(),
    days: Array.from({ length: n }, () => DAYS).flat(),
  });

  it('keeps every pair once, each slice at most the size, the days of a person never cut into two slices', () => {
    const all = week(200); // 1 400 person-days
    const parts = [...slices(all, 500)];
    // 71 people (497 days) fit into a slice, never 71 and a part of the 72nd
    expect(parts.map((p) => p.userIds.length)).toEqual([497, 497, 406]);
    expect(parts.flatMap((p) => p.userIds)).toEqual(all.userIds);
    expect(parts.flatMap((p) => p.days)).toEqual(all.days);
    const seen = parts.map((p) => new Set(p.userIds));
    for (let i = 0; i < seen.length; i++)
      for (let j = i + 1; j < seen.length; j++) expect([...seen[i]!].some((u) => seen[j]!.has(u))).toBe(false);
  });

  it('pairs in any order (marks of the job): grouped person by person, each pair once', () => {
    const userIds = ['a', 'b', 'a', 'c', 'b', 'a'];
    const days = ['2027-01-04', '2027-01-04', '2027-01-05', '2027-01-04', '2027-01-05', '2027-01-06'];
    const parts = [...slices({ userIds, days }, 3)];
    expect(parts).toEqual([
      { userIds: ['a', 'a', 'a'], days: ['2027-01-04', '2027-01-05', '2027-01-06'] },
      { userIds: ['b', 'b', 'c'], days: ['2027-01-04', '2027-01-05', '2027-01-04'] },
    ]);
  });

  it('a person with more days than the size is a slice alone; one slice when small enough, none when empty', () => {
    const one = { userIds: Array.from({ length: 9 }, () => 'a'), days: Array.from({ length: 9 }, (_, i) => `d${i}`) };
    expect([...slices({ userIds: ['b', ...one.userIds], days: ['x', ...one.days] }, 4)].map((p) => p.userIds)).toEqual([
      ['b'],
      one.userIds,
    ]);
    expect([...slices(week(71), 500)]).toHaveLength(1);
    expect([...slices(week(0), 500)]).toHaveLength(0);
    expect(FACT_WRITE_SLICE).toBe(500);
  });
});
