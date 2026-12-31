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
 * …Long / …_long: a longitude (`shop_long`) or a duration (`how_long`, `howLong`). In a document it is a position
 * unless its value is clearly no coordinate and no latitude name is beside it (`positionKeyIn`, P11-B207); a name alone
 * (a column of the report builder) takes the stricter reading.
 */
const LONG_SUFFIX = /(Long|_long)$/;
/** A latitude name besides `lat` / `latitude`: `shop_lat`, `shopLatitude`, `lat2` */
const LATITUDE_NAME = /^(lat|latitude)(_?[0-9]+)?$|(Lat|Latitude|_lat|_latitude)$/;

/** A position name, read alone: when in doubt (`how_long`) it is one */
export const isPositionName = (k: string): boolean => POSITION_NAME.test(k) || LONG_SUFFIX.test(k);

/**
 * Clearly no coordinate: nothing, a whole number of at most four digits (also as text), or a text without any digit (of
 * any script). Everything else may be a longitude in some writing (72.87, 728777456, "72,87", 72°52'39"E, a list, an
 * object). `undefined` counts as nothing: `hiddenField` asks with the name only.
 */
const plain = (y: unknown): boolean =>
  y === undefined ||
  y === null ||
  (typeof y === 'number' && Number.isInteger(y) && Math.abs(y) < 10_000) ||
  (typeof y === 'string' && (/^\s*[-+]?\d{1,4}\s*$/.test(y) || !/\p{N}/u.test(y)));

/**
 * A key of object `o` with value `y` that holds a position (P11-B207): a position name; a name that only ends in
 * …Long / …_long too, unless its value is clearly no coordinate (`how_long: 30`) and no latitude name is in the same
 * object. When in doubt (`how_long: 1.5`) it is one.
 */
export function positionKeyIn(k: string, y: unknown, o: Record<string, unknown>): boolean {
  if (POSITION_NAME.test(k)) return true;
  if (!LONG_SUFFIX.test(k)) return false;
  return !plain(y) || Object.keys(o).some((x) => x !== k && LATITUDE_NAME.test(x));
}
