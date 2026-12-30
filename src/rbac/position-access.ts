import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { PERM } from './permission-keys.js';
import { ScopeService } from './scope.service.js';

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
   * The same rule in SQL, for answers that filter and order by the distance (RPT-12, the report builder): the value as it
   * is sent, so a filter or the order never tells the real one. `exact` is null while the module is off.
   */
  async sql(tx: Tx, auth: AuthContext): Promise<{ limitM: number; exact: (user: Prisma.Sql) => Prisma.Sql } | null> {
    if (!(await this.on(auth.tenantId))) return null;
    const limitM = await this.limitOf(tx, auth.tenantId);
    const v = this.scope.visible(auth, [PERM.gpsTimelineView]);
    return {
      limitM,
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

/** A name that holds a position or its accuracy: lat, lng, lon, latitude, longitude, accuracy(M), and …Lat / …Lng. */
const POSITION_NAME =
  /^(lat|lng|lon|latitude|longitude|accuracy|accuracyM|accuracy_m)$|(Lat|Lng|Lon|Latitude|Longitude|AccuracyM|_lat|_lng|_accuracy_m)$/;
export const isPositionName = (k: string): boolean => POSITION_NAME.test(k);

/**
 * Any position in a stored document (event data, form values, custom fields, a hand-over payload): numbers under a
 * position name become null, at any depth and in lists. `hidden`: at least one was there.
 */
export function hidePositions<T>(v: T): { value: T; hidden: boolean } {
  let hidden = false;
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (!x || typeof x !== 'object' || x instanceof Date) return x;
    return Object.fromEntries(
      Object.entries(x).map(([k, y]) => {
        if (isPositionName(k) && typeof y === 'number') {
          hidden = true;
          return [k, null];
        }
        return [k, walk(y)];
      }),
    );
  };
  const value = walk(v) as T;
  return { value, hidden };
}

/** A file description for this caller: the position in the photo's EXIF of somebody else is null (§4.2d). */
export function fileMetaFor<
  M extends { ownerUserId: string | null; exif: { lat: number | null; lng: number | null } | null },
>(m: M, pos: PositionView): { meta: M; hidden: boolean } {
  if (!m.exif || pos.exact(m.ownerUserId) || (m.exif.lat === null && m.exif.lng === null))
    return { meta: m, hidden: false };
  return { meta: { ...m, exif: { ...m.exif, lat: null, lng: null } }, hidden: true };
}
