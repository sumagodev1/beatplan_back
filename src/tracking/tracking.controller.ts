import { Body, Controller, Get, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { parseOrThrow } from '../common/validation/parse.js';
import {
  GeofenceEventsQuery,
  LocationAccessAuditQuery,
  TrackingAlertsQuery,
  TrackingBatch,
  TrackingComplianceQuery,
  TrackingConsentRequest,
  TrackingDistanceQuery,
  TrackingLiveQuery,
  TrackingTimelineQuery,
} from '../contracts/tracking.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { TrackingAdminService } from './tracking-admin.service.js';
import { TRACKING_MODULE, TrackingService } from './tracking.service.js';

const meta = (req: Request) => ({
  ip: req.ip ?? null,
  appVersion: typeof req.headers['x-app-version'] === 'string' ? req.headers['x-app-version'].slice(0, 32) : null,
});

/** PHASE9_CONTRACT §5.1 / §5.2 — the phone's tracking: config, consent, GPS batches (gate mobile.tracking). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/tracking')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(TRACKING_MODULE)
export class MobileTrackingController {
  constructor(
    private readonly tracking: TrackingService,
    private readonly gates: GatesService,
    private readonly admin: TrackingAdminService,
  ) {}

  /** Phase 10 (PHASE10_CONTRACT §7.2): the manager's map on the phone — same service, scope and access audit (channel MOBILE). */
  @Get('live')
  @RequirePermissions(PERM.gpsLiveView)
  @ApiOperation({
    summary: 'Live positions of the field employees in my scope (gps.live.view; written to location_access_audit)',
  })
  @ApiZodQuery(TrackingLiveQuery)
  @ApiEnvelope('LivePosition', { array: true })
  live(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.live(auth, parseOrThrow(TrackingLiveQuery, q));
  }

  @Get('timeline')
  @RequirePermissions(PERM.gpsTimelineView)
  @ApiOperation({
    summary:
      'Day timeline of one employee in my scope: points, stops, visits, gaps (gps.timeline.view; written to location_access_audit)',
  })
  @ApiZodQuery(TrackingTimelineQuery)
  @ApiEnvelope('TrackingTimeline')
  timeline(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.timeline(auth, parseOrThrow(TrackingTimelineQuery, q));
  }

  @Get('config')
  @ApiOperation({ summary: 'My tracking policy, whether tracking is on now (and why not), consent state' })
  @ApiEnvelope('TrackingConfig')
  async config(@Auth() auth: AuthContext, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.tracking));
    return this.tracking.config(auth);
  }

  @Post('consent')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['forUserId'] })
  @ApiOperation({
    summary:
      'Accept the background-location disclosure for the current text version + tracking policy hash (400 VALIDATION_FAILED issue STALE_VERSION)',
  })
  @ApiZodBody('TrackingConsentRequest')
  @ApiEnvelope('TrackingConsentState')
  async consent(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.tracking));
    return this.tracking.consent(auth, parseOrThrow(TrackingConsentRequest, body), meta(req));
  }

  @Post('batches')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['deviceTime', 'forUserId'] })
  @ApiOperation({
    summary:
      'Upload a batch of GPS samples (Idempotency-Key = batchId). Samples outside the work window are dropped and counted, never stored. 403 CONSENT_REQUIRED; 409 PERSON_MISMATCH',
  })
  @ApiZodBody('TrackingBatch')
  @ApiEnvelope('TrackingBatchResult')
  async batch(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.tracking));
    return this.tracking.ingest(auth, parseOrThrow(TrackingBatch, body));
  }
}

/** PHASE9_CONTRACT §5.3 — tracking reads (every read writes location_access_audit). */
@ApiTags('tracking')
@ApiBearerAuth()
@Controller('admin/tracking')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(TRACKING_MODULE)
export class TrackingAdminController {
  constructor(private readonly admin: TrackingAdminService) {}

  @Get('live')
  @RequirePermissions(PERM.gpsLiveView)
  @ApiOperation({
    summary: 'Live positions of the field employees in my scope (WebSocket: tracking.subscribe → tracking.position)',
  })
  @ApiZodQuery(TrackingLiveQuery)
  @ApiEnvelope('LivePosition', { array: true })
  live(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.live(auth, parseOrThrow(TrackingLiveQuery, q));
  }

  @Get('timeline')
  @RequirePermissions(PERM.gpsTimelineView)
  @ApiOperation({
    summary: 'Day timeline of one employee: filtered points, stops, visits, geofence events, distance, gaps',
  })
  @ApiZodQuery(TrackingTimelineQuery)
  @ApiEnvelope('TrackingTimeline')
  timeline(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.timeline(auth, parseOrThrow(TrackingTimelineQuery, q));
  }

  @Get('distance')
  @RequirePermissions(PERM.gpsTimelineView)
  @ApiOperation({ summary: 'Daily distance of one employee (≤ 62 days): stored summary or computed now' })
  @ApiZodQuery(TrackingDistanceQuery)
  @ApiEnvelope('TrackingDistanceRow', { array: true })
  distance(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.distance(auth, parseOrThrow(TrackingDistanceQuery, q));
  }

  @Get('geofence-events')
  @RequirePermissions(PERM.gpsTimelineView)
  @ApiOperation({ summary: 'Geofence ENTER / EXIT events of the employees in my scope' })
  @ApiZodQuery(GeofenceEventsQuery)
  @ApiEnvelope('GeofenceEventRow', { paginated: true, array: true })
  geofenceEvents(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.geofenceEvents(auth, parseOrThrow(GeofenceEventsQuery, q));
  }

  @Get('alerts')
  @RequirePermissions(PERM.gpsAlertView)
  @ApiOperation({ summary: 'Tracking alerts (MOCK_LOCATION, OFFLINE, GPS_OFF) of the employees in my scope' })
  @ApiZodQuery(TrackingAlertsQuery)
  @ApiEnvelope('TrackingAlertRow', { paginated: true, array: true })
  alerts(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.alerts(auth, parseOrThrow(TrackingAlertsQuery, q));
  }

  @Get('compliance')
  @RequireAnyPermission(PERM.gpsLiveView, PERM.gpsAlertView)
  @ApiOperation({
    summary: 'Tracking compliance per employee for a day: consent, OS permission, coverage, mock samples',
  })
  @ApiZodQuery(TrackingComplianceQuery)
  @ApiEnvelope('TrackingComplianceRow', { paginated: true, array: true })
  compliance(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.compliance(auth, parseOrThrow(TrackingComplianceQuery, q));
  }

  @Get('access-audit')
  @RequirePermissions(PERM.auditView)
  @ApiOperation({ summary: 'Who looked at whose location data (location_access_audit)' })
  @ApiZodQuery(LocationAccessAuditQuery)
  @ApiEnvelope('LocationAccessAuditRow', { paginated: true, array: true })
  accessAudit(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.accessAudit(auth, parseOrThrow(LocationAccessAuditQuery, q));
  }
}
