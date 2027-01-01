import { readdirSync, readFileSync } from 'node:fs';
import { POLICY_FIELDS } from '../../../prisma/seed-policy.js';
import { join } from 'node:path';
import { AUDIT_HIDDEN, hiddenField, redactAudit, SHOWN_SETTINGS, wordsOf } from './audit-redact.js';

const ROOT = join(__dirname, '..', '..', '..');

/**
 * Every name a writer of audit rows can put into `before` / `after` / `metadata`: they write records (fields of the
 * schema) or what the API answers (keys of the contracts). A field of a new record or answer whose name looks like a
 * position must either be hidden or be named in SHOWN_SETTINGS on purpose (P11-C83).
 */
function namesOfWriters(): Set<string> {
  const names = new Set<string>();
  for (const line of readFileSync(join(ROOT, 'prisma', 'schema.prisma'), 'utf8').split('\n')) {
    const m = /^\s{2}([a-zA-Z_]\w*)\s+[A-Z]\w*/.exec(line);
    if (m) names.add(m[1]!);
  }
  const contracts = join(ROOT, 'src', 'contracts');
  for (const f of readdirSync(contracts).filter((x) => x.endsWith('.ts'))) {
    const text = readFileSync(join(contracts, f), 'utf8');
    for (const m of text.matchAll(/\b([a-zA-Z_]\w*)\s*:\s*(?:z\.|[A-Z]\w*[.,(])/g)) names.add(m[1]!);
  }
  return names;
}
/** Broader than the rule itself on purpose (beginnings of words): whatever might be a position has to be decided */
const POSITION_START =
  /^(lat(?!e)|lng|lon|accura|distan|geofen|gps|locat|coord|radius|exif|position|polyline|altitude|heading|geo)/;
const looksLikeAPosition = (n: string) => wordsOf(n).some((w) => POSITION_START.test(w));

describe('redactAudit (P11-C83)', () => {
  it('hides positions at every depth, also in lists, and keeps the rest and the stored value', () => {
    const stored = {
      status: 'PRESENT',
      checkInLat: 18.52,
      checkInLng: 73.85,
      checkInAccuracyM: 12,
      checkInGeofence: 'INSIDE',
      check_out_distance_m: 40,
      lateMinutes: 5,
      evidence: [{ photo: { exif: { GPSLatitude: 18.5 } }, capturedAt: '2026-12-14T04:30:00Z' }],
      visit: { radiusResult: 'OUTSIDE', customerLat: 18.1, note: 'ok', empty: null },
    };
    const copy = JSON.parse(JSON.stringify(stored)) as typeof stored;
    expect(redactAudit(stored)).toEqual({
      status: 'PRESENT',
      checkInLat: AUDIT_HIDDEN,
      checkInLng: AUDIT_HIDDEN,
      checkInAccuracyM: AUDIT_HIDDEN,
      // the result of the check is no place (§4.2d)
      checkInGeofence: 'INSIDE',
      check_out_distance_m: AUDIT_HIDDEN,
      lateMinutes: 5,
      evidence: [{ photo: { exif: { GPSLatitude: AUDIT_HIDDEN } }, capturedAt: '2026-12-14T04:30:00Z' }],
      visit: { radiusResult: 'OUTSIDE', customerLat: AUDIT_HIDDEN, note: 'ok', empty: null },
    });
    expect(stored).toEqual(copy);
  });

  it('names the position rules know are hidden too (shop_latitude, lat2, shopLong); harmless names stay', () => {
    const v = { shop_latitude: 19.07, lat2: 19.1, shopLong: 72.87, long_description: 'Long text', belong: 'x' };
    expect(redactAudit(v)).toEqual({
      shop_latitude: AUDIT_HIDDEN,
      lat2: AUDIT_HIDDEN,
      shopLong: AUDIT_HIDDEN,
      long_description: 'Long text',
      belong: 'x',
    });
  });

  it('a name that only ends in _long / Long is hidden beside a latitude or with decimals (P11-B207)', () => {
    const v = { how_long: 30, howLong: '45', shopLong: 72.87, x: { shop_lat: 1, shop_long: 2 } };
    expect(redactAudit(v)).toEqual({
      how_long: 30,
      howLong: '45',
      shopLong: AUDIT_HIDDEN,
      x: { shop_lat: AUDIT_HIDDEN, shop_long: AUDIT_HIDDEN },
    });
  });

  it('a longitude in any other writing is hidden without a latitude too; only small plain values stay', () => {
    const places: unknown[] = [
      728777456,
      '72877745',
      '72,8777456',
      '7287774e-5',
      '-.8777',
      '72 52',
      `72°52'39"E`,
      '72 52 39 E',
      '७२.८७७७',
      72.8777,
      1.5,
    ];
    for (const y of places)
      expect.soft(redactAudit({ shop_long: y, shopLong: y, name: 'A' }), JSON.stringify(y)).toEqual({
        shop_long: AUDIT_HIDDEN,
        shopLong: AUDIT_HIDDEN,
        name: 'A',
      });
    // lists and objects are walked into: every value in them is hidden
    const H = AUDIT_HIDDEN;
    expect.soft(redactAudit({ shop_long: [72, 52, 39] })).toEqual({ shop_long: [H, H, H] });
    expect.soft(redactAudit({ shop_long: { value: 72.8777 } })).toEqual({ shop_long: { value: H } });
    expect.soft(redactAudit({ shop_long: { from: 72.8777, to: 72.9 } })).toEqual({ shop_long: { from: H, to: H } });
    expect.soft(redactAudit({ shop_long: { deg: 72, min: 52, sec: 39 } })).toEqual({
      shop_long: { deg: H, min: H, sec: H },
    });
    expect.soft(redactAudit({ shop_long: [{ value: 72.8777 }] })).toEqual({ shop_long: [{ value: H }] });
    for (const y of [30, '45', 'two days', -7, 9999, '', null])
      expect.soft(redactAudit({ how_long: y, howLong: y }), JSON.stringify(y)).toEqual({ how_long: y, howLong: y });
    // asked with the name only, it may be a duration
    expect.soft(hiddenField('how_long')).toBe(false);
  });

  it('contact data only for reports; settings that name a position word are shown', () => {
    const v = { mobile: '9000000001', email: 'a@b.c', name: 'A', accuracyThresholdM: 50, geofences: [{ lat: 1 }] };
    expect(redactAudit(v)).toEqual({ ...v, geofences: [{ lat: AUDIT_HIDDEN }] });
    expect(redactAudit(v, { contact: true })).toMatchObject({ mobile: AUDIT_HIDDEN, email: AUDIT_HIDDEN, name: 'A' });
  });

  it('every field of a record or an answer that looks like a position is hidden or shown on purpose', () => {
    const open = [...namesOfWriters()]
      .filter(looksLikeAPosition)
      .filter((n) => !hiddenField(n) && !SHOWN_SETTINGS.has(n));
    // a new name here: hide it (POSITION_WORDS) or, if it is a rule and never a place, add it to SHOWN_SETTINGS
    expect(open).toEqual([]);
  });

  it('the fields of the attendance day that the audit stores are all hidden', () => {
    for (const n of ['checkInLat', 'checkInLng', 'checkOutLat', 'checkOutLng', 'checkInAccuracyM', 'checkOutAccuracyM'])
      expect(hiddenField(n), n).toBe(true);
    for (const n of ['checkInGeofence', 'checkOutGeofence', 'checkInDistanceM', 'distanceFromCustomerM', 'captureLat'])
      expect(hiddenField(n), n).toBe(true);
  });
  it('settings of the policy are shown, also in the sections gps and geo; places in a geofence object are not', () => {
    const settings = new Set(POLICY_FIELDS.map((f) => f.path));
    // every setting as an entry of a policy change writes it, with a value of its kind
    const doc: Record<string, Record<string, unknown>> = {};
    for (const f of POLICY_FIELDS) {
      const [section, key] = f.path.split('.') as [string, string];
      (doc[section] ??= {})[key] = f.default ?? 1;
    }
    const entry = { policy: doc, changed: Object.keys(doc) };
    expect(redactAudit(entry, { settings })).toEqual(entry);
    expect(redactAudit(doc, { settings })).toEqual(doc);
    // the map settings of the organization (org setup, `geo`)
    expect(redactAudit({ before: { geo: { maxVertices: 2000 } } }, { settings })).toEqual({
      before: { geo: { maxVertices: 2000 } },
    });
    // the old flat key and a setting that is not a policy field stay as SHOWN_SETTINGS says
    expect(redactAudit({ visitRadiusMeters: 200 }, { settings })).toEqual({ visitRadiusMeters: 200 });
    // a geofence of a check: the result stays, the distance and the place go
    expect(
      redactAudit(
        { checkInGeofence: { result: 'OUTSIDE', distanceM: 640, center: { lat: 18.1, lng: 74.6 }, name: 'Office' } },
        { settings },
      ),
    ).toEqual({
      checkInGeofence: {
        result: 'OUTSIDE',
        distanceM: AUDIT_HIDDEN,
        center: { lat: AUDIT_HIDDEN, lng: AUDIT_HIDDEN },
        name: AUDIT_HIDDEN,
      },
    });
    // a position under a section's name is still hidden: only the paths of policy_fields are settings
    expect(redactAudit({ gps: { lat: 18.1, lastFixAt: '2026-12-14' } }, { settings })).toEqual({
      gps: { lat: AUDIT_HIDDEN, lastFixAt: '2026-12-14' },
    });
  });
});
