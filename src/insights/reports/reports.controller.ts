import { Body, Controller, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { PlainParam, parseOrThrow } from '../../common/validation/parse.js';
import { ReportRunRequest, ReportSettingsRequest } from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodBody } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { REPORTS_MODULE } from '../kpi/kpi.controller.js';
import { ViewsService } from '../builder/views.service.js';
import { ReportSettingsService } from './report-settings.service.js';
import { ReportsService } from './reports.service.js';

/** PHASE11_CONTRACT §4 / §8.2 — standard reports. The keys of each report are checked by the service (its definition). */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('reports')
@SkipDevice()
@RequireChannel('WEB')
@RequirePermissions(PERM.reportStandardView)
@RequiresModule(REPORTS_MODULE)
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly entitlements: EntitlementService,
    private readonly views: ViewsService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Reports I may open, in the order to show, with their headings, and the shared and system views (B8)',
  })
  @ApiEnvelope('ReportList')
  async list(@Auth() auth: AuthContext, @Req() req: GuardedRequest) {
    const modules = await this.modules(req);
    const list = await this.reports.list(auth, authzOf(req), modules);
    return { ...list, views: await this.views.catalogue(auth, authzOf(req), modules) };
  }

  @Get(':code')
  @ApiOperation({
    summary:
      'Columns, filters, order and default period of a report. 404: unknown, not available or hidden by the ' +
      'organization; 403 FORBIDDEN or MODULE_NOT_ENABLED: a key or module is missing',
  })
  @ApiEnvelope('ReportDefinition')
  async definition(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('code', PlainParam) code: string) {
    return this.reports.definition(auth, authzOf(req), await this.modules(req), code);
  }

  @Post(':code/run')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'One page of a report with totals of all its rows, figures above it and a chart. Errors as the definition; an ' +
      'id out of my scope 404; 503 REPORT_TIMEOUT: narrow the filters or export it; 429 RATE_LIMITED TOO_MANY_RUNNING: wait for the other runs',
  })
  @ApiZodBody('ReportRunRequest')
  @ApiEnvelope('ReportResult')
  async run(
    @Auth() auth: AuthContext,
    @Req() req: GuardedRequest,
    @Param('code', PlainParam) code: string,
    @Body() body: unknown,
  ) {
    const input = parseOrThrow(ReportRunRequest, body);
    return this.reports.run(auth, authzOf(req), await this.modules(req), code, input);
  }

  private async modules(req: GuardedRequest) {
    return new Set(await this.entitlements.enabledModules(req.beatplan!.tenant!));
  }
}

/** What the organization makes of the standard reports. */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('admin/reports')
@SkipDevice()
@RequireChannel('WEB')
@RequirePermissions(PERM.dashboardTemplateManage)
@RequiresModule(REPORTS_MODULE)
export class ReportSettingsController {
  constructor(private readonly settings: ReportSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'All reports of the platform with the settings of the organization, hidden ones too' })
  @ApiEnvelope('ReportSettingsList')
  list(@Auth() auth: AuthContext) {
    return this.settings.list(auth);
  }

  @Patch(':code')
  @Idempotent()
  @ApiOperation({
    summary:
      'Hide a report, or change its default columns and period (null = as the platform). 409 CONFLICT on version',
  })
  @ApiZodBody('ReportSettingsRequest')
  @ApiEnvelope('ReportSettings')
  update(@Auth() auth: AuthContext, @Param('code', PlainParam) code: string, @Body() body: unknown) {
    return this.settings.update(auth, code, parseOrThrow(ReportSettingsRequest, body));
  }
}
