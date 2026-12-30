import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, PlatformRoles, PlatformRoute, RequireChannel } from '../common/decorators/route-flags.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { MapSettingsUpdate, RoadPathQuery, RouteSharingRequest, TenantMapSettingsUpdate } from '../contracts/maps.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PlatformTenantRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { TRACKING_MODULE } from '../tracking/tracking.service.js';
import { MapSettingsService } from './map-settings.service.js';
import { RoadsService } from './roads.service.js';

/** Super Admin: the default map keys and those of one organization. Keys are write-only. */
@ApiTags('platform-maps')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformMapsController {
  constructor(private readonly settings: MapSettingsService) {}

  @Get('map-settings')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Default map keys (last four characters only), region and Roads limit' })
  @ApiEnvelope('MapSettings')
  platform() {
    return this.settings.platform();
  }

  @Patch('map-settings')
  @ApiOperation({
    summary: 'Change the defaults; a key left out stays, null removes it (409 CONFLICT VERSION_CONFLICT)',
  })
  @ApiZodBody('MapSettingsUpdate')
  @ApiEnvelope('MapSettings')
  updatePlatform(@PlatformAuth() ctx: PlatformAuthContext, @Body() body: unknown) {
    return this.settings.updatePlatform(parseOrThrow(MapSettingsUpdate, body), ctx.platformUserId);
  }

  @Get('tenants/:id/map-settings')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Own map keys of an organization, which key it uses, Google Roads switch and usage today' })
  @ApiEnvelope('TenantMapSettings')
  tenant(@Param('id') id: string) {
    return this.settings.tenant(uuidParam(id));
  }

  @Patch('tenants/:id/map-settings')
  @ApiOperation({
    summary: 'Change own keys / Google Roads of an organization (Roads needs both keys: 400 issue KEY_REQUIRED)',
  })
  @ApiZodBody('TenantMapSettingsUpdate')
  @ApiEnvelope('TenantMapSettings')
  updateTenant(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.settings.updateTenant(uuidParam(id), parseOrThrow(TenantMapSettingsUpdate, body), ctx.platformUserId);
  }
}

/** The web client's map: the browser key for people who may open a screen with a map. */
@ApiTags('maps')
@ApiBearerAuth()
@Controller('admin/maps')
@RequireChannel('WEB')
export class MapsController {
  constructor(
    private readonly settings: MapSettingsService,
    private readonly roads: RoadsService,
  ) {}

  @Get('config')
  @RequireAnyPermission(
    PERM.gpsLiveView,
    PERM.gpsTimelineView,
    PERM.customerView,
    PERM.visitView,
    PERM.beatView,
    PERM.planView,
    PERM.territoryView,
    PERM.attendanceView,
    PERM.orgProfileView,
  )
  @ApiOperation({ summary: 'Which map to draw and its browser key' })
  @ApiEnvelope('MapConfig')
  config(@Auth() auth: AuthContext) {
    return this.settings.webConfig(auth.tenantId);
  }

  @Get('road-path')
  @RequirePermissions(PERM.gpsTimelineView)
  @RequiresModule(TRACKING_MODULE)
  @ApiOperation({
    summary:
      'Day route on the roads (picture only, written to location_access_audit). PENDING = queued now, ask again later',
  })
  @ApiZodQuery(RoadPathQuery)
  @ApiEnvelope('RoadPathAnswer')
  roadPath(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.roads.path(auth, parseOrThrow(RoadPathQuery, q));
  }
}

/** The employee's own answer about sending the route to Google; tracking itself does not depend on it. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/tracking/route-sharing')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
// no @RequiresModule: a no is taken also while tracking is switched off (then there is nothing to say yes to)
export class MobileRouteSharingController {
  constructor(
    private readonly roads: RoadsService,
    private readonly gates: GatesService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Whether my organization uses Google Roads, and my answer' })
  @ApiEnvelope('RouteSharingState')
  async state(@Auth() auth: AuthContext, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.tracking));
    return this.roads.sharing(auth);
  }

  @Post()
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['forUserId'] })
  @ApiOperation({
    summary:
      'Agree or decline; declining deletes the stored road lines and is always taken; agreeing: 400 issue STALE_VERSION, 409 NOT_AVAILABLE',
  })
  @ApiZodBody('RouteSharingRequest')
  @ApiEnvelope('RouteSharingState')
  async answer(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.tracking));
    const v = req.headers['x-app-version'];
    return this.roads.answer(
      auth,
      parseOrThrow(RouteSharingRequest, body),
      typeof v === 'string' ? v.slice(0, 32) : null,
    );
  }
}
