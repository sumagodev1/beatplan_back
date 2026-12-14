/**
 * Phase 3 test-engineer: billing date math edges (month-end, leap years, quarterly / annual cycles) and the
 * renewal-reminder cadence (exactly 30 / 15 / 7 / 1 days before the period end, organization time zone).
 * Pure functions only — no database.
 */
import { addDays, addMonths, daysBetween, periodEnd, todayIn, type IsoDay } from '../common/dates.js';
import { nextReminderOn, remindersDue } from './reminders.js';

const DAYS = [30, 15, 7, 1];

/** Simulates the daily job from `from` to `to` (inclusive) and returns what was sent / skipped on which day. */
function simulateDailyRuns(end: IsoDay, from: IsoDay, to: IsoDay, days = DAYS, skipRunDays: IsoDay[] = []) {
  const handled = new Set<number>();
  const sent: { on: IsoDay; daysBefore: number }[] = [];
  const skipped: number[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    if (skipRunDays.includes(d)) continue;
    const r = remindersDue(end, d, days, handled);
    for (const s of r.skip) {
      handled.add(s);
      skipped.push(s);
    }
    if (r.send !== null) {
      handled.add(r.send);
      sent.push({ on: d, daysBefore: r.send });
    }
  }
  return { sent, skipped };
}

describe('billing periods: month-end, leap years, quarterly and annual cycles', () => {
  it.each([
    // start, cycle, inclusive end
    ['2027-01-31', 'MONTHLY', '2027-02-27'], // 31 Jan + 1 month clamps to 28 Feb → period ends the day before
    ['2028-01-31', 'MONTHLY', '2028-02-28'], // leap year: clamps to 29 Feb
    ['2027-01-30', 'MONTHLY', '2027-02-27'],
    ['2028-01-29', 'MONTHLY', '2028-02-28'],
    ['2027-02-28', 'MONTHLY', '2027-03-27'],
    ['2028-02-29', 'MONTHLY', '2028-03-28'],
    ['2027-03-31', 'MONTHLY', '2027-04-29'], // 30-day month
    ['2027-12-31', 'MONTHLY', '2028-01-30'], // year boundary
    ['2027-12-01', 'MONTHLY', '2027-12-31'],
    ['2027-11-30', 'QUARTERLY', '2028-02-28'], // quarter ends in a leap February (clamped 29 Feb − 1)
    ['2027-08-31', 'QUARTERLY', '2027-11-29'],
    ['2027-01-01', 'QUARTERLY', '2027-03-31'],
    ['2027-10-01', 'QUARTERLY', '2027-12-31'],
    ['2028-02-29', 'ANNUAL', '2029-02-27'], // leap day start: next anniversary clamps to 28 Feb 2029
    ['2027-03-01', 'ANNUAL', '2028-02-29'], // a year that contains 29 Feb ends on it
    ['2027-01-01', 'ANNUAL', '2027-12-31'],
  ] as const)('periodEnd(%s, %s) = %s', (start, cycle, end) => {
    expect(periodEnd(start, cycle)).toBe(end);
  });

  it('every period (any start day in 2027–2028) has a sane length for its cycle', () => {
    const bounds = { MONTHLY: [28, 31], QUARTERLY: [89, 92], ANNUAL: [365, 366] } as const;
    for (const cycle of ['MONTHLY', 'QUARTERLY', 'ANNUAL'] as const) {
      for (let start: IsoDay = '2027-01-01'; start <= '2028-12-31'; start = addDays(start, 1)) {
        const end = periodEnd(start, cycle);
        const len = daysBetween(start, end) + 1;
        expect(len, `${cycle} from ${start}`).toBeGreaterThanOrEqual(bounds[cycle][0]);
        expect(len, `${cycle} from ${start}`).toBeLessThanOrEqual(bounds[cycle][1]);
      }
    }
  });

  it('addMonths never overflows into the following month and is exact on the 1st', () => {
    for (let m = 1; m <= 24; m++) {
      const r = addMonths('2027-01-31', m);
      const [, mm] = r.split('-').map(Number) as [number, number, number];
      expect(mm).toBe((m % 12) + 1);
      expect(addMonths('2027-01-01', m).endsWith('-01')).toBe(true);
    }
    expect(addMonths('2028-02-29', 12)).toBe('2029-02-28');
    expect(addMonths('2028-02-29', 48)).toBe('2032-02-29');
  });
});

describe('renewal reminders fire exactly at 30 / 15 / 7 / 1 days before the period end', () => {
  it.each(['2027-01-31', '2027-03-01', '2028-03-01', '2027-12-31', '2028-02-29', '2027-07-15'])(
    'daily runs for a period ending %s send exactly four reminders on the right days and skip none',
    (end) => {
      const { sent, skipped } = simulateDailyRuns(end, addDays(end, -45), addDays(end, 3));
      expect(sent).toEqual([
        { on: addDays(end, -30), daysBefore: 30 },
        { on: addDays(end, -15), daysBefore: 15 },
        { on: addDays(end, -7), daysBefore: 7 },
        { on: addDays(end, -1), daysBefore: 1 },
      ]);
      expect(skipped).toEqual([]);
    },
  );

  it('a reminder is never sent one day early or on the period end / after it', () => {
    const end = '2027-03-01'; // D-1 = 28 Feb 2027 (non-leap)
    expect(remindersDue(end, '2027-01-29', DAYS, new Set()).send).toBeNull(); // D-31
    expect(remindersDue(end, '2027-01-30', DAYS, new Set()).send).toBe(30); // D-30
    expect(remindersDue(end, '2027-02-28', DAYS, new Set([30, 15, 7])).send).toBe(1);
    expect(remindersDue(end, '2027-03-01', DAYS, new Set([30, 15, 7, 1])).send).toBeNull();
    expect(remindersDue(end, '2027-03-02', DAYS, new Set())).toEqual({ send: null, skip: [] });
  });

  it('missed runs: one catch-up reminder (the latest due), older ones skipped, the rest still on time', () => {
    const end = '2027-05-31';
    const { sent, skipped } = simulateDailyRuns(end, '2027-04-01', '2027-06-02', DAYS, [
      '2027-05-01', // D-30 missed
      '2027-05-16', // D-15 missed too
    ]);
    expect(sent).toEqual([
      { on: '2027-05-02', daysBefore: 30 },
      { on: '2027-05-17', daysBefore: 15 },
      { on: '2027-05-24', daysBefore: 7 },
      { on: '2027-05-30', daysBefore: 1 },
    ]);
    expect(skipped).toEqual([]);
    // Down for two weeks across the 15-day mark: only the 7-day one is sent when the job comes back.
    const down = simulateDailyRuns(end, '2027-04-01', '2027-06-02', DAYS, [
      ...Array.from({ length: 30 }, (_, i) => addDays('2027-04-25', i)).filter((d) => d < '2027-05-25'),
    ]);
    expect(down.sent.map((s) => s.daysBefore)).toEqual([7, 1]);
    expect(down.skipped.sort((a, b) => a - b)).toEqual([15, 30]);
  });

  it('a period shorter than the largest offset (7-day trial) sends only what is still meaningful', () => {
    const end = '2027-01-07'; // trial 1–7 Jan, created on 1 Jan
    const { sent, skipped } = simulateDailyRuns(end, '2027-01-01', '2027-01-08');
    // On 1 Jan the 30/15/7 reminders are all "due" already: exactly one is sent, the older ones skipped.
    expect(sent[0]).toEqual({ on: '2027-01-01', daysBefore: 7 });
    expect(skipped.sort((a, b) => a - b)).toEqual([15, 30]);
    expect(sent[1]).toEqual({ on: '2027-01-06', daysBefore: 1 });
    expect(sent).toHaveLength(2);
  });

  it('custom policy offsets (data, not code) are honoured, unsorted and with duplicates', () => {
    const end = '2027-09-30';
    const { sent } = simulateDailyRuns(end, '2027-07-01', '2027-10-01', [3, 45, 3, 10]);
    expect(sent).toEqual([
      { on: '2027-08-16', daysBefore: 45 },
      { on: '2027-09-20', daysBefore: 10 },
      { on: '2027-09-27', daysBefore: 3 },
    ]);
  });

  it('nextReminderOn walks 30 → 15 → 7 → 1 → none across a month-end / leap-year end', () => {
    const end = '2028-02-29';
    expect(nextReminderOn(end, '2028-01-01', DAYS, new Set())).toBe('2028-01-30');
    expect(nextReminderOn(end, '2028-01-31', DAYS, new Set([30]))).toBe('2028-02-14');
    expect(nextReminderOn(end, '2028-02-15', DAYS, new Set([30, 15]))).toBe('2028-02-22');
    expect(nextReminderOn(end, '2028-02-23', DAYS, new Set([30, 15, 7]))).toBe('2028-02-28');
    expect(nextReminderOn(end, '2028-02-29', DAYS, new Set([30, 15, 7, 1]))).toBeNull();
  });
});

describe('Asia/Kolkata business day (UTC+05:30) decides which reminder is due', () => {
  const end = '2027-04-01'; // D-30 = 2027-03-02 in the organization's calendar

  it('18:29:59 UTC is still the previous IST day; 18:30:00 UTC is the next IST day', () => {
    expect(todayIn('Asia/Kolkata', new Date('2027-03-01T18:29:59.999Z'))).toBe('2027-03-01');
    expect(todayIn('Asia/Kolkata', new Date('2027-03-01T18:30:00.000Z'))).toBe('2027-03-02');
    expect(todayIn('UTC', new Date('2027-03-01T18:30:00.000Z'))).toBe('2027-03-01');
  });

  it('the 30-day reminder becomes due at IST midnight, not at UTC midnight', () => {
    const atIstMidnight = new Date('2027-03-01T18:30:00.000Z');
    const justBefore = new Date('2027-03-01T18:29:00.000Z');
    expect(remindersDue(end, todayIn('Asia/Kolkata', atIstMidnight), DAYS, new Set()).send).toBe(30);
    expect(remindersDue(end, todayIn('Asia/Kolkata', justBefore), DAYS, new Set()).send).toBeNull();
    // The same instant in UTC would still be 31 days out.
    expect(remindersDue(end, todayIn('UTC', atIstMidnight), DAYS, new Set()).send).toBeNull();
  });

  it('the scheduled 09:00 IST run (03:30 UTC) sees the IST day for every offset', () => {
    for (const d of DAYS) {
      const due = addDays(end, -d);
      const run = new Date(`${due}T03:30:00.000Z`); // 09:00 IST on the due day
      expect(todayIn('Asia/Kolkata', run)).toBe(due);
      const handled = new Set(DAYS.filter((x) => x > d));
      expect(remindersDue(end, todayIn('Asia/Kolkata', run), DAYS, handled).send).toBe(d);
    }
  });
});
