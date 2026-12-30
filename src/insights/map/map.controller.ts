import { Controller, Get, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { MapQuery } from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from '../../saas/module-keys.js';
import { CardGate, personOf } from '../card-gate.js';
import { MapService } from './map.service.js';

const MAP_SUMMARY =
  'Map layers in a box (bbox=minLng,minLat,maxLng,maxLat) for a day, of a node or a person: points up to 2 000, ' +
  'above that grid clusters; territories and geofences as shapes; beats as their customers in order; objects ' +
  'without a position for the list. Each layer needs its own view key and module (one left out is in `omitted`). ' +
  'Check-in positions of other people are logged (location access)';

@ApiTags('insights')
@ApiBearerAuth()
@Controller('insights/map')
@SkipDevice()
@RequireChannel('WEB')
@AuthenticatedOnly()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class MapController {
  constructor(
    private readonly maps: MapService,
    private readonly entitlements: EntitlementService,
    private readonly gate: CardGate,
  ) {}

  @Get()
  @ApiOperation({ summary: MAP_SUMMARY })
  @ApiZodQuery(MapQuery)
  @ApiEnvelope('MapAnswer')
  async get(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(MapQuery, query);
    const modules = new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
    return this.gate.run(personOf(auth), () => this.maps.map(auth, authzOf(req), modules, q));
  }
}

/** The same map on the phone (§8.2): the rules of the web, unchanged. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/map')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class MobileMapController {
  constructor(
    private readonly maps: MapService,
    private readonly entitlements: EntitlementService,
    private readonly gate: CardGate,
  ) {}

  @Get()
  @ApiOperation({ summary: 'As /insights/map, for the phone' })
  @ApiZodQuery(MapQuery)
  @ApiEnvelope('MapAnswer')
  async get(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(MapQuery, query);
    const modules = new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
    return this.gate.run(personOf(auth), () => this.maps.map(auth, authzOf(req), modules, q));
  }
}
