import { addDays, addMonths, daysBetween, periodEnd, todayIn } from './dates.js';

describe('calendar dates', () => {
  it('adds months with end-of-month clamping', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2027-11-15', 3)).toBe('2028-02-15');
    expect(addMonths('2027-03-31', -1)).toBe('2027-02-28');
  });
  it('period end is the day before the same date next cycle', () => {
    expect(periodEnd('2027-01-01', 'MONTHLY')).toBe('2027-01-31');
    expect(periodEnd('2027-01-15', 'QUARTERLY')).toBe('2027-04-14');
    expect(periodEnd('2027-01-01', 'ANNUAL')).toBe('2027-12-31');
  });
  it('days arithmetic', () => {
    expect(addDays('2027-12-31', 1)).toBe('2028-01-01');
    expect(daysBetween('2027-01-01', '2027-01-31')).toBe(30);
    expect(daysBetween('2027-01-31', '2027-01-01')).toBe(-30);
  });
  it('today in a time zone', () => {
    const at = new Date('2027-01-01T20:00:00Z');
    expect(todayIn('Asia/Kolkata', at)).toBe('2027-01-02');
    expect(todayIn('UTC', at)).toBe('2027-01-01');
  });
});
