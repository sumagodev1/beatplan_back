import { loadConfig } from '../config/config.schema.js';
import { IsoDate, IsoDateTime, StoredIsoDate } from '../contracts/common.js';
import { HolidayCreateRequest } from '../contracts/org-setup.js';
import { BeatAssignRequest } from '../contracts/beats.js';
import { yearRangeErrors } from '../forms-runtime/form-runtime.service.js';
import { dayCellError, parseDay } from '../imports/import-handler.js';
import {
  assertChangedDatesInRange,
  DEFAULT_YEAR_RANGE,
  inYearRange,
  setYearRange,
  withoutYearRange,
  yearRange,
} from './date-range.js';

/** Phase 11 first fixes: the year range of input dates (configuration, default 1900–2199). */
describe('year range of input dates', () => {
  afterEach(() => setYearRange(DEFAULT_YEAR_RANGE));

  it('the shared date / date-time types refuse 0027 and 2200, accept the edges; 20270 is not a date', () => {
    for (const ok of ['1900-01-01', '2027-02-28', '2199-12-31']) expect(IsoDate.safeParse(ok).success, ok).toBe(true);
    for (const bad of ['0027-01-26', '1899-12-31', '2200-01-01', '20270-01-26']) {
      const r = IsoDate.safeParse(bad);
      expect(r.success, bad).toBe(false);
    }
    expect(IsoDate.safeParse('0027-01-26').error?.issues[0]?.message).toBe('Expected a year from 1900 to 2199');
    expect(IsoDateTime.safeParse('2027-01-26T10:00:00+05:30').success).toBe(true);
    expect(IsoDateTime.safeParse('0027-01-26T10:00:00+05:30').success).toBe(false);
    // the type of update fields: an old stored value can be sent back (the service checks a changed one)
    expect(StoredIsoDate.safeParse('0027-01-26').success).toBe(true);
    // local date types of other contract files follow the same rule
    expect(
      HolidayCreateRequest.safeParse({ date: '0027-01-26', name: 'x', typeCode: 'NATIONAL', reason: 'x' }).error
        ?.issues[0]?.path,
    ).toEqual(['date']);
    expect(
      BeatAssignRequest.safeParse({
        kind: 'USER',
        targetId: crypto.randomUUID(),
        effectiveFrom: '0027-01-01',
        version: 1,
        reason: 'x',
      }).error?.issues.some((i) => i.path[0] === 'effectiveFrom'),
    ).toBe(true);
  });

  it('the range is configuration: DATE_MIN_YEAR / DATE_MAX_YEAR with defaults; min after max is refused', () => {
    // placeholders only (as in config.schema.spec)
    const base = {
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      PLATFORM_JWT_ACCESS_SECRET: 'p'.repeat(32),
      OTP_PEPPER: 'b'.repeat(32),
      SYNC_CURSOR_SECRET: 'c'.repeat(32),
    };
    const c = loadConfig(base);
    expect([c.DATE_MIN_YEAR, c.DATE_MAX_YEAR]).toEqual([1900, 2199]);
    expect(() => loadConfig({ ...base, DATE_MIN_YEAR: '2100', DATE_MAX_YEAR: '2000' })).toThrow(/DATE_MAX_YEAR/);
    setYearRange({ minYear: 2000, maxYear: 2100 });
    expect(yearRange()).toEqual({ minYear: 2000, maxYear: 2100 });
    expect(IsoDate.safeParse('1999-12-31').success).toBe(false);
    expect(IsoDate.safeParse('2100-12-31').success).toBe(true);
    expect(() => setYearRange({ minYear: 2100, maxYear: 2000 })).toThrow();
  });

  it('an update keeps a stored value outside the range; a changed one is a field error', () => {
    expect(() =>
      assertChangedDatesInRange([
        { path: 'date', next: '0027-01-26', stored: new Date('0027-01-26T00:00:00.000Z') },
        { path: 'dueAt', next: '0027-05-01T10:00:00+05:30', stored: new Date('0027-05-01T04:30:00.000Z') },
        { path: 'ok', next: '2027-01-01', stored: null },
      ]),
    ).not.toThrow();
    try {
      assertChangedDatesInRange([
        { path: 'date', next: '0028-01-26', stored: new Date('0027-01-26T00:00:00.000Z') },
        { path: 'periodFrom', next: '0027-01-01', stored: undefined },
      ]);
      throw new Error('not refused');
    } catch (e) {
      expect(e).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [
          { path: 'date', message: 'Expected a year from 1900 to 2199' },
          { path: 'periodFrom', message: 'Expected a year from 1900 to 2199' },
        ],
      });
    }
  });

  it('answers are checked without it (stored values from before the rule stay readable)', () => {
    expect(withoutYearRange(() => IsoDate.safeParse('0027-01-26').success)).toBe(true);
    expect(inYearRange('0027-01-26')).toBe(false);
  });

  it('import cells: a year outside the range is its own row error', () => {
    expect(parseDay('26/01/0027')).toBeNull();
    expect(parseDay('0027-01-26')).toBeNull();
    expect(parseDay('26/01/2027')).toBe('2027-01-26');
    expect(dayCellError('date', '26/01/0027')).toMatchObject({ code: 'DATE_OUT_OF_RANGE', column: 'date' });
    expect(dayCellError('date', '2027-13-45')).toMatchObject({ code: 'INVALID_DATE' });
    // review of B0 (#4): an Excel serial day goes through the same configured range
    expect(parseDay('46413')).toBe('2027-01-26');
    setYearRange({ minYear: 2000, maxYear: 2100 });
    expect(parseDay('21937')).toBeNull(); // 1960-01-22
    expect(dayCellError('date', '21937')).toMatchObject({ code: 'DATE_OUT_OF_RANGE', column: 'date' });
    expect(parseDay('46413')).toBe('2027-01-26');
    expect(dayCellError('date', '12345')).toMatchObject({ code: 'INVALID_DATE' });
  });

  it('form answers: new / changed dates outside the range are MIN / MAX; an unchanged stored answer is kept', () => {
    const fields = [
      { key: 'dob', type: 'date' },
      { key: 'at', type: 'datetime' },
      { key: 'rows', type: 'repeat', fields: [{ key: 'd', type: 'date' }] },
    ] as Parameters<typeof yearRangeErrors>[0];
    expect(
      yearRangeErrors(
        fields,
        { dob: '0027-01-01', at: '2200-01-01T00:00:00Z', rows: [{ d: '1800-01-01' }, { d: '2027-01-01' }] },
        {},
        '',
      ),
    ).toEqual([
      { path: 'dob', code: 'MIN', params: { kind: 'date', limit: '1900-01-01' } },
      { path: 'at', code: 'MAX', params: { kind: 'datetime', limit: '2199-12-31T23:59:59Z' } },
      { path: 'rows.0.d', code: 'MIN', params: { kind: 'date', limit: '1900-01-01' } },
    ]);
    expect(
      yearRangeErrors(
        fields,
        { dob: '0027-01-01', rows: [{ d: '1800-01-01' }] },
        { dob: '0027-01-01', rows: [{ d: '1800-01-01' }] },
        '',
      ),
    ).toEqual([]);
  });
});
