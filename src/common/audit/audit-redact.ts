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
import { positionKeyIn } from '../../rbac/position-names.js';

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

export type RedactOptions = {
  contact?: boolean;
  /**
   * Paths of the policy settings (`policy_fields.path`, e.g. `gps.mode`, `attendance.geofenceRadiusM`): a value at such
   * a path (also deeper in an entry, `policy.gps.mode`) is a rule, never a place, and is shown (review of B6d).
   */
  settings?: ReadonlySet<string>;
};

/** Sections of the policy whose name is a position word: they are walked into, their settings shown by `settings` */
export const SETTING_SECTIONS: ReadonlySet<string> = new Set(['gps', 'geo']);
/** The result of a radius or geofence check is no place (§4.2d): shown, also inside a hidden object */
const RESULT_KEYS: ReadonlySet<string> = new Set(['result', 'radiusResult', 'geofenceResult']);
const RESULT_VALUES: ReadonlySet<string> = new Set(['INSIDE', 'OUTSIDE']);

/** Is a field of this name hidden? */
export function hiddenField(name: string, o: Pick<RedactOptions, 'contact'> = {}): boolean {
  if (SHOWN_SETTINGS.has(name)) return false;
  // also a name the position rules know (`shop_latitude`, `lat2`, G2 of the P11-B202 review); one that only ends in
  // …Long / …_long (`how_long` may be a duration) with its value and neighbours, in `redactAudit` (P11-B204)
  if (positionKeyIn(name, undefined, {})) return true;
  return wordsOf(name).some((w) => POSITION_WORDS.has(w) || (o.contact === true && CONTACT_WORDS.has(w)));
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

/**
 * A copy of `value` with every hidden field replaced by `AUDIT_HIDDEN` (null and absent values stay as they are). An
 * object under a hidden name is walked into and everything in it is hidden but the result of a check (INSIDE /
 * OUTSIDE); the policy sections `gps` and `geo` are walked into as settings.
 */
export function redactAudit<T>(value: T, o: RedactOptions = {}): T {
  const settings = o.settings ?? new Set<string>();
  const isSetting = (path: readonly string[]) => {
    for (let n = 2; n <= Math.min(3, path.length); n++) if (settings.has(path.slice(-n).join('.'))) return true;
    return false;
  };
  const walk = (v: unknown, path: readonly string[], inside: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, path, inside));
    if (!isPlain(v)) {
      if (v === null || v === undefined) return v;
      if (!inside) return v;
      return typeof v === 'string' && RESULT_VALUES.has(v) ? v : AUDIT_HIDDEN;
    }
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        const at = [...path, k];
        if (x === null || x === undefined) return [k, x];
        if (isSetting(at) || SHOWN_SETTINGS.has(k)) return [k, isPlain(x) || Array.isArray(x) ? walk(x, at, false) : x];
        if (RESULT_KEYS.has(k) && typeof x === 'string') return [k, x];
        if (!inside && SETTING_SECTIONS.has(k) && isPlain(x)) return [k, walk(x, at, false)];
        if (inside || hiddenField(k, o) || positionKeyIn(k, x, v)) {
          if (isPlain(x) || Array.isArray(x)) return [k, walk(x, at, true)];
          return [k, typeof x === 'string' && RESULT_VALUES.has(x) ? x : AUDIT_HIDDEN];
        }
        return [k, walk(x, at, false)];
      }),
    );
  };
  return walk(value, [], false) as T;
}
