/**
 * (§4.2d; a module without dependencies, for the position rules of position-access.ts and the audit trail of
 * common/audit/audit-redact.ts) A name that holds a position or its accuracy: lat, lng, lon, latitude, longitude,
 * accuracy(M), gps, gps_location, coords, coordinates, a numbered one (lat2, latitude_1, lng_2), and …Lat / …Lng / …Lon /
 * …Latitude / …Longitude with a capital or after `_` (the web makes `shop_latitude` of "Shop latitude"). Harmless words
 * stay: a shelf's `position`, `long_description` / `longDescription`, `geo` of a region, `belong`, `along`
 * (position-access.spec).
 */
const POSITION_NAME =
  /^(lat|lng|lon|latitude|longitude|accuracy|accuracyM|accuracy_m|gps|gps_location|gpsLocation|coords|coordinates)$|^(lat|lng|lon|long|latitude|longitude)_?[0-9]+$|(Lat|Lng|Lon|Latitude|Longitude|AccuracyM|_lat|_lng|_lon|_latitude|_longitude|_accuracy_m)$/;
/**
 * …Long / …_long: a longitude (`shop_long`) or a duration (`how_long`, `howLong`). In a document it is a position only
 * beside a latitude name or with a value that has decimals (`positionKeyIn`, P11-B204); a name alone (a column of the
 * report builder) takes the stricter reading.
 */
const LONG_SUFFIX = /(Long|_long)$/;
/** A latitude name besides `lat` / `latitude`: `shop_lat`, `shopLatitude`, `lat2` */
const LATITUDE_NAME = /^(lat|latitude)(_?[0-9]+)?$|(Lat|Latitude|_lat|_latitude)$/;

/** A position name, read alone: when in doubt (`how_long`) it is one */
export const isPositionName = (k: string): boolean => POSITION_NAME.test(k) || LONG_SUFFIX.test(k);

/** A number with decimals, also written as text, in a pair ("19.07, 72.87") or in a list */
const decimals = (y: unknown): boolean => {
  if (typeof y === 'number') return Number.isFinite(y) && !Number.isInteger(y);
  if (typeof y === 'string') return /\d\.\d/.test(y);
  return Array.isArray(y) && y.some(decimals);
};

/**
 * A key of object `o` with value `y` that holds a position (P11-B204): a position name, but a name that only ends in
 * …Long / …_long only beside a latitude name in the same object or with a value that has decimals; when in doubt
 * (`how_long: 1.5`) it is one.
 */
export function positionKeyIn(k: string, y: unknown, o: Record<string, unknown>): boolean {
  if (POSITION_NAME.test(k)) return true;
  if (!LONG_SUFFIX.test(k)) return false;
  return decimals(y) || Object.keys(o).some((x) => x !== k && LATITUDE_NAME.test(x));
}
