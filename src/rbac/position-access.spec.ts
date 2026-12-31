import { describe, expect, it } from 'vitest';
import { crossFieldIssues } from '../policy/policy-engine.js';
import { TRACKING_MODULE } from '../tracking/tracking.service.js';
import {
  ALL_EXACT,
  distanceLimit,
  GPS_MODULE,
  geoKeysOf,
  hidePositions,
  isPositionName,
  limitDistance,
  limitGeofence,
  limitRecord,
  type PositionView,
  reloadDue,
  reloadSlotMs,
} from './position-access.js';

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

  const limited: PositionView = { on: true, limitM: 1000, exact: (u) => u === 'me' };

  it('a visit record of another person: no position anywhere in it, the distance limited with its markers', () => {
    const rec = {
      id: 'v1',
      checkInLat: 19.99,
      checkInLng: 73.78,
      checkInAccuracyM: 8,
      checkInDistanceM: 640,
      radiusResult: 'OUTSIDE',
      events: [{ kind: 'CHECK_IN', lat: 19.99, lng: 73.78, data: { place: { latitude: 19.99 } } }],
      customData: { siteLat: 19.9 },
    };
    expect(limitRecord(rec, 'other', limited, 'visit')).toEqual({
      id: 'v1',
      checkInLat: null,
      checkInLng: null,
      checkInAccuracyM: null,
      checkInDistanceM: 700,
      checkInDistanceRounded: true,
      radiusResult: 'OUTSIDE',
      events: [{ kind: 'CHECK_IN', lat: null, lng: null, data: { place: { latitude: null } } }],
      customData: { siteLat: null },
      positionsHidden: true,
    });
    // the own record, one with the key, and all while the module is off: as stored
    expect(limitRecord(rec, 'me', limited, 'visit')).toBe(rec);
    expect(limitRecord(rec, 'other', ALL_EXACT, 'visit')).toBe(rec);
    // INSIDE is exact; nothing stored stays null without a marker
    expect(limitRecord({ checkInDistanceM: 180, radiusResult: 'INSIDE' }, 'other', limited, 'visit')).toEqual({
      checkInDistanceM: 180,
      radiusResult: 'INSIDE',
    });
    expect(limitRecord({ checkInDistanceM: null }, 'other', limited, 'visit')).toEqual({ checkInDistanceM: null });
  });

  it('an attendance day: the geofence distance of OUTSIDE limited, the result, radius and anchor stay', () => {
    const g = { result: 'OUTSIDE', distanceM: 7420, radiusM: 200, anchor: 'Office' };
    expect(limitGeofence(g, 1000)).toEqual({ ...g, distanceM: 1000, distanceRounded: true, distanceOver: true });
    expect(limitGeofence({ ...g, result: 'INSIDE', distanceM: 120 }, 1000)).toEqual({
      ...g,
      result: 'INSIDE',
      distanceM: 120,
    });
    const day = { checkInLat: 1, checkInLng: 2, checkInGeofence: g, checkOutGeofence: null };
    expect(limitRecord(day, 'other', limited, 'attendance')).toEqual({
      checkInLat: null,
      checkInLng: null,
      checkInGeofence: { ...g, distanceM: 1000, distanceRounded: true, distanceOver: true },
      checkOutGeofence: null,
      positionsHidden: true,
    });
    expect(hidePositions({ a: [{ lng: 3 }], b: 'lat' })).toEqual({
      value: { a: [{ lng: null }], b: 'lat' },
      hidden: true,
    });
  });

  it('a place field (a geo value: lat, lng, accuracy, capturedAt) is hidden whole, never as empty coordinates', () => {
    const values = {
      shop: { lat: 18.1, lng: 74.6, accuracy: 6, capturedAt: '2026-12-31T04:00:00Z' },
      route: [{ latitude: 18.1, longitude: 74.6 }],
      evidence: { fileIds: ['f1'], lat: 18.1, lng: 74.6, accuracyM: 6 },
      siteLat: 18.1,
      note: 'lat and lng',
    };
    expect(hidePositions(values)).toEqual({
      value: {
        shop: null,
        // a row of a list is read field by field by the clients: never replaced
        route: [{ latitude: null, longitude: null }],
        // other things beside the place: the single numbers only (as typed fields of the contracts)
        evidence: { fileIds: ['f1'], lat: null, lng: null, accuracyM: null },
        siteLat: null,
        note: 'lat and lng',
      },
      hidden: true,
    });
    // the document itself is never replaced, even when it is one place
    expect(hidePositions({ lat: 1, lng: 2 }).value).toEqual({ lat: null, lng: null });
    // rows of a repeated group with number fields lat and lng, custom data of only those: the fields, not the object
    expect(
      hidePositions({
        points: [
          { lat: 1, lng: 2 },
          { lat: 1, lng: 2, time: '10:00' },
        ],
      }).value,
    ).toEqual({
      points: [
        { lat: null, lng: null },
        { lat: null, lng: null, time: '10:00' },
      ],
    });
    // long is a longitude beside a latitude
    expect(hidePositions({ g: { lat: 1, long: 2, note: 'x' } }).value).toEqual({
      g: { lat: null, long: null, note: 'x' },
    });
    expect(hidePositions({ g: { long: 2, note: 'x' } })).toEqual({
      value: { g: { long: 2, note: 'x' } },
      hidden: false,
    });
    // with the form's definition at hand: a geo field is null whatever else it holds, in a row as at the top
    const geoKeys = geoKeysOf({
      fields: [
        { key: 'g', type: 'geo' },
        {
          key: 'rows',
          type: 'repeat',
          fields: [
            { key: 'at', type: 'geo' },
            { key: 'n', type: 'number' },
          ],
        },
      ],
    });
    expect(
      hidePositions({ g: { lat: 1, lng: 2, altitude: 5 }, rows: [{ at: { lat: 1, lng: 2, x: 1 }, n: 3 }] }, { geoKeys })
        .value,
    ).toEqual({ g: null, rows: [{ at: null, n: 3 }] });
    // without it, the numbers only
    expect(hidePositions({ g: { lat: 1, lng: 2, altitude: 5 } }).value).toEqual({
      g: { lat: null, lng: null, altitude: 5 },
    });
    // without a position nothing changes
    expect(hidePositions({ shop: { lat: null, lng: null } })).toEqual({
      value: { shop: { lat: null, lng: null } },
      hidden: false,
    });
  });

  it('position names the web makes from labels are positions; harmless words stay (P11-B197 review F1)', () => {
    const places = [
      'shop_latitude',
      'shop_longitude',
      'shop_lon',
      'shop_long',
      'shopLong',
      'shopLatitude',
      'shopLon',
      'gps',
      'gps_location',
      'gpsLocation',
      'coords',
      'coordinates',
      'latitude_1',
      'lat2',
      'lng_2',
      'long1',
      'lat',
      'checkInLat',
      'accuracy_m',
    ];
    for (const k of places) expect(isPositionName(k), k).toBe(true);
    const words = [
      'position',
      'shelf_position',
      'long_description',
      'longDescription',
      'geo',
      'region',
      'belong',
      'along',
      'colon',
      'salon',
      'latest',
      'longest',
      'gpsEnabled',
      'gps_ok',
      'coordinator',
      'platform',
      'flat',
    ];
    for (const k of words) expect(isPositionName(k), k).toBe(false);
    // a document: the numbers under these names go, the words stay
    const { value, hidden } = hidePositions({
      custom: {
        shop_latitude: 19.07,
        shop_longitude: '72.87',
        lat2: 19.1,
        gps: [19.07, 72.87],
        position: 4,
        geo: 'West',
        long_description: 'Long text',
      },
    });
    expect(hidden).toBe(true);
    expect(value.custom).toEqual({
      shop_latitude: null,
      shop_longitude: null,
      lat2: null,
      gps: null,
      position: 4,
      geo: 'West',
      long_description: 'Long text',
    });
  });

  it('a name that only ends in _long / Long is a position beside a latitude or with decimals (P11-B207)', () => {
    const { value } = hidePositions({
      task: { how_long: 30, howLong: '45', name: 'Audit' },
      shop: { shop_lat: 19, shop_long: 72 },
      alone: { shopLong: 72.87, visit_long: '72.5', pair_long: '19.07, 72.87' },
      doubt: { how_long: 1.5 },
    });
    expect(value).toEqual({
      task: { how_long: 30, howLong: '45', name: 'Audit' },
      shop: { shop_lat: null, shop_long: null },
      alone: { shopLong: null, visit_long: null, pair_long: null },
      doubt: { how_long: null },
    });
    // a name alone (a column of the report builder) keeps the stricter reading
    expect(isPositionName('how_long')).toBe(true);
  });

  it('a longitude written without a decimal point is hidden without a latitude too; only small plain values stay', () => {
    const places: unknown[] = [
      728777456,
      '72877745',
      '72,8777456',
      '7287774e-5',
      '-.8777',
      [72, 52, 39],
      '72 52',
      72.8777,
      '72.8777',
      [72.8777],
      1.5,
    ];
    for (const y of places)
      expect.soft(hidePositions({ shop_long: y, shopLong: y, name: 'A' }), JSON.stringify(y)).toEqual({
        value: { shop_long: null, shopLong: null, name: 'A' },
        hidden: true,
      });
    for (const y of [30, '45', 'two days', -7, 9999, '', null])
      expect.soft(hidePositions({ how_long: y, howLong: y }), JSON.stringify(y)).toEqual({
        value: { how_long: y, howLong: y },
        hidden: false,
      });
  });

  it('two numbers in one text under a position name are a position; under another name they stay (G2)', () => {
    const { value } = hidePositions({
      custom: {
        shop_latitude: '19.07, 72.87',
        gps: '19.07;72.87',
        lat: '19.07 72.87',
        note: '12, 14',
        size: '12 14',
        shop_long: 'twelve, fourteen',
      },
    });
    expect(value.custom).toEqual({
      shop_latitude: null,
      gps: null,
      lat: null,
      note: '12, 14',
      size: '12 14',
      shop_long: 'twelve, fourteen',
    });
  });

  it('coordinates written as text or as a list are positions too (rows already stored); other texts stay', () => {
    expect(
      hidePositions({
        siteLat: '18.52',
        siteLng: ' 73.85 ',
        at: { lat: '18.52', lng: '73.85' },
        evidence: { fileIds: ['f1'], lat: [18.52], lng: ['73.85'] },
        points: [{ latitude: '18.52', longitude: '73.85', time: '10:00' }],
        g: { lat: '18.52', long: '73.85', note: 'x' },
      }),
    ).toEqual({
      value: {
        siteLat: null,
        siteLng: null,
        // a place with text coordinates is a place field: hidden whole
        at: null,
        evidence: { fileIds: ['f1'], lat: null, lng: null },
        points: [{ latitude: null, longitude: null, time: '10:00' }],
        g: { lat: null, long: null, note: 'x' },
      },
      hidden: true,
    });
    // texts that are no number, empty texts, lists of other things, and ordinary fields stay as they are
    const ordinary = {
      lat: 'north gate',
      lng: '',
      siteLat: 'n/a',
      accuracy: 'good',
      gLat: ['a', 'b'],
      empty: { lat: [], lng: {} },
      long: '42',
      amount: '18.52',
      distanceKm: '12.5',
      remarks: '18.52, 73.85',
      plan: 'Latitude 18',
      salon: '12',
      catalog: '3',
      blong: '4',
    };
    expect(hidePositions(ordinary)).toEqual({ value: ordinary, hidden: false });
  });

  it('phones reload once, each person at a time of its own within the window, the same time for the same person', () => {
    const slots = ['u1', 'u2', 'u3', 'u4'].map((u) => reloadSlotMs('t1', u, 24));
    expect(new Set(slots).size).toBe(4);
    for (const s of slots) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThan(24 * 3_600_000);
    }
    expect(reloadSlotMs('t1', 'u1', 24)).toBe(slots[0]);
    // the organization is part of it
    expect(reloadSlotMs('t2', 'u1', 24)).not.toBe(slots[0]);
    const since = new Date('2027-01-01T00:00:00Z');
    const at = since.getTime() + slots[0]!;
    expect(reloadDue('t1', 'u1', since, at - 1, 24)).toBe(false);
    expect(reloadDue('t1', 'u1', since, at, 24)).toBe(true);
    // not before the migration wrote the moment; window 0 = at once
    expect(reloadDue('t1', 'u1', null, at, 24)).toBe(false);
    expect(reloadDue('t1', 'u1', since, since.getTime(), 0)).toBe(true);
  });
});
