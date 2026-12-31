/**
 * (§4.2d; a module without dependencies, for the position rules of position-access.ts and the audit trail of
 * common/audit/audit-redact.ts) A name that holds a position or its accuracy: lat, lng, lon, latitude, longitude, accuracy(M), gps, gps_location,
 * coords, coordinates, a numbered one (lat2, latitude_1, lng_2), and …Lat / …Lng / …Lon / …Long / …Latitude /
 * …Longitude with a capital or after `_` (the web makes `shop_latitude` of "Shop latitude"). Harmless words stay: a
 * shelf's `position`, `long_description` / `longDescription`, `geo` of a region, `belong`, `along` (position-access.spec).
 */
const POSITION_NAME =
  /^(lat|lng|lon|latitude|longitude|accuracy|accuracyM|accuracy_m|gps|gps_location|gpsLocation|coords|coordinates)$|^(lat|lng|lon|long|latitude|longitude)_?[0-9]+$|(Lat|Lng|Lon|Long|Latitude|Longitude|AccuracyM|_lat|_lng|_lon|_long|_latitude|_longitude|_accuracy_m)$/;
export const isPositionName = (k: string): boolean => POSITION_NAME.test(k);
