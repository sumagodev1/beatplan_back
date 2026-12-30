import { describe, expect, it } from 'vitest';
import { crossFieldIssues } from '../policy/policy-engine.js';
import { TRACKING_MODULE } from '../tracking/tracking.service.js';
import { distanceLimit, GPS_MODULE, limitDistance } from './position-access.js';

describe('place of other people at check-in (§4.2d)', () => {
  it('the module of positions is the tracking module', () => {
    expect(GPS_MODULE).toBe(TRACKING_MODULE);
  });

  it('the contract example: radius 200, limit 1,000', () => {
    const shown = (d: number, r = 'OUTSIDE') => {
      const x = limitDistance(d, r, 1000);
      return `${x.value}${x.over ? ' over' : ''}`;
    };
    expect(shown(180, 'INSIDE')).toBe('180');
    expect(shown(201)).toBe('300');
    expect(shown(300)).toBe('300');
    expect(shown(640)).toBe('700');
    expect(shown(1000)).toBe('1000');
    expect(shown(1001)).toBe('1000 over');
    expect(shown(7420)).toBe('1000 over');
    expect(limitDistance(null, 'NO_FIX', 1000)).toEqual({ value: null });
    expect(limitDistance(640, 'OUTSIDE', 1000)).toEqual({ value: 700, rounded: true });
    expect(limitDistance(180, 'INSIDE', 1000)).toEqual({ value: 180 });
  });

  it('the limit: a full 100, 1,000 m by default, never below the radius, 100 to 10,000', () => {
    expect(distanceLimit(undefined, 200)).toBe(1000);
    expect(distanceLimit(undefined, 1450)).toBe(1500);
    expect(distanceLimit(650, 200)).toBe(700);
    expect(distanceLimit(300, 450)).toBe(500);
    expect(distanceLimit(50_000, 200)).toBe(10_000);
    expect(distanceLimit(20, 0)).toBe(100);
  });

  it('saving either of the two so that the limit is below the radius is refused, naming the field changed', () => {
    const doc = (limit: number, radius: number) => ({
      gps: { checkInDistanceLimitM: limit },
      visit: { radiusM: radius },
    });
    expect(crossFieldIssues(doc(1000, 200), doc(1000, 900))).toEqual([]);
    expect(crossFieldIssues(doc(1000, 200), doc(150, 200))).toEqual([]);
    expect(crossFieldIssues(doc(1000, 200), doc(1000, 1500))).toEqual([
      expect.objectContaining({ path: 'policy.visit.radiusM', code: 'RANGE', params: { max: 1000 } }),
    ]);
    expect(crossFieldIssues(doc(1000, 500), doc(400, 500))).toEqual([
      expect.objectContaining({ path: 'policy.gps.checkInDistanceLimitM', code: 'RANGE', params: { min: 500 } }),
    ]);
    // 450 counts as 500: not below a radius of 500
    expect(crossFieldIssues(doc(1000, 500), doc(450, 500))).toEqual([]);
  });
});
