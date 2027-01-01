import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { PlainParam, parseOrThrow } from '../../common/validation/parse.js';
import { BuilderQueryRequest, BuilderValuesQuery } from '../../contracts/builder.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { BuilderService } from './builder.service.js';
import { BUILDER_MODULE } from './catalogue.js';

export const modulesOf = async (e: EntitlementService, req: GuardedRequest) =>
  new Set(await e.enabledModules(req.beatplan!.tenant!));

/**
 * PHASE11_CONTRACT §5, §8.2 — the report builder: datasets, values and the preview. The keys of each dataset and field
 * are checked by the service (the catalogue). Registered before ReportsController, whose `GET /reports/:code` would
 * otherwise take these addresses.
 */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('reports')
@SkipDevice()
@RequireChannel('WEB')
@RequirePermissions(PERM.reportBuilderUse)
@RequiresModule(BUILDER_MODULE)
export class BuilderController {
  constructor(
    private readonly builder: BuilderService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get('datasets')
  @ApiOperation({ summary: 'Datasets I may build reports on, in the order to show' })
  @ApiEnvelope('BuilderDatasetList')
  async list(@Auth() auth: AuthContext, @Req() req: GuardedRequest) {
    return this.builder.list(auth, authzOf(req), await modulesOf(this.entitlements, req));
  }

  @Get('datasets/:key')
  @ApiOperation({
    summary:
      'Fields of a dataset that I may use, with their operators, aggregates and sensitivity. 404: unknown; 403 ' +
      'FORBIDDEN or MODULE_NOT_ENABLED: a key or module of the dataset is missing',
  })
  @ApiEnvelope('BuilderDataset')
  async describe(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('key', PlainParam) key: string) {
    return this.builder.describe(auth, authzOf(req), await modulesOf(this.entitlements, req), key);
  }

  @Get('datasets/:key/values')
  @ApiOperation({
    summary:
      'Up to 50 values of one field, only of rows I may see. 400 UNKNOWN_FIELD; 403 FIELD_NOT_ALLOWED: a field ' +
      'without its permission',
  })
  @ApiZodQuery(BuilderValuesQuery)
  @ApiEnvelope('BuilderValues')
  async values(
    @Auth() auth: AuthContext,
    @Req() req: GuardedRequest,
    @Param('key', PlainParam) key: string,
    @Query() query: unknown,
  ) {
    const q = parseOrThrow(BuilderValuesQuery, query);
    return this.builder.values(auth, authzOf(req), await modulesOf(this.entitlements, req), key, q.field, q.q);
  }

  @Post('query')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Preview of a query: one page of rows, or of groups with subtotals per level and the totals. 400 ' +
      'VALIDATION_FAILED (UNKNOWN_FIELD, OPERATOR_NOT_ALLOWED, TOO_MANY_GROUPS, …); 403 FIELD_NOT_ALLOWED; 404: an ' +
      'id out of my scope; 503 REPORT_TIMEOUT; 429 RATE_LIMITED TOO_MANY_RUNNING',
  })
  @ApiZodBody('BuilderQueryRequest')
  @ApiEnvelope('ReportQueryResult')
  async query(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(BuilderQueryRequest, body);
    return this.builder.query(auth, authzOf(req), await modulesOf(this.entitlements, req), input);
  }
}
