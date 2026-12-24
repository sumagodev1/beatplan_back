import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { KpiDefinitionCreateRequest, KpiDefinitionUpdateRequest, KpiListQuery } from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from '../../saas/module-keys.js';
import { KpiDefinitionsService } from './kpi-definitions.service.js';

export const REPORTS_MODULE = 'reports';

/** PHASE11_CONTRACT §2.3 / §8.2 — KPI definitions of the organization. */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('admin/kpi-definitions')
@SkipDevice()
export class KpiDefinitionsController {
  constructor(
    private readonly kpis: KpiDefinitionsService,
    private readonly entitlements: EntitlementService,
  ) {}

  /**
   * Two ways in, each with its own module: targets (`target.record.*`) or the KPI settings (`kpi.definition.manage`,
   * module reports). A key of a module that is off is not among the caller's permissions, so the guard already needs
   * one complete pair; the check here only names the module when none is on.
   */
  @Get()
  @RequireAnyPermission(PERM.targetView, PERM.targetEdit, PERM.kpiDefinitionManage)
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({ summary: 'KPI definitions: formula, version, day it starts, derived view keys and modules' })
  @ApiEnvelope('KpiDefinitionList')
  list(@Auth() auth: AuthContext) {
    return this.kpis.list(auth);
  }

  @Get('measures')
  @RequirePermissions(PERM.kpiDefinitionManage)
  @RequiresModule(REPORTS_MODULE)
  @ApiOperation({ summary: 'Measures an own KPI can use, with the fields of the visit forms and the visit outcomes' })
  @ApiEnvelope('KpiMeasureCatalogue')
  async measures(@Auth() auth: AuthContext, @Req() req: GuardedRequest) {
    return this.kpis.measures(auth, await this.modules(req));
  }

  @Post()
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.kpiDefinitionManage)
  @RequiresModule(REPORTS_MODULE)
  @ApiOperation({ summary: 'Add an own KPI (code x_…, at most 50) from the measure catalogue' })
  @ApiZodBody('KpiDefinitionCreateRequest')
  @ApiEnvelope('KpiDefinitionRow')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.kpis.create(auth, parseOrThrow(KpiDefinitionCreateRequest, body));
  }

  @Patch(':code')
  @RequirePermissions(PERM.kpiDefinitionManage)
  @RequiresModule(REPORTS_MODULE)
  @ApiOperation({
    summary:
      'Change a KPI: labels, order and state at once; formula, direction and thresholds as a new version from ' +
      'effectiveFrom (today or later) or restateFrom (first of a month, at most 13 months back, with a reason)',
  })
  @ApiZodBody('KpiDefinitionUpdateRequest')
  @ApiEnvelope('KpiDefinitionRow')
  update(@Auth() auth: AuthContext, @Param('code') code: string, @Body() body: unknown) {
    return this.kpis.update(auth, code, parseOrThrow(KpiDefinitionUpdateRequest, body));
  }

  @Get(':code/versions')
  @RequirePermissions(PERM.kpiDefinitionManage)
  @RequiresModule(REPORTS_MODULE)
  @ApiOperation({ summary: 'Versions of a KPI, newest first (append-only)' })
  @ApiEnvelope('KpiDefinitionVersionList')
  versions(@Auth() auth: AuthContext, @Param('code') code: string) {
    return this.kpis.versions(auth, code);
  }

  private async modules(req: GuardedRequest) {
    return new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
  }
}

/** The KPIs somebody may ask for: every signed-in person, the answer depends on their keys (§8.2). */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('kpis')
@SkipDevice()
export class KpisController {
  constructor(
    private readonly kpis: KpiDefinitionsService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get()
  @AuthenticatedOnly()
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({ summary: 'KPIs I may ask for (own=true: about myself, no view key needed), and what is left out' })
  @ApiZodQuery(KpiListQuery)
  @ApiEnvelope('KpiList')
  async list(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(KpiListQuery, query);
    const modules = new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
    return this.kpis.visible(auth, authzOf(req), modules, q.own);
  }
}
