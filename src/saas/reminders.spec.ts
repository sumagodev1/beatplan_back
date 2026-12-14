import { nextReminderOn, reminderSchedule, remindersDue } from './reminders.js';

const DAYS = [30, 15, 7, 1];

describe('renewal reminder schedule (30 / 15 / 7 / 1)', () => {
  it('computes due dates before the last day of the period, largest offset first', () => {
    expect(reminderSchedule('2027-01-31', DAYS)).toEqual([
      { daysBefore: 30, dueOn: '2027-01-01' },
      { daysBefore: 15, dueOn: '2027-01-16' },
      { daysBefore: 7, dueOn: '2027-01-24' },
      { daysBefore: 1, dueOn: '2027-01-30' },
    ]);
  });

  it('handles month and year boundaries and leap years', () => {
    expect(reminderSchedule('2028-03-01', [1, 30])).toEqual([
      { daysBefore: 30, dueOn: '2028-01-31' },
      { daysBefore: 1, dueOn: '2028-02-29' },
    ]);
  });

  it('ignores duplicates and non-positive offsets', () => {
    expect(reminderSchedule('2027-01-31', [7, 7, 0, -3]).map((r) => r.daysBefore)).toEqual([7]);
  });

  it('sends exactly the reminder due today', () => {
    expect(remindersDue('2027-01-31', '2027-01-16', DAYS, new Set([30]))).toEqual({ send: 15, skip: [] });
    expect(remindersDue('2027-01-31', '2027-01-01', DAYS, new Set())).toEqual({ send: 30, skip: [] });
  });

  it('sends nothing before the first reminder, between reminders, twice, or after the period ended', () => {
    expect(remindersDue('2027-01-31', '2026-12-20', DAYS, new Set())).toEqual({ send: null, skip: [] });
    expect(remindersDue('2027-01-31', '2027-01-10', DAYS, new Set([30]))).toEqual({ send: null, skip: [] });
    expect(remindersDue('2027-01-31', '2027-01-16', DAYS, new Set([30, 15]))).toEqual({ send: null, skip: [] });
    expect(remindersDue('2027-01-31', '2027-02-01', DAYS, new Set())).toEqual({ send: null, skip: [] });
  });

  it('after missed runs sends only the latest due reminder and skips the older ones', () => {
    expect(remindersDue('2027-01-31', '2027-01-25', DAYS, new Set())).toEqual({ send: 7, skip: [30, 15] });
    expect(remindersDue('2027-01-31', '2027-01-31', DAYS, new Set([30]))).toEqual({ send: 1, skip: [15, 7] });
  });

  it('reports the next reminder date', () => {
    expect(nextReminderOn('2027-01-31', '2027-01-02', DAYS, new Set([30]))).toBe('2027-01-16');
    expect(nextReminderOn('2027-01-31', '2027-01-31', DAYS, new Set([30, 15, 7, 1]))).toBeNull();
  });
});
