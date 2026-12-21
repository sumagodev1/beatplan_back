import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  BoundariesQuery,
  BoundaryDeleteRequest,
  BoundaryImportRequest,
  BoundaryPutRequest,
  GeofenceCreateRequest,
  GeofencesQuery,
  GeofenceUpdateRequest,
} from '../contracts/geo.js';
import { Prisma, type Geofence, type HierarchyNode, type TerritoryBoundary } from '../generated/prisma/client.js';
import { HierarchyService, type Ctx } from '../hierarchy/hierarchy.service.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import {
  areaKm2,
  bboxOf,
  circleBBox,
  distanceM,
  geometriesOverlap,
  inBBox,
  normalizeArea,
  pointInGeometry,
  vertexCount,
  type AreaGeometry,
  type BBox,
  type GeoIssue,
  type KmlPlacemark,
} from './geo.js';
import { ParseWorkerError, runParse } from '../common/parse-worker/run-parse.js';

type In<T extends z.ZodType> = z.output<T>;
export const GEOFENCE_RADIUS = { min: 50, max: 5000 } as const;

const bboxView = (b: { minLat: number; minLng: number; maxLat: number; maxLng: number }): BBox => ({
  minLat: b.minLat,
  minLng: b.minLng,
  maxLat: b.maxLat,
  maxLng: b.maxLng,
});
const overlaps = (a: BBox, b: BBox) =>
  a.minLat <= b.maxLat && a.maxLat >= b.minLat && a.minLng <= b.maxLng && a.maxLng >= b.minLng;

/**
 * Territory boundaries + geofences (PHASE7_CONTRACT §3 / §11.4). Boundaries belong to TERRITORY nodes: reads need a
 * key opening the TERRITORY tree for view (node scope), writes territory.boundary.manage (node scope of that key).
 */
@Injectable()
export class TerritoryGeoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchy: HierarchyService,
    private readonly orgSetup: OrgSetupService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
    private readonly entitlements: EntitlementService,
  ) {}

  private view(b: TerritoryBoundary, n: Pick<HierarchyNode, 'code' | 'name'>) {
    return { ...this.meta(b, n), geometry: b.geometry as AreaGeometry };
  }

  private meta(b: TerritoryBoundary, n: Pick<HierarchyNode, 'code' | 'name'>) {
    return {
      nodeId: b.nodeId,
      nodeCode: n.code,
      nodeName: n.name,
      source: b.source as 'GEOJSON' | 'KML' | 'DRAWN',
      vertexCount: b.vertexCount,
      areaKm2: b.areaKm2,
      bbox: bboxView(b),
      version: b.version,
      updatedAt: b.updatedAt.toISOString(),
    };
  }

  private async territoryNode(ctx: Ctx, nodeId: string, write: boolean) {
    const node = write
      ? await this.hierarchy.visibleNode(ctx, nodeId, PERM.boundaryManage)
      : (await this.hierarchy.treeNode(ctx, nodeId, 'view')).node;
    if (node.treeKey !== TERRITORY_TREE)
      throw invalid('Boundaries belong to territory nodes', [{ path: 'nodeId', code: 'NOT_A_TERRITORY_NODE' }]);
    return node;
  }

  // ───────────────────────────── boundaries ─────────────────────────────

  getBoundary(auth: AuthContext, nodeId: string) {
    return this.hierarchy.run(auth, async (ctx) => {
      const node = await this.territoryNode(ctx, nodeId, false);
      const b = await ctx.tx.territoryBoundary.findFirst({ where: { nodeId, deletedAt: null } });
      return b ? this.view(b, node) : null;
    });
  }

  /**
   * Boundaries in the caller's node scope, paged (review M18): geometry only when asked for or when `bbox` /
   * `rootNodeId` narrows the query; otherwise metadata (bbox, vertex count, area) so a map overview stays small.
   */
  listBoundaries(auth: AuthContext, q: In<typeof BoundariesQuery>) {
    return this.hierarchy.run(auth, async (ctx) => {
      const v = await this.hierarchy.treeVisible(auth, TERRITORY_TREE, 'view');
      const box = q.bbox ? q.bbox.split(',').map(Number) : null;
      const withGeometry = (q.geometry ?? (box || q.rootNodeId || q.nodeIds?.length ? 'full' : 'none')) === 'full';
      const where = Prisma.sql`b.deleted_at IS NULL AND n.deleted_at IS NULL
           AND ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`n.id`)}
           ${
             q.rootNodeId
               ? Prisma.sql`AND EXISTS (SELECT 1 FROM hierarchy_closure c WHERE c.ancestor_id = ${q.rootNodeId}::uuid
                   AND c.descendant_id = n.id ${q.depth !== undefined ? Prisma.sql`AND c.depth = ${q.depth}` : Prisma.empty})`
               : q.depth !== undefined
                 ? Prisma.sql`AND (SELECT count(*) FROM hierarchy_closure c JOIN hierarchy_nodes an ON an.id = c.ancestor_id
                      WHERE c.descendant_id = n.id AND c.depth > 0 AND an.deleted_at IS NULL
                        AND ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`an.id`)}) = ${q.depth}`
                 : Prisma.empty
           }
           ${q.nodeIds?.length ? Prisma.sql`AND n.id = ANY(${q.nodeIds}::uuid[])` : Prisma.empty}
           ${
             box
               ? Prisma.sql`AND b.min_lng <= ${box[2]} AND b.max_lng >= ${box[0]} AND b.min_lat <= ${box[3]} AND b.max_lat >= ${box[1]}`
               : Prisma.empty
           }`;
      const [rows, [count]] = await Promise.all([
        ctx.tx.$queryRaw<{ id: string }[]>`
          SELECT b.id::text FROM territory_boundaries b JOIN hierarchy_nodes n ON n.id = b.node_id
           WHERE ${where} ORDER BY n.code, n.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`,
        ctx.tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM territory_boundaries b JOIN hierarchy_nodes n ON n.id = b.node_id WHERE ${where}`,
      ]);
      const total = Number(count?.n ?? 0);
      if (!rows.length) return { items: [], total };
      const bs = await ctx.tx.territoryBoundary.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        ...(withGeometry ? {} : { omit: { geometry: true } }),
      });
      const nodes = await ctx.tx.hierarchyNode.findMany({ where: { id: { in: bs.map((b) => b.nodeId) } } });
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const items = bs
        .map((b) => ({
          ...this.meta(b, byId.get(b.nodeId)!),
          geometry: withGeometry ? (b.geometry as AreaGeometry) : null,
        }))
        .sort((a, b) => (a.nodeCode < b.nodeCode ? -1 : a.nodeCode > b.nodeCode ? 1 : 0));
      return { items, total };
    });
  }

  /** KML text → placemarks, parsed off the event loop (security H3); parser errors → 400 KML_INVALID. */
  private async kml(text: string, path: string): Promise<KmlPlacemark[]> {
    try {
      return await runParse({ op: 'kml', text }, { timeoutMs: 10_000 });
    } catch (e) {
      if (e instanceof ParseWorkerError)
        throw invalid('The KML could not be read', [
          { path, code: e.code === 'PARSE_TIMEOUT' ? 'PARSE_TIMEOUT' : 'KML_INVALID', params: { reason: e.message } },
        ]);
      throw e;
    }
  }

  private async maxVertices(tx: Tx, tenantId: string): Promise<number> {
    return (await this.orgSetup.settingsOf(tx, tenantId)).geo.maxVertices;
  }

  /** GeoJSON / KML / drawn input → one validated area (400 INVALID_GEOMETRY with the issues). */
  private parseInput(
    input: { format: string; geometry?: unknown; kml?: string },
    maxVertices: number,
    placemarks: KmlPlacemark[] | null,
  ) {
    let raw: unknown = input.geometry;
    if (input.format === 'KML') {
      if (!input.kml || !placemarks) throw invalid('KML text is required', [{ path: 'kml', code: 'REQUIRED' }]);
      const pms = placemarks.filter((p) => p.geometry !== null);
      if (pms.length !== 1)
        throw invalid('One placemark with a polygon expected', [
          { path: 'kml', code: 'ONE_FEATURE_EXPECTED', params: { features: pms.length } },
        ]);
      raw = pms[0]!.geometry;
    } else if (raw === undefined) throw invalid('Geometry is required', [{ path: 'geometry', code: 'REQUIRED' }]);
    const { geometry, issues } = normalizeArea(raw, maxVertices);
    if (!geometry)
      throw invalid(
        'Invalid shape',
        issues.map((i) => ({ path: input.format === 'KML' ? 'kml' : 'geometry', code: i.code, params: i.params })),
      );
    return geometry;
  }

  /** Warnings (never blocking): vertices outside the parent's boundary, overlap with a sibling's box + vertices. */
  private async warnings(tx: Tx, node: HierarchyNode, g: AreaGeometry) {
    const out: { code: string; params: Record<string, unknown> }[] = [];
    const pts = g.type === 'Polygon' ? g.coordinates[0]! : g.coordinates.flatMap((p) => p[0]!);
    if (node.parentId) {
      const parent = await tx.territoryBoundary.findFirst({ where: { nodeId: node.parentId, deletedAt: null } });
      if (parent) {
        const outside = pts.filter(([lng, lat]) => !pointInGeometry(lat, lng, parent.geometry as AreaGeometry)).length;
        if (outside) out.push({ code: 'OUTSIDE_PARENT', params: { parentNodeId: node.parentId, vertices: outside } });
      }
      const box = bboxOf(g);
      const sibs = await tx.$queryRaw<{ node_id: string; code: string }[]>`
        SELECT b.node_id::text, n.code FROM territory_boundaries b JOIN hierarchy_nodes n ON n.id = b.node_id
         WHERE n.parent_id = ${node.parentId}::uuid AND n.id <> ${node.id}::uuid AND b.deleted_at IS NULL AND n.deleted_at IS NULL
           AND b.min_lat <= ${box.maxLat} AND b.max_lat >= ${box.minLat} AND b.min_lng <= ${box.maxLng} AND b.max_lng >= ${box.minLng}`;
      // one query for every candidate sibling (review L2: no N+1); edge crossings + containment (not vertices only)
      const geoms = sibs.length
        ? await tx.territoryBoundary.findMany({
            where: { nodeId: { in: sibs.map((x) => x.node_id) }, deletedAt: null },
            select: { nodeId: true, geometry: true },
          })
        : [];
      const byNode = new Map(geoms.map((x) => [x.nodeId, x.geometry as unknown as AreaGeometry]));
      for (const s of sibs) {
        const sg = byNode.get(s.node_id);
        if (sg && geometriesOverlap(g, sg))
          out.push({ code: 'OVERLAPS_SIBLING', params: { nodeId: s.node_id, code: s.code } });
      }
    }
    return out;
  }

  /** Saves the boundary in the caller's transaction (PUT and import). */
  private async saveIn(
    ctx: Ctx,
    node: HierarchyNode,
    g: AreaGeometry,
    source: string,
    version: number | undefined,
    reason: string,
  ) {
    const { tx, auth } = ctx;
    const cur = await tx.territoryBoundary.findFirst({ where: { nodeId: node.id, deletedAt: null } });
    if (cur && version !== undefined && cur.version !== version)
      throw new AppError('CONFLICT', 'The boundary was changed by someone else. Reload and try again.', {
        reason: 'VERSION_CONFLICT',
        currentVersion: cur.version,
      });
    const b = bboxOf(g);
    const data = {
      geometry: g as unknown as Prisma.InputJsonValue,
      source,
      vertexCount: vertexCount(g),
      areaKm2: areaKm2(g),
      ...b,
      updatedBy: auth.userId,
      updatedAt: new Date(),
    };
    const saved = cur
      ? await tx.territoryBoundary.update({ where: { id: cur.id }, data: { ...data, version: { increment: 1 } } })
      : await tx.territoryBoundary.create({ data: { tenantId: auth.tenantId, nodeId: node.id, ...data } });
    await tx.territoryBoundaryHistory.create({
      data: {
        tenantId: auth.tenantId,
        nodeId: node.id,
        boundaryId: saved.id,
        version: saved.version,
        action: 'SAVED',
        geometry: data.geometry,
        vertexCount: data.vertexCount,
        reason,
        actorUserId: auth.userId,
      },
    });
    return { saved, before: cur };
  }

  async putBoundary(auth: AuthContext, nodeId: string, input: In<typeof BoundaryPutRequest>) {
    const placemarks = input.format === 'KML' && input.kml ? await this.kml(input.kml, 'kml') : null;
    return this.hierarchy.run(auth, async (ctx) => {
      const node = await this.territoryNode(ctx, nodeId, true);
      const g = this.parseInput(input, await this.maxVertices(ctx.tx, auth.tenantId), placemarks);
      const { saved, before } = await this.saveIn(ctx, node, g, input.format, input.version, input.reason);
      const warnings = await this.warnings(ctx.tx, node, g);
      await this.changed(
        ctx.tx,
        auth,
        'territory.boundary_saved',
        saved.id,
        before ? { version: before.version, vertexCount: before.vertexCount } : null,
        { nodeId, version: saved.version, vertexCount: saved.vertexCount, areaKm2: saved.areaKm2 },
        input.reason,
      );
      return { ...this.view(saved, node), warnings };
    });
  }

  deleteBoundary(auth: AuthContext, nodeId: string, input: In<typeof BoundaryDeleteRequest>) {
    return this.hierarchy.run(auth, async (ctx) => {
      await this.territoryNode(ctx, nodeId, true);
      const cur = await ctx.tx.territoryBoundary.findFirst({ where: { nodeId, deletedAt: null } });
      if (!cur) throw new AppError('NOT_FOUND', 'The node has no boundary');
      if (cur.version !== input.version)
        throw new AppError('CONFLICT', 'The boundary was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: cur.version,
        });
      await ctx.tx.territoryBoundary.update({
        where: { id: cur.id },
        data: { deletedAt: new Date(), version: { increment: 1 }, updatedBy: auth.userId },
      });
      await ctx.tx.territoryBoundaryHistory.create({
        data: {
          tenantId: auth.tenantId,
          nodeId,
          boundaryId: cur.id,
          version: cur.version + 1,
          action: 'REMOVED',
          reason: input.reason,
          actorUserId: auth.userId,
        },
      });
      await this.changed(
        ctx.tx,
        auth,
        'territory.boundary_removed',
        cur.id,
        { version: cur.version },
        null,
        input.reason,
      );
      return { nodeId, deleted: true };
    });
  }

  boundaryHistory(auth: AuthContext, nodeId: string) {
    return this.hierarchy.run(auth, async (ctx) => {
      await this.territoryNode(ctx, nodeId, false);
      const rows = await ctx.tx.territoryBoundaryHistory.findMany({
        where: { nodeId },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((r) => ({
        id: r.id,
        version: r.version,
        action: r.action,
        vertexCount: r.vertexCount,
        reason: r.reason,
        actorUserId: r.actorUserId,
        at: r.createdAt.toISOString(),
        geometry: r.geometry as AreaGeometry | null,
      }));
    });
  }

  /**
   * GeoJSON FeatureCollection / KML import: each feature finds its TERRITORY node by `code` (property / ExtendedData)
   * or name; invalid shapes, unknown or out-of-scope nodes are reported per item; valid ones are saved (dryRun = check
   * only). Synchronous (≤ 500 features).
   */
  async importBoundaries(auth: AuthContext, input: In<typeof BoundaryImportRequest>) {
    if (input.format === 'KML' && typeof input.content !== 'string')
      throw invalid('KML text expected', [{ path: 'content', code: 'INVALID' }]);
    const placemarks = input.format === 'KML' ? await this.kml(input.content as string, 'content') : null;
    return this.hierarchy.run(
      auth,
      async (ctx) => {
        const features: { key: string | null; name: string | null; code: string | null; geometry: unknown }[] = [];
        if (placemarks) {
          // Placemarks without a polygon are reported per item (NOT_A_POLYGON from normalizeArea), never dropped
          for (const p of placemarks) features.push({ key: null, name: p.name, code: p.code, geometry: p.geometry });
        } else {
          let c = input.content;
          if (typeof c === 'string') {
            try {
              c = JSON.parse(c) as unknown;
            } catch {
              throw invalid('Not JSON', [{ path: 'content', code: 'INVALID_JSON' }]);
            }
          }
          const fc = c as { type?: string; features?: unknown[] };
          if (fc?.type !== 'FeatureCollection' || !Array.isArray(fc.features))
            throw invalid('A GeoJSON FeatureCollection is expected', [
              { path: 'content', code: 'NOT_A_FEATURE_COLLECTION' },
            ]);
          for (const f of fc.features as { properties?: Record<string, unknown>; geometry?: unknown }[]) {
            const props = f?.properties ?? {};
            const pick = (k: string) => {
              const hit = Object.keys(props).find((x) => x.toLowerCase() === k);
              const v = hit ? props[hit] : null;
              return typeof v === 'string' || typeof v === 'number' ? String(v) : null;
            };
            features.push({ key: null, name: pick('name'), code: pick('code'), geometry: f?.geometry });
          }
        }
        if (!features.length) throw invalid('No polygon features found', [{ path: 'content', code: 'FILE_EMPTY' }]);
        if (features.length > 500)
          throw invalid('At most 500 features per import', [
            { path: 'content', code: 'TOO_MANY_ROWS', params: { max: 500 } },
          ]);
        const max = await this.maxVertices(ctx.tx, auth.tenantId);
        const v = this.hierarchy.visible(auth, PERM.boundaryManage);
        // Only nodes inside the caller's scope are candidates (security L2: out-of-scope = NODE_NOT_FOUND)
        const visibleIds = await ctx.tx.$queryRaw<{ id: string }[]>`
          SELECT n.id::text FROM hierarchy_nodes n
           WHERE n.tree_key = ${TERRITORY_TREE} AND n.deleted_at IS NULL
             AND ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`n.id`)}`;
        const nodes = await ctx.tx.hierarchyNode.findMany({ where: { id: { in: visibleIds.map((r) => r.id) } } });
        // Review L1: a key shared by several nodes (names repeat) is AMBIGUOUS_KEY, never an arbitrary pick
        const byKey = new Map<string, HierarchyNode | null>();
        for (const n of nodes) {
          const k = (input.matchBy === 'code' ? n.code : n.name).toLowerCase();
          byKey.set(k, byKey.has(k) ? null : n);
        }
        const seen = new Set<string>();
        const items = [];
        let saved = 0;
        for (const [index, f] of features.entries()) {
          const key = input.matchBy === 'code' ? f.code : f.name;
          const issues: { code: string; params: Record<string, unknown> }[] = [];
          const node = key ? byKey.get(key.toLowerCase()) : undefined;
          if (!key) issues.push({ code: 'KEY_MISSING', params: { matchBy: input.matchBy } });
          else if (node === null) issues.push({ code: 'AMBIGUOUS_KEY', params: { key } });
          else if (!node) issues.push({ code: 'NODE_NOT_FOUND', params: { key } });
          else if (seen.has(node.id)) issues.push({ code: 'DUPLICATE_IN_FILE', params: { key } });
          const { geometry, issues: gi } = normalizeArea(f.geometry, max);
          issues.push(...gi.map((i: GeoIssue) => ({ code: i.code, params: i.params ?? {} })));
          if (issues.length || !node || !geometry) {
            items.push({ index, key, nodeId: node?.id ?? null, status: 'FAILED' as const, issues, warnings: [] });
            continue;
          }
          seen.add(node.id);
          if (!input.dryRun) await this.saveIn(ctx, node, geometry, input.format, undefined, input.reason);
          const warnings = await this.warnings(ctx.tx, node, geometry);
          if (!input.dryRun) saved++;
          items.push({
            index,
            key,
            nodeId: node.id,
            status: input.dryRun ? ('VALID' as const) : ('SAVED' as const),
            issues: [],
            warnings,
          });
        }
        if (saved)
          await this.changed(
            ctx.tx,
            auth,
            'territory.boundaries_imported',
            null,
            null,
            { saved, features: features.length },
            input.reason,
          );
        return {
          dryRun: input.dryRun,
          features: features.length,
          saved,
          failed: items.filter((i) => i.status === 'FAILED').length,
          items,
        };
      },
      120_000,
    );
  }

  /** TERRITORY nodes (visible to the caller) whose boundary contains the point, deepest first; containing geofences. */
  locate(auth: AuthContext, lat: number, lng: number) {
    return this.hierarchy.run(auth, async (ctx) => {
      const v = await this.hierarchy.treeVisible(auth, TERRITORY_TREE, 'view');
      const nodes = await this.nodesAt(ctx.tx, lat, lng, v);
      // Security M5: only geofences the caller could list (geofence view / manage scope, same predicate as the list);
      // none without a geofence permission or with the geofences module off
      const held = RequestContext.get()?.scopes;
      const gv =
        held && (held.has(PERM.geofenceView) || held.has(PERM.geofenceManage))
          ? this.scope.visible(auth, [PERM.geofenceView, PERM.geofenceManage], 'any')
          : null;
      const geofences = (gv ? await this.geofencesAt(ctx.tx, lat, lng, gv) : []).map((g) => ({
        id: g.id,
        code: g.code,
        name: g.name,
        distanceM:
          g.shape === 'CIRCLE' && g.centerLat !== null && g.centerLng !== null
            ? Math.round(distanceM(lat, lng, g.centerLat, g.centerLng))
            : null,
      }));
      return { lat, lng, nodes, geofences };
    });
  }

  /** Deepest-first nodes containing the point (shared with customers: territory auto-assignment). */
  async nodesAt(tx: Tx, lat: number, lng: number, v?: Parameters<ScopeService['nodeSql']>[0]) {
    const cands = await tx.$queryRaw<{ id: string; node_id: string; code: string; name: string; depth: number }[]>`
      SELECT b.id::text, b.node_id::text, n.code, n.name,
             (SELECT count(*)::int FROM hierarchy_closure c WHERE c.descendant_id = n.id AND c.depth > 0) AS depth
        FROM territory_boundaries b JOIN hierarchy_nodes n ON n.id = b.node_id
       WHERE b.deleted_at IS NULL AND n.deleted_at IS NULL AND n.status = 'ACTIVE'
         AND b.min_lat <= ${lat} AND b.max_lat >= ${lat} AND b.min_lng <= ${lng} AND b.max_lng >= ${lng}
         ${v ? Prisma.sql`AND ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`n.id`)}` : Prisma.empty}`;
    if (!cands.length) return [];
    const bs = await tx.territoryBoundary.findMany({ where: { id: { in: cands.map((c) => c.id) } } });
    const geo = new Map(bs.map((b) => [b.id, b.geometry as AreaGeometry]));
    return cands
      .filter((c) => pointInGeometry(lat, lng, geo.get(c.id)!))
      .sort((a, b) => b.depth - a.depth || (a.code < b.code ? -1 : 1))
      .map((c) => ({ nodeId: c.node_id, code: c.code, name: c.name, depth: c.depth }));
  }

  async geofencesAt(tx: Tx, lat: number, lng: number, v: Visible) {
    const ids = await tx.$queryRaw<{ id: string }[]>`
      SELECT g.id::text FROM geofences g
       WHERE g.deleted_at IS NULL AND g.active
         AND g.min_lat <= ${lat} AND g.max_lat >= ${lat} AND g.min_lng <= ${lng} AND g.max_lng >= ${lng}
         AND (g.territory_node_id IS NULL OR ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`g.territory_node_id`)})`;
    if (!ids.length) return [];
    const rows = await tx.geofence.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
    return rows.filter((g) => geofenceContains(g, lat, lng));
  }

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    entityId: string | null,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity: action.startsWith('geofence') ? 'geofence' : 'territory_boundary',
      entityId: entityId ?? undefined,
      before,
      after,
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: action,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }

  // ───────────────────────────── geofences ─────────────────────────────

  private geofenceView(g: Geofence) {
    return {
      id: g.id,
      code: g.code,
      name: g.name,
      shape: g.shape as 'CIRCLE' | 'POLYGON',
      centerLat: g.centerLat,
      centerLng: g.centerLng,
      radiusM: g.radiusM,
      geometry: (g.geometry as AreaGeometry | null) ?? null,
      bbox: bboxView(g),
      customerId: g.customerId,
      territoryNodeId: g.territoryNodeId,
      active: g.active,
      version: g.version,
      updatedAt: g.updatedAt.toISOString(),
    };
  }

  /** Geofences linked to a node are filtered by the caller's node scope (geofence.record.view); others are org-wide. */
  listGeofences(auth: AuthContext, q: In<typeof GeofencesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, [PERM.geofenceView, PERM.geofenceManage], 'any');
      const like = q.search ? `%${q.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const where = Prisma.sql`WHERE g.deleted_at IS NULL
        AND (g.territory_node_id IS NULL OR ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`g.territory_node_id`)})
        ${like ? Prisma.sql`AND (g.name ILIKE ${like} OR g.code ILIKE ${like})` : Prisma.empty}
        ${q.customerId ? Prisma.sql`AND g.customer_id = ${q.customerId}::uuid` : Prisma.empty}
        ${q.territoryNodeId ? Prisma.sql`AND g.territory_node_id = ${q.territoryNodeId}::uuid` : Prisma.empty}
        ${q.active ? Prisma.sql`AND g.active = ${q.active === 'true'}` : Prisma.empty}`;
      const [{ n: total } = { n: 0 }] = await tx.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM geofences g ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`SELECT g.id::text FROM geofences g ${where}
        ORDER BY g.name, g.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const rows = ids.length ? await tx.geofence.findMany({ where: { id: { in: ids.map((r) => r.id) } } }) : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      return { total, items: ids.map((r) => this.geofenceView(byId.get(r.id)!)) };
    });
  }

  private async liveGeofence(tx: Tx, auth: AuthContext, id: string, keys: string[]) {
    const g = await tx.geofence.findFirst({ where: { id, deletedAt: null } });
    if (!g) throw new AppError('NOT_FOUND', 'Geofence not found');
    if (
      g.territoryNodeId &&
      !(await this.scope.isNodeVisible(tx, this.scope.visible(auth, keys, 'any'), TERRITORY_TREE, g.territoryNodeId))
    )
      throw new AppError('NOT_FOUND', 'Geofence not found');
    return g;
  }

  getGeofence(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) =>
      this.geofenceView(await this.liveGeofence(tx, auth, id, [PERM.geofenceView, PERM.geofenceManage])),
    );
  }

  /** Shape fields → stored columns (400 with issues). */
  private async shapeOf(
    tx: Tx,
    tenantId: string,
    s: {
      shape: string;
      centerLat?: number | null;
      centerLng?: number | null;
      radiusM?: number | null;
      geometry?: unknown;
    },
  ) {
    if (s.shape === 'CIRCLE') {
      const issues = [];
      if (s.centerLat == null) issues.push({ path: 'centerLat', code: 'REQUIRED' });
      if (s.centerLng == null) issues.push({ path: 'centerLng', code: 'REQUIRED' });
      if (s.radiusM == null) issues.push({ path: 'radiusM', code: 'REQUIRED' });
      else if (s.radiusM < GEOFENCE_RADIUS.min || s.radiusM > GEOFENCE_RADIUS.max)
        issues.push({ path: 'radiusM', code: 'OUT_OF_RANGE', params: GEOFENCE_RADIUS });
      if (issues.length) throw invalid('Invalid circle', issues);
      return {
        shape: 'CIRCLE',
        centerLat: s.centerLat!,
        centerLng: s.centerLng!,
        radiusM: s.radiusM!,
        geometry: Prisma.DbNull,
        ...circleBBox(s.centerLat!, s.centerLng!, s.radiusM!),
      };
    }
    const { geometry, issues } = normalizeArea(s.geometry, await this.maxVertices(tx, tenantId));
    if (!geometry || geometry.type !== 'Polygon')
      throw invalid(
        'Invalid polygon',
        issues.length
          ? issues.map((i) => ({ path: 'geometry', code: i.code, params: i.params }))
          : [{ path: 'geometry', code: 'NOT_A_POLYGON' }],
      );
    return {
      shape: 'POLYGON',
      centerLat: null,
      centerLng: null,
      radiusM: null,
      geometry: geometry as unknown as Prisma.InputJsonValue,
      ...bboxOf(geometry),
    };
  }

  private async linkIssues(tx: Tx, auth: AuthContext, customerId?: string | null, nodeId?: string | null) {
    const issues = [];
    if (customerId) {
      // Security L3: a customer link needs the customers module on and the customer inside the caller's
      // customer.record.view scope (an out-of-scope id answers NOT_FOUND, no existence leak)
      const modules = await this.entitlements.enabledModules(auth.tenantId);
      if (!modules.includes('customers')) issues.push({ path: 'customerId', code: 'MODULE_DISABLED' });
      else if (
        !(await tx.customer.findFirst({ where: { id: customerId, deletedAt: null }, select: { id: true } })) ||
        !(await this.scope.isCustomerVisible(tx, this.scope.visible(auth, PERM.customerView), customerId))
      )
        issues.push({ path: 'customerId', code: 'NOT_FOUND' });
    }
    if (nodeId) {
      const n = await tx.hierarchyNode.findFirst({ where: { id: nodeId, deletedAt: null } });
      if (n?.treeKey !== TERRITORY_TREE) issues.push({ path: 'territoryNodeId', code: 'NOT_A_TERRITORY_NODE' });
      else if (
        !(await this.scope.isNodeVisible(tx, this.scope.visible(auth, PERM.geofenceManage), TERRITORY_TREE, nodeId))
      )
        issues.push({ path: 'territoryNodeId', code: 'OUT_OF_SCOPE' });
    }
    if (issues.length) throw invalid('Invalid link', issues);
  }

  async createGeofence(auth: AuthContext, input: In<typeof GeofenceCreateRequest>) {
    try {
      return await this.prisma.withTenant(auth.tenantId, async (tx) => {
        await this.linkIssues(tx, auth, input.customerId, input.territoryNodeId);
        const shape = await this.shapeOf(tx, auth.tenantId, input);
        const g = await tx.geofence.create({
          data: {
            tenantId: auth.tenantId,
            code: input.code,
            name: input.name,
            ...shape,
            customerId: input.customerId ?? null,
            territoryNodeId: input.territoryNodeId ?? null,
            active: input.active,
            createdBy: auth.userId,
            updatedBy: auth.userId,
          },
        });
        const view = this.geofenceView(g);
        await this.changed(tx, auth, 'geofence.created', g.id, null, view, input.reason);
        return view;
      });
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('DUPLICATE', 'A geofence with this code already exists', { field: 'code' });
      throw e;
    }
  }

  updateGeofence(auth: AuthContext, id: string, input: In<typeof GeofenceUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const cur = await this.liveGeofence(tx, auth, id, [PERM.geofenceManage]);
      if (cur.version !== input.version)
        throw new AppError('CONFLICT', 'The geofence was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: cur.version,
        });
      await this.linkIssues(tx, auth, input.customerId, input.territoryNodeId);
      const shapeChanged =
        input.shape !== undefined ||
        input.centerLat !== undefined ||
        input.centerLng !== undefined ||
        input.radiusM !== undefined ||
        input.geometry !== undefined;
      const shape = shapeChanged
        ? await this.shapeOf(tx, auth.tenantId, {
            shape: input.shape ?? cur.shape,
            centerLat: input.centerLat ?? cur.centerLat,
            centerLng: input.centerLng ?? cur.centerLng,
            radiusM: input.radiusM ?? cur.radiusM,
            geometry: input.geometry ?? cur.geometry,
          })
        : {};
      const g = await tx.geofence.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...shape,
          ...(input.customerId !== undefined ? { customerId: input.customerId } : {}),
          ...(input.territoryNodeId !== undefined ? { territoryNodeId: input.territoryNodeId } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          version: { increment: 1 },
          updatedBy: auth.userId,
          updatedAt: new Date(),
        },
      });
      const view = this.geofenceView(g);
      await this.changed(tx, auth, 'geofence.updated', id, this.geofenceView(cur), view, input.reason);
      return view;
    });
  }

  deleteGeofence(auth: AuthContext, id: string, input: { version: number; reason: string }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const cur = await this.liveGeofence(tx, auth, id, [PERM.geofenceManage]);
      if (cur.version !== input.version)
        throw new AppError('CONFLICT', 'The geofence was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: cur.version,
        });
      await tx.geofence.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          active: false,
          version: { increment: 1 },
          updatedBy: auth.userId,
          updatedAt: new Date(),
        },
      });
      await this.changed(tx, auth, 'geofence.deleted', id, this.geofenceView(cur), null, input.reason);
      return { id, deleted: true };
    });
  }
}

export function geofenceContains(
  g: Pick<
    Geofence,
    'shape' | 'centerLat' | 'centerLng' | 'radiusM' | 'geometry' | 'minLat' | 'minLng' | 'maxLat' | 'maxLng'
  >,
  lat: number,
  lng: number,
): boolean {
  if (!inBBox(g, lat, lng)) return false;
  if (g.shape === 'CIRCLE') return distanceM(lat, lng, g.centerLat!, g.centerLng!) <= g.radiusM!;
  return pointInGeometry(lat, lng, g.geometry as AreaGeometry);
}

export { overlaps as bboxOverlaps };
