import { z } from 'zod';

/** PHASE7_CONTRACT §3 / §11.4 — territory boundaries (GeoJSON / KML), geofences, point lookups. */
const Reason = z.string().trim().min(1).max(500);
const Lat = z.coerce.number().min(-90).max(90);
const Lng = z.coerce.number().min(-180).max(180);

/** GeoJSON Polygon / MultiPolygon ([lng, lat]); validated server-side (normalizeArea). */
export const AreaGeometry = z
  .object({ type: z.enum(['Polygon', 'MultiPolygon']), coordinates: z.array(z.any()) })
  .meta({ id: 'AreaGeometry' });

export const GeoBBox = z
  .object({ minLat: z.number(), minLng: z.number(), maxLat: z.number(), maxLng: z.number() })
  .meta({ id: 'GeoBBox' });

export const TerritoryBoundary = z
  .object({
    nodeId: z.uuid(),
    nodeCode: z.string(),
    nodeName: z.string(),
    geometry: AreaGeometry,
    source: z.enum(['GEOJSON', 'KML', 'DRAWN']),
    vertexCount: z.number().int(),
    areaKm2: z.number(),
    bbox: GeoBBox,
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'TerritoryBoundary' });
export const TerritoryBoundaryList = z
  .array(TerritoryBoundary.extend({ geometry: AreaGeometry.nullable() }))
  .meta({ id: 'TerritoryBoundaryList' });

export const GeoWarning = z
  .object({ code: z.string(), params: z.record(z.string(), z.unknown()) })
  .meta({ id: 'GeoWarning' });

export const BoundarySaveResult = TerritoryBoundary.extend({ warnings: z.array(GeoWarning) }).meta({
  id: 'BoundarySaveResult',
});

export const BoundaryPutRequest = z
  .object({
    /** GEOJSON / DRAWN: `geometry` (Polygon, MultiPolygon, or a Feature / FeatureCollection with one); KML: `kml` */
    format: z.enum(['GEOJSON', 'KML', 'DRAWN']),
    geometry: z.unknown().optional(),
    kml: z.string().max(1_000_000).optional(),
    /** Current boundary version (omit when the node has none) */
    version: z.number().int().min(1).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'BoundaryPutRequest' });

export const BoundaryDeleteRequest = z
  .object({ version: z.number().int().min(1), reason: Reason })
  .strict()
  .meta({ id: 'BoundaryDeleteRequest' });

export const BoundariesQuery = z.object({
  /** Only boundaries of this node's subtree */
  rootNodeId: z.uuid().optional(),
  /** minLng,minLat,maxLng,maxLat — boundaries intersecting this box (map viewport) */
  bbox: z
    .string()
    .regex(/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/)
    .optional(),
  /**
   * Review fix M18 (§11.8): `full` = GeoJSON per item; `none` = metadata only (geometry null). Default: `full` when
   * `bbox` or `rootNodeId` narrows the query, `none` otherwise.
   */
  geometry: z.enum(['full', 'none']).optional(),
  /**
   * Phase 9 (§10.1): levels below `rootNodeId` (1 = children only; without a root: below the top nodes of the
   * caller's scope, 0 = the top nodes themselves)
   */
  depth: z.coerce.number().int().min(0).max(15).optional(),
  /** Phase 9 (§10.1): only these nodes (comma-separated ids, ≤ 200) */
  nodeIds: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? [
            ...new Set(
              v
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean),
            ),
          ]
        : undefined,
    )
    .pipe(z.array(z.uuid()).max(200).optional()),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});

export const BoundaryImportRequest = z
  .object({
    format: z.enum(['GEOJSON', 'KML']),
    /** GeoJSON FeatureCollection (object) or KML text */
    content: z.unknown(),
    /** How features find their node: property / ExtendedData `code` (default) or the feature / placemark name */
    matchBy: z.enum(['code', 'name']).default('code'),
    /** true = validate only */
    dryRun: z.boolean().default(false),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'BoundaryImportRequest' });

export const BoundaryImportResult = z
  .object({
    dryRun: z.boolean(),
    features: z.number().int(),
    saved: z.number().int(),
    failed: z.number().int(),
    items: z.array(
      z.object({
        index: z.number().int(),
        key: z.string().nullable(),
        nodeId: z.uuid().nullable(),
        status: z.enum(['SAVED', 'VALID', 'FAILED']),
        issues: z.array(GeoWarning),
        warnings: z.array(GeoWarning),
      }),
    ),
  })
  .meta({ id: 'BoundaryImportResult' });

export const LocateQuery = z.object({ lat: Lat, lng: Lng });
export const LocateResult = z
  .object({
    lat: z.number(),
    lng: z.number(),
    /** TERRITORY nodes whose boundary contains the point, deepest first */
    nodes: z.array(z.object({ nodeId: z.uuid(), code: z.string(), name: z.string(), depth: z.number().int() })),
    geofences: z.array(
      z.object({ id: z.uuid(), code: z.string(), name: z.string(), distanceM: z.number().nullable() }),
    ),
  })
  .meta({ id: 'LocateResult' });

// ───────────────────────────── geofences ─────────────────────────────

export const Geofence = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    shape: z.enum(['CIRCLE', 'POLYGON']),
    centerLat: z.number().nullable(),
    centerLng: z.number().nullable(),
    radiusM: z.number().int().nullable(),
    geometry: AreaGeometry.nullable(),
    bbox: GeoBBox,
    customerId: z.uuid().nullable(),
    territoryNodeId: z.uuid().nullable(),
    active: z.boolean(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'Geofence' });
export const GeofenceList = z.array(Geofence).meta({ id: 'GeofenceList' });

export const GeofencesQuery = z.object({
  search: z.string().trim().max(100).optional(),
  customerId: z.uuid().optional(),
  territoryNodeId: z.uuid().optional(),
  active: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const GeofenceShape = {
  shape: z.enum(['CIRCLE', 'POLYGON']),
  centerLat: z.number().min(-90).max(90).optional(),
  centerLng: z.number().min(-180).max(180).optional(),
  /** CIRCLE: 50–5000 m (org setting bounds) */
  radiusM: z.number().int().optional(),
  /** POLYGON: GeoJSON Polygon */
  geometry: z.unknown().optional(),
};

export const GeofenceCreateRequest = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
    name: z.string().trim().min(1).max(120),
    ...GeofenceShape,
    customerId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    active: z.boolean().default(true),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'GeofenceCreateRequest' });

export const GeofenceUpdateRequest = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    shape: GeofenceShape.shape.optional(),
    centerLat: GeofenceShape.centerLat,
    centerLng: GeofenceShape.centerLng,
    radiusM: GeofenceShape.radiusM,
    geometry: GeofenceShape.geometry,
    customerId: z.uuid().nullish(),
    territoryNodeId: z.uuid().nullish(),
    active: z.boolean().optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'GeofenceUpdateRequest' });

/** §11.8: one saved / removed version of a node's boundary (GET /admin/territories/:nodeId/boundary/history) */
export const BoundaryHistoryEntry = z
  .object({
    id: z.uuid(),
    version: z.number().int(),
    action: z.string(),
    vertexCount: z.number().int().nullable(),
    reason: z.string().nullable(),
    actorUserId: z.uuid().nullable(),
    at: z.string(),
    geometry: AreaGeometry.nullable(),
  })
  .meta({ id: 'BoundaryHistoryEntry' });
export const BoundaryHistory = z.array(BoundaryHistoryEntry).meta({ id: 'BoundaryHistory' });
/** §11.8: DELETE /admin/territories/:nodeId/boundary */
export const BoundaryDeleted = z.object({ nodeId: z.uuid(), deleted: z.literal(true) }).meta({ id: 'BoundaryDeleted' });
/** §11.8: DELETE /admin/geofences/:id */
export const GeofenceDeleted = z.object({ id: z.uuid(), deleted: z.literal(true) }).meta({ id: 'GeofenceDeleted' });
