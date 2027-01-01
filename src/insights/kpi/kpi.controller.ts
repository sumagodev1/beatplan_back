import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { PlainParam, parseOrThrow } from '../../common/validation/parse.js';
import {
  KpiBreakdownRequest,
  KpiDefinitionCreateRequest,
  KpiDefinitionUpdateRequest,
  KpiListQuery,
  KpiPreviewRequest,
  KpiValuesRequest,
} from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission, RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from '../../saas/module-keys.js';
import { CardGate, personOf } from '../card-gate.js';
import { KpiDefinitionsService } from './kpi-definitions.service.js';
import { KpiBreakdownService } from './breakdown.js';
import { KpiValuesService } from './values.js';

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
    private readonly figures: KpiValuesService,
    private readonly gate: CardGate,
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

  @Post('preview')
  @HttpCode(200)
  @RequirePermissions(PERM.kpiDefinitionManage)
  @RequiresModule(REPORTS_MODULE)
  @ApiOperation({
    summary:
      'Value of a definition that is not saved, for one subject and period; also needs a dashboard or report key and ' +
      'the keys of the measures, as /kpis/values. Nothing is stored',
  })
  @ApiZodBody('KpiPreviewRequest')
  @ApiEnvelope('KpiValues')
  async preview(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(KpiPreviewRequest, body);
    const modules = await this.modules(req);
    return this.gate.run(personOf(auth), () => this.figures.preview(auth, authzOf(req), modules, input));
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
  update(@Auth() auth: AuthContext, @Param('code', PlainParam) code: string, @Body() body: unknown) {
    return this.kpis.update(auth, code, parseOrThrow(KpiDefinitionUpdateRequest, body));
  }

  @Get(':code/versions')
  @RequirePermissions(PERM.kpiDefinitionManage)
  @RequiresModule(REPORTS_MODULE)
  @ApiOperation({ summary: 'Versions of a KPI, newest first (append-only)' })
  @ApiEnvelope('KpiDefinitionVersionList')
  versions(@Auth() auth: AuthContext, @Param('code', PlainParam) code: string) {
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
    private readonly figures: KpiValuesService,
    private readonly parts: KpiBreakdownService,
    private readonly gate: CardGate,
  ) {}

  @Get()
  @AuthenticatedOnly()
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({ summary: 'KPIs I may ask for (own=true: about myself, no view key needed), and what is left out' })
  @ApiZodQuery(KpiListQuery)
  @ApiEnvelope('KpiList')
  async list(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(KpiListQuery, query);
    const modules = await modulesOf(this.entitlements, req);
    return this.kpis.visible(auth, authzOf(req), modules, q.own);
  }

  /** Which keys are needed depends on the subject and the figures; the service checks them (§8.2). */
  @Post('values')
  @HttpCode(200)
  @RequireChannel('WEB')
  @AuthenticatedOnly()
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({
    summary:
      'Figures of the organization, a node or a person for a period, with the period before and a trend. One of ' +
      'dashboard.org.view, dashboard.team.view, report.standard.view and the keys of each figure; my own need none',
  })
  @ApiZodBody('KpiValuesRequest')
  @ApiEnvelope('KpiValues')
  async values(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(KpiValuesRequest, body);
    const modules = await modulesOf(this.entitlements, req);
    return this.gate.run(personOf(auth), () => this.figures.values(auth, authzOf(req), modules, input));
  }

  @Post('breakdown')
  @HttpCode(200)
  @RequireChannel('WEB')
  @AuthenticatedOnly()
  @RequiresModule(ACTIVE_SUBSCRIPTION)
  @ApiOperation({
    summary: 'The same figures by the nodes below, by people or by day, with a total; access as for /kpis/values',
  })
  @ApiZodBody('KpiBreakdownRequest')
  @ApiEnvelope('KpiBreakdown')
  async breakdown(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(KpiBreakdownRequest, body);
    const modules = await modulesOf(this.entitlements, req);
    const { belowBase: _, ...answer } = await this.gate.run(personOf(auth), () =>
      this.parts.breakdown(auth, authzOf(req), modules, input),
    );
    return answer;
  }
}

const modulesOf = async (e: EntitlementService, req: GuardedRequest) =>
  new Set(await e.enabledModules(req.beatplan!.tenant!));

/** The same figures on the phone (§8.2): the rules of the web, unchanged. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/kpis')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class MobileKpisController {
  constructor(
    private readonly entitlements: EntitlementService,
    private readonly figures: KpiValuesService,
    private readonly parts: KpiBreakdownService,
    private readonly gate: CardGate,
  ) {}

  @Post('values')
  @HttpCode(200)
  @ApiOperation({ summary: 'As /kpis/values, for the phone' })
  @ApiZodBody('KpiValuesRequest')
  @ApiEnvelope('KpiValues')
  async values(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(KpiValuesRequest, body);
    const modules = await modulesOf(this.entitlements, req);
    return this.gate.run(personOf(auth), () => this.figures.values(auth, authzOf(req), modules, input));
  }

  @Post('breakdown')
  @HttpCode(200)
  @ApiOperation({
    summary: 'As /kpis/breakdown, for the phone',
  })
  @ApiZodBody('KpiBreakdownRequest')
  @ApiEnvelope('KpiBreakdown')
  async breakdown(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(KpiBreakdownRequest, body);
    const modules = await modulesOf(this.entitlements, req);
    const { belowBase: _, ...answer } = await this.gate.run(personOf(auth), () =>
      this.parts.breakdown(auth, authzOf(req), modules, input),
    );
    return answer;
  }
}
