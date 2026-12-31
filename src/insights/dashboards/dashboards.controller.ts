import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequestContext } from '../../common/context/request-context.js';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { RequireChannel } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { PlainParam, parseOrThrow, uuidParam } from '../../common/validation/parse.js';
import {
  DashboardChoiceRequest,
  DashboardResetRequest,
  DashboardTemplateUpdateRequest,
  MobileDashboardQuery,
  WidgetDataRequest,
} from '../../contracts/dashboards.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from '../../saas/module-keys.js';
import { DashboardAdminService } from './dashboard-admin.service.js';
import { type Caller, DashboardsService } from './dashboards.service.js';

/** The signed-in person with the channel of their session: the phone gets its own dashboards from the same routes. */
const callerOf = async (e: EntitlementService, auth: AuthContext, req: GuardedRequest): Promise<Caller> => ({
  auth,
  authz: authzOf(req),
  modules: new Set(await e.enabledModules(req.beatplan!.tenant!)),
  channel: RequestContext.get()?.channel === 'MOBILE' ? 'MOBILE' : 'WEB',
});

/** PHASE11_CONTRACT §3, §8.2 — my dashboards. Which cards I get is decided card by card (keys, module, scope). */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('dashboards')
@AuthenticatedOnly()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class DashboardsController {
  constructor(
    private readonly dashboards: DashboardsService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Dashboards that fit me; the first one is my default' })
  @ApiEnvelope('DashboardList')
  async list(@Auth() auth: AuthContext, @Req() req: GuardedRequest) {
    return this.dashboards.list(await callerOf(this.entitlements, auth, req));
  }

  @Get(':key')
  @ApiOperation({ summary: 'Layout of one dashboard: only cards I may see, in my order, with my period' })
  @ApiEnvelope('DashboardLayout')
  async layout(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('key', PlainParam) key: string) {
    return this.dashboards.layout(await callerOf(this.entitlements, auth, req), key);
  }

  @Post('widgets/:id/data')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Data of one card. Settings are never sent. 404 when the card is not mine, or a chosen id is not in the scope of ' +
      'its keys; filters that the card cannot use come back in filterIgnored',
  })
  @ApiZodBody('WidgetDataRequest')
  @ApiEnvelope('WidgetData')
  async data(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parseOrThrow(WidgetDataRequest, body);
    return this.dashboards.data(await callerOf(this.entitlements, auth, req), uuidParam(id), input);
  }

  @Put(':key/me')
  @ApiOperation({ summary: 'My choice: hidden cards, order, period; the complete choice replaces the one before' })
  @ApiZodBody('DashboardChoiceRequest')
  @ApiEnvelope('DashboardLayout')
  async choose(
    @Auth() auth: AuthContext,
    @Req() req: GuardedRequest,
    @Param('key', PlainParam) key: string,
    @Body() body: unknown,
  ) {
    const input = parseOrThrow(DashboardChoiceRequest, body);
    return this.dashboards.choose(await callerOf(this.entitlements, auth, req), key, input);
  }
}

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/dashboard')
export class MobileDashboardController {
  constructor(
    private readonly dashboards: DashboardsService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get()
  @RequireChannel('MOBILE')
  @RequireAnyPermission(PERM.mobileAccess)
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({ summary: 'Layout and data of all cards in one answer; a card that failed has its error code' })
  @ApiZodQuery(MobileDashboardQuery)
  @ApiEnvelope('MobileDashboard')
  async get(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(MobileDashboardQuery, query);
    return this.dashboards.phone(await callerOf(this.entitlements, auth, req), q);
  }
}

/** §3.4 — the dashboards of the organization. */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('admin/dashboards')
@RequireChannel('WEB')
@RequirePermissions(PERM.dashboardTemplateManage)
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class DashboardAdminController {
  constructor(private readonly dashboards: DashboardAdminService) {}

  @Get()
  @ApiOperation({ summary: 'Dashboards of the organization, by priority' })
  @ApiEnvelope('DashboardTemplateList')
  list(@Auth() auth: AuthContext) {
    return this.dashboards.list(auth);
  }

  @Get(':key')
  @ApiOperation({ summary: 'One dashboard with its cards and the catalogue of cards that can be added' })
  @ApiEnvelope('DashboardTemplate')
  get(@Auth() auth: AuthContext, @Param('key', PlainParam) key: string) {
    return this.dashboards.get(auth, key);
  }

  @Patch(':key')
  @ApiOperation({ summary: 'Change name, state and cards; the complete list of cards; version + reason, audited' })
  @ApiZodBody('DashboardTemplateUpdateRequest')
  @ApiEnvelope('DashboardTemplate')
  update(@Auth() auth: AuthContext, @Param('key', PlainParam) key: string, @Body() body: unknown) {
    return this.dashboards.update(auth, key, parseOrThrow(DashboardTemplateUpdateRequest, body));
  }

  @Post(':key/reset')
  @HttpCode(200)
  @ApiOperation({ summary: 'Back to the default; version + reason, audited' })
  @ApiZodBody('DashboardResetRequest')
  @ApiEnvelope('DashboardTemplate')
  reset(@Auth() auth: AuthContext, @Param('key', PlainParam) key: string, @Body() body: unknown) {
    return this.dashboards.reset(auth, key, parseOrThrow(DashboardResetRequest, body));
  }
}
