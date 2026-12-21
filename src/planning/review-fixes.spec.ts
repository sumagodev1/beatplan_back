import { describe, expect, it } from 'vitest';
import { crossesWeek } from './exceptions.service.js';
import { placeCandidates, placeCarried, type Candidate } from './generation-rules.js';
import { pathToDone } from './week-closure.service.js';

const c = (customerId: string, date: string, rank = 0, sequence = 1): Candidate => ({
  customerId,
  date,
  rank,
  sequence,
  source: 'CARRIED_FORWARD',
  beatId: null,
});
const week = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08'];

describe('Phase 8 review fixes — pure rules', () => {
  it('H1 placeCarried: past dates roll to start, non-working days to the next working day, never skipped', () => {
    const load = new Map<string, number>();
    const seen = new Set<string>();
    const opts = { start: '2027-01-04', workingDays: week, maxPerDay: 1, allowDuplicates: false, load, seen };
    // an old (weeks back) input lands on the first working day — no lower date bound
    expect(placeCarried(c('A', '2026-11-02'), opts)).toMatchObject({
      date: '2027-01-04',
      warnings: [{ reason: 'MOVED', fromDate: '2026-11-02' }],
    });
    // Saturday → nothing later in the window → null (keeps waiting, not lost)
    expect(placeCarried(c('B', '2027-01-09'), opts)).toBeNull();
    // day full → next day with room
    expect(placeCarried(c('C', '2027-01-04'), opts)!.date).toBe('2027-01-05');
  });

  it('H1 placeCarried: every day full → first working day ≥ date with OVER_CAPACITY (still placed)', () => {
    const load = new Map(week.map((d) => [d, 5]));
    const r = placeCarried(c('A', '2027-01-06'), {
      start: '2027-01-04',
      workingDays: week,
      maxPerDay: 5,
      allowDuplicates: false,
      load,
      seen: new Set(),
    });
    expect(r).toMatchObject({ date: '2027-01-06', warnings: [{ reason: 'OVER_CAPACITY' }] });
  });

  it('H1 placeCandidates: carried work first, generated work skipped on capacity; nothing carried skipped', () => {
    const r = placeCandidates([c('G1', '2027-01-04', 2), c('K1', '2026-12-28', 0), c('K2', '2027-01-02', 0)], {
      workingDays: new Set(week),
      maxPerDay: 1,
      allowDuplicates: false,
      existing: [],
      start: '2027-01-04',
    });
    expect(r.placed.filter((p) => p.rank === 0).map((p) => p.date)).toEqual(['2027-01-04', '2027-01-05']);
    expect(r.skipped).toEqual([{ customerId: 'G1', date: '2027-01-04', reason: 'CAPACITY' }]);
    expect(r.waiting).toHaveLength(0);
  });

  it('M5 pathToDone: shortest path to a DONE state, null when unreachable', () => {
    const t = [
      { from: 'SUBMITTED', to: 'APPROVED', action: 'approve' },
      { from: 'APPROVED', to: 'IN_PROGRESS', action: 'start' },
      { from: 'IN_PROGRESS', to: 'COMPLETED', action: 'complete' },
      { from: 'APPROVED', to: 'COMPLETED', action: 'close' },
    ];
    expect(pathToDone(t, 'APPROVED', new Set(['COMPLETED']))!.map((x) => x.action)).toEqual(['close']);
    expect(pathToDone(t, 'SUBMITTED', new Set(['COMPLETED']))!.map((x) => x.action)).toEqual(['approve', 'close']);
    expect(pathToDone(t, 'DRAFT', new Set(['COMPLETED']))).toBeNull();
  });

  it('SEC8-M6 crossesWeek: honours the organization week start', () => {
    // Monday start (1): Fri 8 → Mon 11 crosses; Mon → Fri does not
    expect(crossesWeek('2027-01-08', '2027-01-11', 1)).toBe(true);
    expect(crossesWeek('2027-01-04', '2027-01-08', 1)).toBe(false);
    // Sunday start (0): Sat 9 → Sun 10 crosses
    expect(crossesWeek('2027-01-09', '2027-01-10', 0)).toBe(true);
  });
});
