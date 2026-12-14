import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PageQuery } from '../contracts/common.js';
import { TenantStatusChangeRequest } from '../contracts/platform.js';
import {
  OnboardTenantRequest,
  ResendInviteRequest,
  TemplateCreateRequest,
  TemplateUpdateRequest,
  TenantListQuery,
  TenantUpdateRequest,
} from '../contracts/tenants.js';
import { Idempotent, PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PlatformRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TenantLifecycleService } from './tenant-lifecycle.service.js';
import { TenantOnboardingService } from './tenant-onboarding.service.js';
import { TenantsService } from './tenants.service.js';
import { TemplatesService } from './templates.service.js';

/**
 * Super Admin organizations (SA-03 list, SA-04 wizard, SA-05 details), lifecycle and tenant templates.
 * Reads: SUPER_ADMIN / PLATFORM_VIEWER / PLATFORM_SUPPORT. Changes: SUPER_ADMIN, audited with reason.
 */
@ApiTags('platform-tenants')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformTenantsController {
  constructor(
    private readonly tenants: TenantsService,
    private readonly onboarding: TenantOnboardingService,
    private readonly lifecycle: TenantLifecycleService,
    private readonly templates: TemplatesService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('tenants')
  @PlatformRead()
  @ApiOperation({ summary: 'Organizations: search, filter (status, industry, country, plan), sort, paginate' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'industry', required: false })
  @ApiQuery({ name: 'country', required: false })
  @ApiQuery({ name: 'planKey', required: false })
  @ApiQuery({ name: 'sort', required: false, enum: ['createdAt', 'name', 'code', 'status'] })
  @ApiQuery({ name: 'order', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('TenantList', { paginated: true })
  async list(@Query() query: unknown) {
    const q = parseOrThrow(TenantListQuery, query);
    const r = await this.tenants.list(q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('tenants')
  @HttpCode(200)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Replays the first response for 24 h' })
  @ApiOperation({
    summary:
      'Onboarding wizard: creates the organization, template configuration, first Org Admin, subscription / trial, ' +
      'quotas and modules in one transaction; then sends the admin invitation',
  })
  @ApiZodBody('OnboardTenantRequest')
  @ApiEnvelope('OnboardTenantResponse')
  onboard(@PlatformAuth() ctx: PlatformAuthContext, @Body() body: unknown) {
    return this.onboarding.onboard(parseOrThrow(OnboardTenantRequest, body), ctx.platformUserId);
  }

  @Get('tenants/:id')
  @PlatformRead()
  @ApiOperation({ summary: 'Organization details with current subscription and allowed lifecycle transitions' })
  @ApiEnvelope('TenantDetail')
  detail(@Param('id') id: string) {
    return this.tenants.detail(uuidParam(id));
  }

  @Patch('tenants/:id')
  @ApiOperation({
    summary: 'Edit organization profile (code only while TRIAL and never activated); bumps config_version; audited',
  })
  @ApiZodBody('TenantUpdateRequest')
  @ApiEnvelope('TenantDetail')
  update(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tenants.update(uuidParam(id), parseOrThrow(TenantUpdateRequest, body), ctx.platformUserId);
  }

  @Post('tenants/:id/status')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Lifecycle transition (state machine data: GET /platform/tenant-status-transitions). Suspend / expire revoke ' +
      'every session; invalid → 409 INVALID_TRANSITION',
  })
  @ApiZodBody('TenantStatusChangeRequest')
  @ApiEnvelope('TenantStatusChangeResponse')
  changeStatus(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    const { status, reason } = parseOrThrow(TenantStatusChangeRequest, body);
    return this.lifecycle.changeStatus(uuidParam(id), status, reason, {
      type: 'PLATFORM_USER',
      id: ctx.platformUserId,
    });
  }

  @Get('tenants/:id/status-history')
  @PlatformRead()
  @ApiOperation({ summary: 'Lifecycle history (actor, reason, time), newest first' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('StatusHistoryList', { paginated: true })
  async statusHistory(@Param('id') id: string, @Query() query: unknown) {
    const tenantId = uuidParam(id);
    await this.requireTenant(tenantId);
    const q = parseOrThrow(PageQuery, query);
    const r = await this.lifecycle.history(tenantId, q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('tenants/:id/admin/resend-invite')
  @HttpCode(200)
  @ApiOperation({ summary: 'Re-send the Org Admin invitation (default: the first admin created by onboarding)' })
  @ApiZodBody('ResendInviteRequest')
  @ApiEnvelope('ResendInviteResponse')
  async resendInvite(@Param('id') id: string, @Body() body: unknown) {
    const tenantId = uuidParam(id);
    const { userId } = parseOrThrow(ResendInviteRequest, body ?? {});
    const target =
      userId ??
      (
        await this.prisma.withTenant(tenantId, (tx) =>
          // The first user of an organization is the Org Admin created by onboarding.
          tx.user.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true } }),
        )
      )?.id;
    if (!target) throw new AppError('NOT_FOUND', 'No organization admin to invite');
    return { status: await this.onboarding.sendInvitation(tenantId, target), userId: target };
  }

  @Get('tenant-status-transitions')
  @PlatformRead()
  @ApiOperation({ summary: 'The lifecycle state machine (allowed transitions are data)' })
  @ApiEnvelope('TransitionList')
  transitions() {
    return this.lifecycle.listTransitions();
  }

  // ── Tenant templates ──
  @Get('templates')
  @PlatformRead()
  @ApiOperation({ summary: 'Tenant templates (configuration bundles applied at onboarding)' })
  @ApiEnvelope('TemplateList')
  listTemplates() {
    return this.templates.list();
  }

  @Get('templates/:key')
  @PlatformRead()
  @ApiOperation({ summary: 'One template with its bundle' })
  @ApiEnvelope('TemplateRow')
  getTemplate(@Param('key') key: string) {
    return this.templates.get(key);
  }

  @Post('templates')
  @HttpCode(200)
  @ApiOperation({ summary: 'Create a template; audited' })
  @ApiZodBody('TemplateCreateRequest')
  @ApiEnvelope('TemplateRow')
  createTemplate(@Body() body: unknown) {
    return this.templates.create(parseOrThrow(TemplateCreateRequest, body));
  }

  @Patch('templates/:key')
  @ApiOperation({ summary: 'Edit / deactivate a template (bundle change = new template version); audited' })
  @ApiZodBody('TemplateUpdateRequest')
  @ApiEnvelope('TemplateRow')
  updateTemplate(@Param('key') key: string, @Body() body: unknown) {
    return this.templates.update(key, parseOrThrow(TemplateUpdateRequest, body));
  }

  private async requireTenant(id: string) {
    const t = await this.prisma.client.tenant.findUnique({ where: { id }, select: { id: true } });
    if (!t) throw new AppError('NOT_FOUND', 'Organization not found');
  }
}
