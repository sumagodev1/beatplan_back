import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { RequestContext } from '../common/context/request-context.js';
import { dayToDate, type IsoDay } from '../common/dates.js';
import type { LOCATION_ACCESS_KINDS } from '../contracts/tracking.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { PERM } from './permission-keys.js';
import { ScopeService, type Visible } from './scope.service.js';

/**
 * Place of other people at check-in (PHASE11_CONTRACT §4.2d, P11-C72, P11-C73; B6d). One rule, by person, for every place
 * that shows a visit or an attendance day of somebody else: the visit list and page, hand-over conflicts, the pull and
 * the answers of the push, file descriptions and photos, the attendance day, RPT-12, the report builder and exports.
 *
 * Only while the GPS module is in effect. Then the caller sees positions and exact distances of a person when it is that
 * person, or has that person in scope with `gps.timeline.view`; everybody else gets no position and a limited distance.
 */

/** The module whose keys open positions (`TRACKING_MODULE` of src/tracking; a unit test keeps both the same). */
export const GPS_MODULE = 'gps_tracking';

/** `gps.checkInDistanceLimitM`: default 1,000 m, 100 to 10,000, a full 100 (§4.2d). */
export const DISTANCE_LIMIT = { path: 'gps.checkInDistanceLimitM', default: 1000, min: 100, max: 10_000, step: 100 };

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const up = (v: number) => Math.ceil(v / DISTANCE_LIMIT.step) * DISTANCE_LIMIT.step;

/**
 * The limit in effect: the organization's value (a value that is not a full 100 counts as the next 100), else 1,000 m;
 * never below the organization's check-in radius, never outside 100 to 10,000 m. The same in the builder (P11-B161).
 */
export function distanceLimit(stored: unknown, radiusM: unknown): number {
  const radius = up(Math.max(0, num(radiusM) ?? 0));
  const set = num(stored);
  const limit = set === null ? Math.max(DISTANCE_LIMIT.default, radius) : Math.max(up(set), radius);
  return Math.min(Math.max(limit, DISTANCE_LIMIT.min), Math.max(DISTANCE_LIMIT.max, radius));
}

/** A distance as a limited caller gets it; `over` and `rounded` only when true (released apps ignore them). */
export type ShownDistance = { value: number | null; over?: true; rounded?: true };

/**
 * §4.2d: INSIDE stays exact (the place is the customer's anyway); every other result is rounded **up** to the next 100 m
 * and at most the limit, above it the limit with `over`. Nothing stored: null.
 */
export function limitDistance(d: number | null | undefined, result: string | null | undefined, limitM: number) {
  if (d === null || d === undefined || !Number.isFinite(d)) return { value: null } as ShownDistance;
  if (result === 'INSIDE') return { value: d } as ShownDistance;
  if (d > limitM) return { value: limitM, over: true, rounded: true } as ShownDistance;
  return { value: up(d), rounded: true } as ShownDistance;
}

/** What one request may see of the positions of the people it reads. */
export type PositionView = {
  /** the GPS module is in effect: the limit applies to whoever is not `exact` */
  on: boolean;
  limitM: number;
  /** the caller sees this person's positions and exact distances */
  exact(userId: string | null | undefined): boolean;
};

/**
 * The rule in SQL (`PositionAccess.sql`): the limit, and "the caller sees this person's places exactly" as a predicate
 * over a column of people; `visible` is the scope of `gps.timeline.view` behind it (an opening of a report file).
 */
export type PositionSql = { limitM: number; visible: Visible; exact: (user: Prisma.Sql) => Prisma.Sql };

/** Everything as stored: the GPS module is off, or the server itself reads (rules, jobs of the person). */
export const ALL_EXACT: PositionView = { on: false, limitM: DISTANCE_LIMIT.default, exact: () => true };

@Injectable()
export class PositionAccess {
  constructor(
    private readonly scope: ScopeService,
    private readonly policy: PolicyService,
    private readonly entitlements: EntitlementService,
  ) {}

  /** The GPS module is in effect for the organization (subscription and its own switch). */
  async on(tenantId: string): Promise<boolean> {
    return (await this.entitlements.enabledModules(tenantId)).includes(GPS_MODULE);
  }

  /** The organization's limit (orgOnly; its radius from the organization layer). */
  async limitOf(tx: Tx, tenantId: string): Promise<number> {
    const { effective } = await this.policy.orgEffectiveIn(tx, tenantId);
    const at = (section: string, key: string): unknown => (effective[section] as Record<string, unknown>)?.[key];
    return distanceLimit(at('gps', 'checkInDistanceLimitM'), at('visit', 'radiusM'));
  }

  /**
   * The location access log (§5.4): one row for each person whose exact place an answer showed to somebody else (the
   * caller's own places are never logged).
   */
  async logShown(
    tx: Tx,
    auth: AuthContext,
    kind: (typeof LOCATION_ACCESS_KINDS)[number],
    people: Iterable<string>,
    range: { from?: IsoDay; to?: IsoDay } = {},
  ) {
    const c = RequestContext.get();
    const subjects = [...new Set(people)].filter((p) => p !== auth.userId);
    if (!subjects.length) return;
    await tx.locationAccessAudit.createMany({
      data: subjects.map((subject) => ({
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        subjectUserId: subject,
        kind,
        rangeFrom: range.from ? dayToDate(range.from) : null,
        rangeTo: range.to ? dayToDate(range.to) : null,
        ip: c?.ip ?? null,
        channel: c?.channel ?? null,
      })),
    });
  }

  /**
   * The view of one request over `people`: one query for all of them. Exact for the caller, and for whoever the caller
   * has in scope with `gps.timeline.view` (scope of today; without the key only the caller).
   */
  async view(tx: Tx, auth: AuthContext, people: Iterable<string | null | undefined>): Promise<PositionView> {
    if (!(await this.on(auth.tenantId))) return ALL_EXACT;
    const limitM = await this.limitOf(tx, auth.tenantId);
    const others = [...new Set([...people].filter((p): p is string => !!p && p !== auth.userId))];
    const seen = new Set<string>([auth.userId]);
    if (others.length) {
      const v = this.scope.visible(auth, [PERM.gpsTimelineView]);
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT x::text AS id FROM unnest(${others}::uuid[]) x WHERE ${this.scope.sql(v, Prisma.raw('x'))}`;
      for (const r of rows) seen.add(r.id);
    }
    return { on: true, limitM, exact: (u) => !!u && seen.has(u) };
  }

  /**
   * What a pull cursor of `visits` and `attendance` is bound to beside its scope: whether the caller gets positions, and
   * whose (module in effect, scope of `gps.timeline.view` with the caller's scope version). A change in either answers
   * `resetRequired`, so exact values go from the phone at the next pull (§4.2d; never spread).
   */
  async binding(tx: Tx, auth: AuthContext): Promise<string> {
    if (!(await this.on(auth.tenantId))) return 'pos:all';
    const v = this.scope.visible(auth, [PERM.gpsTimelineView]);
    return `pos:${v.grants.length ? await this.scope.cursorBinding(tx, v) : 'own'}`;
  }

  /** The view of a request that has no AuthContext of its own (the phone's sync: tenant and person) */
  viewFor(tx: Tx, tenantId: string, userId: string, people: Iterable<string | null | undefined>) {
    return this.view(tx, { tenantId, userId } as AuthContext, people);
  }

  /** Since when the phones reload once (`RELOAD_SETTING`); null = not yet */
  async reloadSince(tx: Tx): Promise<Date | null> {
    const row = await tx.platformSetting.findUnique({ where: { key: RELOAD_SETTING } });
    const v = typeof row?.value === 'string' ? new Date(row.value) : null;
    return v && !Number.isNaN(v.getTime()) ? v : null;
  }

  /**
   * The same rule in SQL, for answers that filter and order by the distance (RPT-12, the report builder): the value as it
   * is sent, so a filter or the order never tells the real one. `exact` is null while the module is off.
   */
  async sql(tx: Tx, auth: AuthContext): Promise<PositionSql | null> {
    if (!(await this.on(auth.tenantId))) return null;
    const limitM = await this.limitOf(tx, auth.tenantId);
    const v = this.scope.visible(auth, [PERM.gpsTimelineView]);
    return {
      limitM,
      visible: v,
      exact: (user) => Prisma.sql`(${user} = ${auth.userId}::uuid OR ${this.scope.sql(v, user)})`,
    };
  }
}

/** The SQL of `limitDistance` (rounded up to 100, at most the limit; INSIDE and exact rows as stored). */
export function limitedDistanceSql(d: Prisma.Sql, result: Prisma.Sql, exact: Prisma.Sql, limitM: number): Prisma.Sql {
  return Prisma.sql`(CASE WHEN ${d} IS NULL THEN NULL
      WHEN ${exact} OR ${result} = 'INSIDE' THEN (${d})::numeric
      WHEN (${d})::numeric > ${limitM}::numeric THEN ${limitM}::numeric
      ELSE ceil((${d})::numeric / ${DISTANCE_LIMIT.step}::numeric) * ${DISTANCE_LIMIT.step}::numeric END)`;
}
/** "More than the limit" in SQL, beside `limitedDistanceSql`. */
export function distanceOverSql(d: Prisma.Sql, result: Prisma.Sql, exact: Prisma.Sql, limitM: number): Prisma.Sql {
  return Prisma.sql`(${d} IS NOT NULL AND NOT (${exact}) AND ${result} IS DISTINCT FROM 'INSIDE'
      AND (${d})::numeric > ${limitM}::numeric)`;
}

/**
 * A name that holds a position or its accuracy: lat, lng, lon, latitude, longitude, accuracy(M), gps, gps_location,
 * coords, coordinates, a numbered one (lat2, latitude_1, lng_2), and …Lat / …Lng / …Lon / …Long / …Latitude /
 * …Longitude with a capital or after `_` (the web makes `shop_latitude` of "Shop latitude"). Harmless words stay: a
 * shelf's `position`, `long_description` / `longDescription`, `geo` of a region, `belong`, `along` (position-access.spec).
 */
const POSITION_NAME =
  /^(lat|lng|lon|latitude|longitude|accuracy|accuracyM|accuracy_m|gps|gps_location|gpsLocation|coords|coordinates)$|^(lat|lng|lon|long|latitude|longitude)_?[0-9]+$|(Lat|Lng|Lon|Long|Latitude|Longitude|AccuracyM|_lat|_lng|_lon|_long|_latitude|_longitude|_accuracy_m)$/;
export const isPositionName = (k: string): boolean => POSITION_NAME.test(k);

/**
 * Keys a place value may carry besides its position (a `geo` field of a form: lat, lng, accuracy, capturedAt). An object
 * with a position and only such keys is a place field: it is hidden whole (null), so that no client ever reads a place
 * with empty coordinates (phones up to build 9 call a number function on a place field that is not null).
 */
const PLACE_EXTRA = new Set([
  'capturedAt',
  'captured_at',
  'at',
  'time',
  'timestamp',
  'source',
  'provider',
  'mock',
  'isMock',
]);
const LAT_KEY = /^(lat|latitude)$/i;
const LNG_KEY = /^(lng|lon|long|longitude)$/i;
/**
 * A key under which a single value is taken as a position wherever the record belongs to a person: a position name
 * (`isPositionName`) or a longitude name (`long`, `lon`, `longitude`). `hidePositions` hides `long` only beside a
 * latitude; a column of the report builder stands alone, so it takes the stricter reading (P11-B192).
 */
export const isPlaceKey = (k: string): boolean => isPositionName(k) || LNG_KEY.test(k);
/** A number written as text ("19.99"), as an old upload or a document from outside may hold it */
const numericText = (y: unknown): boolean => typeof y === 'string' && y.trim() !== '' && Number.isFinite(Number(y));
/**
 * What under a position name is a position: a number, a number as text, or a list of them (`[19.99, 73.78]`). Any
 * other text (a name, a note) and any other list stay: under such names they hold no place.
 */
const isCoordinate = (y: unknown): boolean =>
  (typeof y === 'number' && Number.isFinite(y)) ||
  numericText(y) ||
  (Array.isArray(y) && y.length > 0 && y.every((z) => (typeof z === 'number' && Number.isFinite(z)) || numericText(z)));
const isPlaceField = (o: Record<string, unknown>): boolean => {
  const keys = Object.keys(o);
  return (
    keys.some((k) => LAT_KEY.test(k) && isCoordinate(o[k])) &&
    keys.some((k) => LNG_KEY.test(k) && isCoordinate(o[k])) &&
    keys.every((k) => isPositionName(k) || LNG_KEY.test(k) || PLACE_EXTRA.has(k))
  );
};

/**
 * The keys of the `geo` fields of a form's definition, at any depth (repeated groups and sections): with the definition
 * at hand, a value under such a key is a place whatever else it holds (`hidePositions`).
 */
export function geoKeysOf(schema: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (fields: unknown) => {
    if (!Array.isArray(fields)) return;
    for (const f of fields as { key?: unknown; type?: unknown; fields?: unknown }[]) {
      if (f?.type === 'geo' && typeof f.key === 'string') out.add(f.key);
      walk(f?.fields);
    }
  };
  walk((schema as { fields?: unknown } | null)?.fields);
  return out;
}

/**
 * Any position in a stored document (event data, form values, custom fields, a hand-over payload), at any depth and in
 * lists: a place field (`isPlaceField`, or any object under a key of `geoKeys`, the `geo` fields of the form) becomes null
 * as a whole; a single coordinate (`isCoordinate`: a number, also written as text or as a list of numbers) under a
 * position name inside another object (`lat` of a step's evidence, `checkInLat` of a record; `long` beside a latitude)
 * becomes null. The document itself and an object directly in a list (a row of a
 * repeated group) are never replaced: clients read their fields. `hidden`: at least one was there.
 */
export function hidePositions<T>(v: T, opts: { geoKeys?: ReadonlySet<string> } = {}): { value: T; hidden: boolean } {
  let hidden = false;
  const walk = (x: unknown, keep: boolean, key: string | null): unknown => {
    if (Array.isArray(x)) return x.map((y) => walk(y, true, null));
    if (!x || typeof x !== 'object' || x instanceof Date) return x;
    const o = x as Record<string, unknown>;
    if (!keep && (isPlaceField(o) || (key !== null && opts.geoKeys?.has(key) && hasPosition(o)))) {
      hidden = true;
      return null;
    }
    const latitude = Object.keys(o).some((k) => LAT_KEY.test(k) && isCoordinate(o[k]));
    return Object.fromEntries(
      Object.entries(o).map(([k, y]) => {
        if ((isPositionName(k) || (latitude && LNG_KEY.test(k))) && isCoordinate(y)) {
          hidden = true;
          return [k, null];
        }
        return [k, walk(y, false, k)];
      }),
    );
  };
  const value = walk(v, true, null) as T;
  return { value, hidden };
}
/** An object with a number under a position name (a place, whatever else it holds) */
const hasPosition = (o: Record<string, unknown>): boolean =>
  Object.entries(o).some(([k, y]) => (isPositionName(k) || LNG_KEY.test(k)) && isCoordinate(y));

/** A file description for this caller: the position in the photo's EXIF of somebody else is null (§4.2d). */
export function fileMetaFor<
  M extends { ownerUserId: string | null; exif: { lat: number | null; lng: number | null } | null },
>(m: M, pos: PositionView): { meta: M; hidden: boolean } {
  if (!m.exif || pos.exact(m.ownerUserId) || (m.exif.lat === null && m.exif.lng === null))
    return { meta: m, hidden: false };
  return { meta: { ...m, exif: { ...m.exif, lat: null, lng: null } }, hidden: true };
}

/**
 * §4.2d, attendance: the distance of a geofence result (`checkInGeofence`, `checkOutGeofence`, `geofence` of an event)
 * as for a visit when the result is OUTSIDE, with `distanceRounded` / `distanceOver`; the result, `radiusM` and the
 * anchor stay.
 */
export function limitGeofence(g: unknown, limitM: number): unknown {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return g;
  const r = g as Record<string, unknown>;
  if (r.result !== 'OUTSIDE' || typeof r.distanceM !== 'number') return g;
  const d = limitDistance(r.distanceM, 'OUTSIDE', limitM);
  return {
    ...r,
    distanceM: d.value,
    ...(d.rounded ? { distanceRounded: true } : {}),
    ...(d.over ? { distanceOver: true } : {}),
  };
}

/**
 * A visit or attendance record as the phone gets it (pull, push answers) for this caller: positions anywhere in it null,
 * the distance limited with its markers, `positionsHidden` when a stored position was left out. The person's own and
 * those of people the caller sees with `gps.timeline.view` stay as stored.
 */
export function limitRecord<R extends Record<string, unknown>>(
  rec: R,
  ownerId: string | null | undefined,
  pos: PositionView,
  kind: 'visit' | 'attendance' | 'task' | 'expense_claim',
): R {
  if (pos.exact(ownerId)) return rec;
  const { value, hidden } = hidePositions(rec);
  const out: Record<string, unknown> = { ...value };
  if (kind === 'visit' && 'checkInDistanceM' in rec) {
    const d = limitDistance(rec.checkInDistanceM as number | null, rec.radiusResult as string | null, pos.limitM);
    out.checkInDistanceM = d.value;
    if (d.rounded) out.checkInDistanceRounded = true;
    if (d.over) out.checkInDistanceOver = true;
  }
  if (kind === 'attendance')
    for (const k of ['checkInGeofence', 'checkOutGeofence']) if (k in out) out[k] = limitGeofence(out[k], pos.limitM);
  if (hidden) out.positionsHidden = true;
  return out as R;
}

/** Platform setting: since when the phones reload visits and attendance once, for the rule of §4.2d (the migration) */
export const RELOAD_SETTING = 'sync.positionsReloadFrom';
const HOUR_MS = 3_600_000;
/**
 * Where in the window after `since` the reload of this person falls: hash of organization and person modulo the window,
 * the same place for the same person, spread evenly (`SYNC_RESHAPE_SPREAD_HOURS`; 0 = at once).
 */
export function reloadSlotMs(tenantId: string, userId: string, spreadHours: number): number {
  const window = Math.round(spreadHours * HOUR_MS);
  if (window <= 0) return 0;
  return createHash('sha256').update(`${tenantId}:${userId}`).digest().readUInt32BE(0) % window;
}
/** Has this person's phone to reload visits and attendance now (§4.2d)? Never before the migration wrote `since`. */
export function reloadDue(tenantId: string, userId: string, since: Date | null, now: number, spreadHours: number) {
  return !!since && now >= since.getTime() + reloadSlotMs(tenantId, userId, spreadHours);
}
