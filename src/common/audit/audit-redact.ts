/**
 * What an audit entry never shows (P11-C83): exact positions, and what gives one away (coordinates, accuracy, distance,
 * geofence results, positions in photo data), to nobody, at any depth of `before`, `after` and `metadata`. The stored
 * rows stay as they are: the value is replaced when it is read, by `AUDIT_HIDDEN`, which a page shows as "hidden".
 * Reports also leave out contact data of people (phone, e-mail, §4.1). One function for the audit trail report (RPT-21),
 * the audit list, its file and the platform's support view (B6d).
 *
 * A field is hidden when one of the words of its name (camelCase, snake_case or kebab-case) is in the list, so that
 * `checkInLat`, `check_out_accuracy_m` and `checkInGeofence` are all found.
 */
export const AUDIT_HIDDEN = '[hidden]';

/** Words of a field name that mean a position or something that tells one */
export const POSITION_WORDS: ReadonlySet<string> = new Set([
  'lat',
  'lng',
  'lon',
  'latitude',
  'longitude',
  'accuracy',
  'distance',
  'geofence',
  'geo',
  'gps',
  'position',
  'positions',
  'coord',
  'coords',
  'coordinate',
  'coordinates',
  'location',
  'locations',
  'exif',
  'polyline',
  'radius',
  'altitude',
  'heading',
  'geometry',
]);
/**
 * Fields whose name has such a word but that hold a rule or a setting, never where somebody or something is: they are
 * shown (objects in them are still looked through). Every other such field is hidden; a test makes a new field choose.
 */
export const SHOWN_SETTINGS: ReadonlySet<string> = new Set([
  'accuracyLimitM',
  'accuracyThresholdM',
  'distanceBased',
  'distanceTolerancePct',
  'distanceUnit',
  'geofenceId',
  'geofenceRequired',
  'geofences',
  'gpsCodes',
  'locationDisclosure',
  'locationDisclosureAcceptedAt',
  'locationDisclosureVersion',
  'locationField',
  'locationPermission',
  'mockLocationAction',
  'mustAcceptLocationDisclosure',
  'officeGeofenceId',
  'outsideAction',
  'outsideWorkWindow',
  'positionsRemoved',
  'positionsRemovedAt',
  'radiusM',
  'visitRadiusMeters',
]);
/** Words of a field name that mean contact data of a person (hidden in reports) */
export const CONTACT_WORDS: ReadonlySet<string> = new Set(['phone', 'mobile', 'email', 'whatsapp']);

/** The words of a field name, lower case: `checkInLat` → check, in, lat; `distance_m` → distance, m. */
export const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_\-.]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

export type RedactOptions = { contact?: boolean };

/** Is a field of this name hidden? */
export function hiddenField(name: string, o: RedactOptions = {}): boolean {
  if (SHOWN_SETTINGS.has(name)) return false;
  return wordsOf(name).some((w) => POSITION_WORDS.has(w) || (o.contact === true && CONTACT_WORDS.has(w)));
}

/** A copy of `value` with every hidden field replaced by `AUDIT_HIDDEN` (null and absent values stay as they are). */
export function redactAudit<T>(value: T, o: RedactOptions = {}): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== 'object' || v instanceof Date) return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        x !== null && x !== undefined && hiddenField(k, o) ? AUDIT_HIDDEN : walk(x),
      ]),
    );
  };
  return walk(value) as T;
}
