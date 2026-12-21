import { describe, expect, it } from 'vitest';
import { downsample, filterTrack, type TrackPoint } from './track-filter.js';

const T0 = Date.UTC(2027, 0, 4, 4, 0);
const min = (m: number) => T0 + m * 60_000;
// ~111 m per 0.001° latitude
const p = (m: number, lat: number, lng = 73.79, extra: Partial<TrackPoint> = {}): TrackPoint => ({
  t: min(m),
  lat,
  lng,
  acc: 10,
  mock: false,
  lowAccuracy: false,
  ...extra,
});

describe('distance filter (§5.3)', () => {
  it('sums real moves, drops mock / inaccurate / impossible jumps, ignores jitter', () => {
    const r = filterTrack([
      p(0, 20.0),
      p(1, 20.00002), // 2 m jitter — ignored
      p(5, 20.01), // ~1.1 km
      p(6, 20.5, 73.79, { mock: true }), // mock
      p(7, 20.02, 73.79, { lowAccuracy: true }), // inaccurate
      p(8, 21.0), // ~110 km in 3 min → impossible
      p(10, 20.02), // ~1.1 km
    ]);
    expect(r.kept).toHaveLength(4);
    expect(r.distanceKm).toBeGreaterThan(2.1);
    expect(r.distanceKm).toBeLessThan(2.3);
  });
  it('finds stops of at least stopMinMinutes within stopRadiusM', () => {
    const r = filterTrack([p(0, 20.0), p(3, 20.0002), p(9, 20.0003), p(12, 20.01), p(14, 20.0101)]);
    expect(r.stops).toHaveLength(1);
    expect(r.stops[0]).toMatchObject({ from: min(0), to: min(9), durationMin: 9 });
    expect(r.idleMinutes).toBe(9);
    expect(r.movingMinutes).toBe(5);
    expect(filterTrack([]).distanceKm).toBe(0);
  });
  it('downsample keeps first and last', () => {
    const d = downsample([...Array(10).keys()], 4);
    expect(d).toEqual([0, 3, 6, 9]);
    expect(downsample([1, 2], 5)).toEqual([1, 2]);
  });
});
