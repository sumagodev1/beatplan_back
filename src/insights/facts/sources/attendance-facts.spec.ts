import { describe, expect, it } from 'vitest';
import { attendanceFact } from './attendance-facts.js';

/** §2.4 attendance measures of one person-day, including the rules decided on 2026-12-29 (P11-B3C1). */
const m = {
  kindOfCode: new Map([
    ['P', 'PRESENT'],
    ['L', 'LATE'],
    ['H', 'HALF_DAY'],
    ['A', 'ABSENT'],
    ['LV', 'LEAVE'],
    ['WO', 'WEEKLY_OFF'],
    ['HO', 'HOLIDAY'],
  ] as const),
} as Parameters<typeof attendanceFact>[1];
type R = Parameters<typeof attendanceFact>[0];
const base: R = {
  employee: true,
  active: true,
  check_in: false,
  source: null,
  status_code: null,
  status_codes: null,
  note: null,
  late_minutes: null,
  worked_minutes: null,
};
const day = (r: Partial<R>, off?: 'HOLIDAY' | 'WEEKLY_OFF', leave?: 'FULL' | 'MORNING' | 'AFTERNOON') =>
  attendanceFact({ ...base, ...r }, m, off ? { kind: off } : null, leave ? { part: leave } : null, 'PAST');
const pick = (f: ReturnType<typeof attendanceFact>, ...k: (keyof typeof f)[]) => k.map((x) => f[x]);

describe('attendanceFact (§2.4)', () => {
  it('a past working day without a row: working 1, everything else 0', () => {
    const f = day({});
    expect(f.working_day).toBe(1);
    expect(Object.entries(f).filter(([k, v]) => k !== 'working_day' && v !== 0)).toEqual([]);
  });

  it('two half-day leaves on one day, not worked (FULL): leave 1, absent 0', () => {
    expect(pick(day({}, undefined, 'FULL'), 'working_day', 'leave_days', 'absent_days')).toEqual([1, 1, 0]);
  });

  it('half-day leave without check-in: leave 0.5, absent 0.5; with the app row (LEAVE, note HALF_DAY) the same', () => {
    expect(pick(day({}, undefined, 'MORNING'), 'leave_days', 'absent_days')).toEqual([0.5, 0.5]);
    expect(pick(day({ status_code: 'LV', note: 'HALF_DAY', source: 'LEAVE' }), 'leave_days', 'absent_days')).toEqual([
      0.5, 0.5,
    ]);
  });

  it('full leave, worked: working 1, attended 1, leave 0, worked off 1', () => {
    const f = day({ check_in: true, status_code: 'P', worked_minutes: 300 }, undefined, 'FULL');
    expect(pick(f, 'working_day', 'attended_days', 'leave_days', 'worked_off_days')).toEqual([1, 1, 0, 1]);
  });

  it('worked Sunday (full weekly off) and worked holiday: working 0, attended 0, worked off 1', () => {
    for (const off of ['WEEKLY_OFF', 'HOLIDAY'] as const)
      expect(
        pick(day({ check_in: true, status_code: 'P' }, off), 'working_day', 'attended_days', 'worked_off_days'),
      ).toEqual([0, 0, 1]);
  });

  it('half weekly off, worked (classify gives no off): working 1, attended 1', () => {
    expect(pick(day({ check_in: true, status_code: 'P' }), 'working_day', 'attended_days')).toEqual([1, 1]);
  });

  it('(decided a) ABSENT row on a day that is no working day counts 0', () => {
    for (const off of ['WEEKLY_OFF', 'HOLIDAY'] as const)
      expect(pick(day({ status_code: 'A' }, off), 'working_day', 'absent_days', 'leave_days')).toEqual([0, 0, 0]);
    expect(pick(day({ status_code: 'A', employee: true, active: false }), 'working_day', 'absent_days')).toEqual([
      0, 0,
    ]);
  });

  it('(decided b) late, then closed ABSENT: absent 1, late 0, worked_minutes stays', () => {
    const f = day({ check_in: true, status_code: 'A', status_codes: ['L'], late_minutes: 40, worked_minutes: 90 });
    expect(pick(f, 'attended_days', 'absent_days', 'late_days', 'late_minutes', 'worked_minutes')).toEqual([
      0, 1, 0, 0, 90,
    ]);
  });

  it('(decided d) half-day leave, checked in, closed ABSENT: attended 0, leave 0.5, absent 0.5', () => {
    for (const part of ['MORNING', 'AFTERNOON'] as const) {
      const f = day({ check_in: true, status_code: 'A', worked_minutes: 60 }, undefined, part);
      expect(pick(f, 'working_day', 'attended_days', 'leave_days', 'absent_days', 'worked_minutes')).toEqual([
        1, 0, 0.5, 0.5, 60,
      ]);
    }
    // a full day of leave closed ABSENT: the leave (P11-B3C1, own reading)
    expect(pick(day({ check_in: true, status_code: 'A' }, undefined, 'FULL'), 'leave_days', 'absent_days')).toEqual([
      1, 0,
    ]);
  });

  it('half-day leave with work: attended 1, half 1, leave 0', () => {
    const f = day({ check_in: true, status_code: 'P' }, undefined, 'AFTERNOON');
    expect(pick(f, 'attended_days', 'half_days', 'leave_days', 'absent_days')).toEqual([1, 1, 0, 0]);
  });

  it('a person without att.record.mark: working 0 and nothing else of attendance', () => {
    expect(pick(day({ employee: false, check_in: true, status_code: 'P' }), 'working_day', 'attended_days')).toEqual([
      0, 0,
    ]);
  });

  it('approved leave of a future day: all 0', () => {
    const f = attendanceFact({ ...base, status_code: 'LV', source: 'LEAVE' }, m, null, { part: 'FULL' }, 'FUTURE');
    expect(Object.values(f).every((v) => v === 0)).toBe(true);
  });

  it('a day the organization was suspended as a whole: working 0, so nothing of attendance counts', () => {
    const f = day({ suspended: true, check_in: true, status_code: 'P', worked_minutes: 120 });
    expect(pick(f, 'working_day', 'attended_days', 'absent_days', 'worked_minutes')).toEqual([0, 0, 0, 120]);
  });
});
