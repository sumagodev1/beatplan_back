import { startOfDayIn } from '../common/dates.js';
import { pointInGeometry, type AreaGeometry } from '../geo/geo.js';
import { mergeWindows } from './beat-records.js';

describe('beat windows (review M8)', () => {
  it('direct then team (adjacent) → one window, EMPLOYEE wins; a gap keeps two windows', () => {
    expect(
      mergeWindows([
        { effectiveFrom: '2027-01-11', effectiveTo: null, via: 'TEAM' },
        { effectiveFrom: '2027-01-01', effectiveTo: '2027-01-10', via: 'EMPLOYEE' },
      ]),
    ).toEqual([{ effectiveFrom: '2027-01-01', effectiveTo: null, via: 'EMPLOYEE' }]);
    expect(
      mergeWindows([
        { effectiveFrom: '2027-01-01', effectiveTo: '2027-01-10', via: 'TEAM' },
        { effectiveFrom: '2027-01-05', effectiveTo: '2027-01-07', via: 'TEAM' },
        { effectiveFrom: '2027-01-20', effectiveTo: '2027-01-31', via: 'EMPLOYEE' },
      ]),
    ).toEqual([
      { effectiveFrom: '2027-01-01', effectiveTo: '2027-01-10', via: 'TEAM' },
      { effectiveFrom: '2027-01-20', effectiveTo: '2027-01-31', via: 'EMPLOYEE' },
    ]);
    expect(mergeWindows([])).toEqual([]);
  });
});

describe('startOfDayIn (review M5: past transfers take effect at local midnight)', () => {
  it('Asia/Kolkata midnight is 18:30 UTC the day before; UTC is midnight', () => {
    expect(startOfDayIn('2027-01-10', 'Asia/Kolkata').toISOString()).toBe('2027-01-09T18:30:00.000Z');
    expect(startOfDayIn('2027-01-10', 'UTC').toISOString()).toBe('2027-01-10T00:00:00.000Z');
    expect(startOfDayIn('2027-07-10', 'America/New_York').toISOString()).toBe('2027-07-10T04:00:00.000Z');
  });
});

describe('point in a MultiPolygon part with a hole (review test gap)', () => {
  const part = (x: number) => [
    [
      [x, 0],
      [x + 10, 0],
      [x + 10, 10],
      [x, 10],
      [x, 0],
    ],
    [
      [x + 4, 4],
      [x + 6, 4],
      [x + 6, 6],
      [x + 4, 6],
      [x + 4, 4],
    ],
  ];
  const g = { type: 'MultiPolygon', coordinates: [part(0), part(20)] } as unknown as AreaGeometry;
  it('inside the second part, in its hole, between the parts', () => {
    expect(pointInGeometry(2, 22, g)).toBe(true); // lat 2, lng 22
    expect(pointInGeometry(5, 25, g)).toBe(false); // the hole
    expect(pointInGeometry(5, 15, g)).toBe(false); // between the parts
  });
});
