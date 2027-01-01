import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { SavedViewCopy, SavedViewCreate, SavedViewRun, SavedViewUpdate } from '../../contracts/builder.js';
import { ApiEnvelope, ApiZodBody } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { REPORTS_MODULE } from '../kpi/kpi.controller.js';
import { modulesOf } from './builder.controller.js';
import { ViewsService } from './views.service.js';

/**
 * PHASE11_CONTRACT §5.4, §8.2 — saved views of the builder and of standard reports, and their sharing. Listing and
 * running need report.standard.view; saving and changing report.builder.use; sharing report.view.share (checked by
 * the service). A view of a dataset or report the person may not open answers 404. Registered before
 * ReportsController, whose `GET /reports/:code` would otherwise take `GET /reports/views`.
 */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('reports/views')
@SkipDevice()
@RequireChannel('WEB')
@RequirePermissions(PERM.reportStandardView)
@RequiresModule(REPORTS_MODULE)
export class ViewsController {
  constructor(
    private readonly views: ViewsService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'My views, system views and views shared with me, of what I may open' })
  @ApiEnvelope('SavedViewList')
  async list(@Auth() auth: AuthContext, @Req() req: GuardedRequest) {
    return this.views.list(auth, authzOf(req), await modulesOf(this.entitlements, req));
  }

  /** Before `:id`, which would take this address. */
  @Get('share-roles')
  @RequirePermissions(PERM.reportViewShare)
  @ApiOperation({
    summary:
      'Roles a view may be shared with: active roles of the organization, id and name (report.view.share; P11-B201)',
  })
  @ApiEnvelope('SavedViewShareRoles')
  async shareRoles(@Auth() auth: AuthContext) {
    return this.views.shareRoles(auth);
  }

  @Post()
  @HttpCode(201)
  @Idempotent()
  @RequirePermissions(PERM.reportBuilderUse)
  @ApiOperation({
    summary:
      'Save a view; checked as my own run. 409 DUPLICATE: a view of mine with this name; 400 TOO_MANY: 200 views; ' +
      '403 without report.view.share when shared; 400 a role that is not an active role of the organization',
  })
  @ApiZodBody('SavedViewCreate')
  @ApiEnvelope('SavedView')
  async create(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Body() body: unknown) {
    const input = parseOrThrow(SavedViewCreate, body);
    return this.views.create(auth, authzOf(req), await modulesOf(this.entitlements, req), input);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'A view with its query; filter values I may not know are { restricted: true } or { hidden: true }. 404: not ' +
      'mine, not shared with me, or about something I may not open',
  })
  @ApiEnvelope('SavedView')
  async get(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('id') id: string) {
    return this.views.get(auth, authzOf(req), await modulesOf(this.entitlements, req), id);
  }

  @Patch(':id')
  @RequirePermissions(PERM.reportBuilderUse)
  @ApiOperation({
    summary:
      'Change name, query or sharing: the owner, or report.view.share with ORG scope for a shared view. 409 ' +
      'CONFLICT: another version; 403: a system view or not mine',
  })
  @ApiZodBody('SavedViewUpdate')
  @ApiEnvelope('SavedView')
  async update(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parseOrThrow(SavedViewUpdate, body);
    return this.views.update(auth, authzOf(req), await modulesOf(this.entitlements, req), id, input);
  }

  @Delete(':id')
  @RequirePermissions(PERM.reportBuilderUse)
  @ApiOperation({ summary: 'Delete a view, or hide a system view (report.view.share with ORG scope)' })
  @ApiEnvelope('SavedViewDeleted')
  async remove(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('id') id: string) {
    return this.views.remove(auth, authzOf(req), await modulesOf(this.entitlements, req), id);
  }

  @Post(':id/run')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Run a view with my own scope, rights and language: columns I may not see are left out (hiddenFields); a ' +
      'filter, group or sort on one is 403 FIELD_NOT_ALLOWED; a filter outside my access gives no rows (restricted)',
  })
  @ApiZodBody('SavedViewRun')
  @ApiEnvelope('SavedViewResult')
  async run(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parseOrThrow(SavedViewRun, body ?? {});
    return this.views.run(auth, authzOf(req), await modulesOf(this.entitlements, req), id, input);
  }

  @Post(':id/copy')
  @HttpCode(201)
  @Idempotent()
  @RequirePermissions(PERM.reportBuilderUse)
  @ApiOperation({ summary: 'Save a copy as my own private view, without the filter values I may not know (dropped)' })
  @ApiZodBody('SavedViewCopy')
  @ApiEnvelope('SavedViewCopied')
  async copy(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parseOrThrow(SavedViewCopy, body ?? {});
    return this.views.copy(auth, authzOf(req), await modulesOf(this.entitlements, req), id, input);
  }
}
