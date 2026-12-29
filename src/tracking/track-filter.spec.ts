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
  it('a bad first fix does not zero the day: the track re-anchors on the agreeing points (review M10)', () => {
    // first fix ~55 km away (cell-tower fix), then a real 1.1 km + 1.1 km walk
    const r = filterTrack([p(0, 20.5), p(1, 20.0), p(5, 20.01), p(10, 20.02), p(15, 20.02)]);
    expect(r.kept.map((k) => k.t)).toEqual([min(1), min(5), min(10), min(15)]);
    expect(r.distanceKm).toBeCloseTo(2.224, 2);
  });
  it('a short burst of agreeing outliers after a long real track does not re-anchor', () => {
    const real = [...Array(10).keys()].map((k) => p(k * 2, 20 + k * 0.001));
    const junk = [p(21, 21.0), p(22, 21.0001), p(23, 21.0002)];
    const r = filterTrack([...real, ...junk]);
    expect(r.kept).toHaveLength(10);
    expect(r.distanceKm).toBeCloseTo(1.001, 2);
  });
  it('exact distance of a fixed track (review L14)', () => {
    // 0.001° latitude ≈ 111.19 m; 5 moves
    const r = filterTrack([0, 1, 2, 3, 4, 5].map((k) => p(k * 3, 20 + k * 0.001)));
    expect(r.distanceKm).toBe(0.556);
  });
  it('dropped: every point left out has one reason; the sum with the kept ones is the input', () => {
    const walk = [0, 1, 2, 3, 4].map((k) => p(k * 5, 20 + k * 0.001));
    const count = (...extra: TrackPoint[]) => {
      const r = filterTrack([...walk, ...extra]);
      expect(r.kept.length + r.dropped.mock + r.dropped.lowAccuracy + r.dropped.jump).toBe(walk.length + extra.length);
      return r.dropped;
    };
    expect(count()).toEqual({ lowAccuracy: 0, mock: 0, jump: 0 });
    expect(count(p(3, 20.001, 73.79, { mock: true }))).toEqual({ lowAccuracy: 0, mock: 1, jump: 0 });
    expect(count(p(3, 20.001, 73.79, { lowAccuracy: true }))).toEqual({ lowAccuracy: 1, mock: 0, jump: 0 });
    expect(count(p(3, 21))).toEqual({ lowAccuracy: 0, mock: 0, jump: 1 });
    // two reasons at once: mock, then accuracy, then jump
    const both = p(3, 21, 73.79, { mock: true, lowAccuracy: true });
    expect(count(both, p(4, 21, 73.79, { lowAccuracy: true }), p(6, 21))).toEqual({ lowAccuracy: 1, mock: 1, jump: 1 });
    // the bad first point a track re-anchored from is a jump too
    expect(filterTrack([p(0, 20.5), p(1, 20.0), p(5, 20.01), p(10, 20.02), p(15, 20.02)]).dropped.jump).toBe(1);
    expect(filterTrack([]).dropped).toEqual({ lowAccuracy: 0, mock: 0, jump: 0 });
  });
  it('downsample keeps first and last', () => {
    const d = downsample([...Array(10).keys()], 4);
    expect(d).toEqual([0, 3, 6, 9]);
    expect(downsample([1, 2], 5)).toEqual([1, 2]);
  });
});
