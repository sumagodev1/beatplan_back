import {
  addDays,
  addMonths,
  daysBetween,
  localPartsIn,
  localTimeIn,
  periodEnd,
  startOfDayIn,
  todayIn,
} from './dates.js';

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

describe('zone-aware wall-clock times (review M11)', () => {
  it('converts 09:00 local with the offset of that instant on DST days', () => {
    // New York: spring forward 2027-03-14 02:00 → 03:00 (EST −5 → EDT −4)
    expect(localTimeIn('2027-03-14', '09:00', 'America/New_York').toISOString()).toBe('2027-03-14T13:00:00.000Z');
    expect(localTimeIn('2027-03-13', '09:00', 'America/New_York').toISOString()).toBe('2027-03-13T14:00:00.000Z');
    // fall back 2027-11-07 02:00 → 01:00
    expect(localTimeIn('2027-11-07', '18:00', 'America/New_York').toISOString()).toBe('2027-11-07T23:00:00.000Z');
    expect(startOfDayIn('2027-11-07', 'America/New_York').toISOString()).toBe('2027-11-07T04:00:00.000Z');
    // London: 2027-03-28 01:00 → 02:00 (GMT → BST)
    expect(localTimeIn('2027-03-28', '09:30', 'Europe/London').toISOString()).toBe('2027-03-28T08:30:00.000Z');
    expect(localTimeIn('2027-03-27', '09:30', 'Europe/London').toISOString()).toBe('2027-03-27T09:30:00.000Z');
    expect(localTimeIn('2027-06-01', '09:30', 'Asia/Kolkata').toISOString()).toBe('2027-06-01T04:00:00.000Z');
  });
  it('local parts round-trip', () => {
    expect(localPartsIn(new Date('2027-03-14T13:00:00Z'), 'America/New_York')).toEqual({
      day: '2027-03-14',
      hhmm: '09:00',
    });
    expect(localPartsIn(new Date('2027-03-28T23:30:00Z'), 'Europe/London')).toEqual({
      day: '2027-03-29',
      hhmm: '00:30',
    });
  });
});
