import { Controller, Get, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { RequireChannel } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { FilterOptionsQuery } from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from '../../saas/module-keys.js';
import { FilterOptionsService } from './filter-options.service.js';

@ApiTags('insights')
@ApiBearerAuth()
@Controller('insights/filter-options')
export class FilterOptionsController {
  constructor(
    private readonly filters: FilterOptionsService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get()
  @RequireChannel('WEB')
  @AuthenticatedOnly()
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({
    summary:
      'Options of a filter of one screen: only what its figures accept, by the keys of that screen. ' +
      'available=false: my scope can never open this kind, leave the filter out',
  })
  @ApiZodQuery(FilterOptionsQuery)
  @ApiEnvelope('FilterOptions')
  async options(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(FilterOptionsQuery, query);
    const modules = new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
    return this.filters.options(auth, authzOf(req), modules, q);
  }
}

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/filter-options')
export class MobileFilterOptionsController {
  constructor(
    private readonly filters: FilterOptionsService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get()
  @RequireChannel('MOBILE')
  @RequireAnyPermission(PERM.mobileAccess)
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({ summary: 'As /insights/filter-options, for the phone' })
  @ApiZodQuery(FilterOptionsQuery)
  @ApiEnvelope('FilterOptions')
  async options(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(FilterOptionsQuery, query);
    const modules = new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
    return this.filters.options(auth, authzOf(req), modules, q);
  }
}
