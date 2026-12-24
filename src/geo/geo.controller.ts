import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  BoundariesQuery,
  BoundaryDeleteRequest,
  BoundaryImportRequest,
  BoundaryPutRequest,
  GeofenceCreateRequest,
  GeofencesQuery,
  GeofenceUpdateRequest,
  LocateQuery,
} from '../contracts/geo.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ACTIVE_SUBSCRIPTION } from '../saas/module-keys.js';
import { TerritoryGeoService } from './territory-geo.service.js';

const TREE_VIEW = [PERM.territoryView, PERM.hierarchyView] as const;
const GEOFENCE_READ = [PERM.geofenceView, PERM.geofenceManage] as const;
const VersionedReason = z
  .object({ version: z.number().int().min(1), reason: z.string().trim().min(1).max(500) })
  .strict();

/** PHASE7_CONTRACT §3 / §11.4 — territory boundaries (GeoJSON / KML), point lookup, geofences (core, no module). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class GeoController {
  constructor(private readonly s: TerritoryGeoService) {}

  @Get('territories/boundaries')
  @RequireAnyPermission(...TREE_VIEW)
  @ApiOperation({
    summary: 'Boundaries of the TERRITORY nodes in the caller’s scope (map); filter by subtree / viewport',
  })
  @ApiQuery({ name: 'rootNodeId', required: false })
  @ApiQuery({ name: 'bbox', required: false, description: 'minLng,minLat,maxLng,maxLat' })
  @ApiQuery({ name: 'geometry', required: false, enum: ['full', 'none'] })
  @ApiQuery({ name: 'depth', required: false, description: 'levels below rootNodeId (1 = children only)' })
  @ApiQuery({ name: 'nodeIds', required: false, description: 'comma-separated node ids (≤ 200)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('TerritoryBoundaryList', { paginated: true })
  async boundaries(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(BoundariesQuery, query);
    const r = await this.s.listBoundaries(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('territories/boundaries/import')
  @HttpCode(200)
  @RequirePermissions(PERM.boundaryManage)
  @ApiOperation({ summary: 'Import a GeoJSON FeatureCollection / KML (features → nodes by code or name; dryRun)' })
  @ApiZodBody('BoundaryImportRequest')
  @ApiEnvelope('BoundaryImportResult')
  importBoundaries(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.importBoundaries(auth, parseOrThrow(BoundaryImportRequest, body));
  }

  @Get('territories/locate')
  @RequireAnyPermission(...TREE_VIEW)
  @ApiOperation({ summary: 'TERRITORY nodes (deepest first) and active geofences containing a point' })
  @ApiQuery({ name: 'lat', required: true })
  @ApiQuery({ name: 'lng', required: true })
  @ApiEnvelope('LocateResult')
  locate(@Auth() auth: AuthContext, @Query() q: unknown) {
    const p = parseOrThrow(LocateQuery, q);
    return this.s.locate(auth, p.lat, p.lng);
  }

  @Get('territories/:nodeId/boundary')
  @RequireAnyPermission(...TREE_VIEW)
  @ApiOperation({ summary: 'Boundary of a TERRITORY node (null when none)' })
  @ApiEnvelope('TerritoryBoundary', { nullable: true })
  boundary(@Auth() auth: AuthContext, @Param('nodeId') nodeId: string) {
    return this.s.getBoundary(auth, uuidParam(nodeId));
  }

  @Put('territories/:nodeId/boundary')
  @RequirePermissions(PERM.boundaryManage)
  @ApiOperation({
    summary:
      'Save the boundary (GeoJSON / drawn / KML; closed rings, no self-intersection, ≤ geo.maxVertices) — warnings: ' +
      'OUTSIDE_PARENT, OVERLAPS_SIBLING',
  })
  @ApiZodBody('BoundaryPutRequest')
  @ApiEnvelope('BoundarySaveResult')
  putBoundary(@Auth() auth: AuthContext, @Param('nodeId') nodeId: string, @Body() body: unknown) {
    return this.s.putBoundary(auth, uuidParam(nodeId), parseOrThrow(BoundaryPutRequest, body));
  }

  @Delete('territories/:nodeId/boundary')
  @RequirePermissions(PERM.boundaryManage)
  @ApiZodBody('BoundaryDeleteRequest')
  @ApiEnvelope('BoundaryDeleted')
  deleteBoundary(@Auth() auth: AuthContext, @Param('nodeId') nodeId: string, @Body() body: unknown) {
    return this.s.deleteBoundary(auth, uuidParam(nodeId), parseOrThrow(BoundaryDeleteRequest, body));
  }

  @Get('territories/:nodeId/boundary/history')
  @RequireAnyPermission(...TREE_VIEW)
  @ApiOperation({ summary: 'Saved / removed versions of the node’s boundary (newest first)' })
  @ApiEnvelope('BoundaryHistory')
  boundaryHistory(@Auth() auth: AuthContext, @Param('nodeId') nodeId: string) {
    return this.s.boundaryHistory(auth, uuidParam(nodeId));
  }

  // ── geofences ──
  @Get('geofences')
  @RequireAnyPermission(...GEOFENCE_READ)
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiQuery({ name: 'territoryNodeId', required: false })
  @ApiQuery({ name: 'active', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('GeofenceList', { paginated: true })
  async geofences(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(GeofencesQuery, query);
    const r = await this.s.listGeofences(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('geofences')
  @HttpCode(200)
  @RequirePermissions(PERM.geofenceManage)
  @ApiOperation({
    summary: 'Create a geofence: CIRCLE (center + radius 50–5000 m) or POLYGON; linked to a customer or node',
  })
  @ApiZodBody('GeofenceCreateRequest')
  @ApiEnvelope('Geofence')
  createGeofence(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.createGeofence(auth, parseOrThrow(GeofenceCreateRequest, body));
  }

  @Get('geofences/:id')
  @RequireAnyPermission(...GEOFENCE_READ)
  @ApiEnvelope('Geofence')
  geofence(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.getGeofence(auth, uuidParam(id));
  }

  @Patch('geofences/:id')
  @RequirePermissions(PERM.geofenceManage)
  @ApiZodBody('GeofenceUpdateRequest')
  @ApiEnvelope('Geofence')
  updateGeofence(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.updateGeofence(auth, uuidParam(id), parseOrThrow(GeofenceUpdateRequest, body));
  }

  @Delete('geofences/:id')
  @RequirePermissions(PERM.geofenceManage)
  @ApiZodBody('VersionedReasonRequest')
  @ApiEnvelope('GeofenceDeleted')
  deleteGeofence(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.deleteGeofence(auth, uuidParam(id), parseOrThrow(VersionedReason, body));
  }
}
