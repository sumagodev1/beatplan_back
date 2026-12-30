import { readdirSync, readFileSync } from 'node:fs';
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
      checkInGeofence: AUDIT_HIDDEN,
      check_out_distance_m: AUDIT_HIDDEN,
      lateMinutes: 5,
      evidence: [{ photo: { exif: AUDIT_HIDDEN }, capturedAt: '2026-12-14T04:30:00Z' }],
      visit: { radiusResult: AUDIT_HIDDEN, customerLat: AUDIT_HIDDEN, note: 'ok', empty: null },
    });
    expect(stored).toEqual(copy);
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
});
