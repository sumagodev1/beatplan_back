import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PageQuery } from '../contracts/common.js';
import { TenantAuditQuery, TenantUserQuery } from '../contracts/platform-admin.js';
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
import { PlatformRead, PlatformTenantRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PlatformExportService } from '../platform/platform-export.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlatformTenantViewsService } from './platform-tenant-views.service.js';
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
    private readonly views: PlatformTenantViewsService,
    private readonly exporter: PlatformExportService,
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

  // Declared before `tenants/:id` so the literal path wins.
  @Get('tenants/export.csv')
  @PlatformTenantRead()
  @ApiOperation({
    summary:
      'CSV export of the organization list with the list filters (UTF-8 BOM; > EXPORT_MAX_ROWS rows → 400 ' +
      'VALIDATION_FAILED TOO_MANY_ROWS); audited platform.export',
  })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'industry', required: false })
  @ApiQuery({ name: 'country', required: false })
  @ApiQuery({ name: 'planKey', required: false })
  async exportCsv(@PlatformAuth() ctx: PlatformAuthContext, @Query() query: unknown, @Res() res: Response) {
    const q = parseOrThrow(TenantListQuery, query);
    const r = await this.tenants.list(q, { exportMax: this.exporter.maxRows });
    await this.exporter.send(res, {
      actorId: ctx.platformUserId,
      export: 'organizations',
      filters: { search: q.search, status: q.status, industry: q.industry, country: q.country, planKey: q.planKey },
      headers: [
        'id',
        'code',
        'name',
        'legalName',
        'industry',
        'country',
        'status',
        'planKey',
        'planName',
        'subscriptionStatus',
        'billingCycle',
        'endDate',
        'paymentStatus',
        'maxHierarchyLevels',
        'activatedAt',
        'createdAt',
      ],
      rows: r.items.map((t) => [
        t.id,
        t.code,
        t.name,
        t.legalName,
        t.industry,
        t.country,
        t.status,
        t.subscription?.planKey,
        t.subscription?.planName,
        t.subscription?.status,
        t.subscription?.billingCycle,
        t.subscription?.endDate,
        t.subscription?.paymentStatus,
        t.maxHierarchyLevels,
        t.activatedAt,
        t.createdAt,
      ]),
    });
  }

  @Get('tenants/:id')
  @PlatformTenantRead()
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
  @PlatformTenantRead()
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
  @ApiOperation({
    summary:
      'Re-send the Org Admin invitation (reason required; target must hold an admin role; default: the first admin)',
  })
  @ApiZodBody('ResendInviteRequest')
  @ApiEnvelope('ResendInviteResponse')
  resendInvite(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    const tenantId = uuidParam(id);
    const { userId, reason } = parseOrThrow(ResendInviteRequest, body ?? {});
    return this.onboarding.resendInvitation(tenantId, userId, reason, ctx.platformUserId);
  }

  // ── Organization detail views (close-out E5): masked, read-only, each read audited as a platform view ──
  @Get('tenants/:id/users')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Users of the organization (mobile / e-mail always masked), paged' })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('TenantUserViewList', { paginated: true })
  async tenantUsers(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(TenantUserQuery, query);
    const r = await this.views.users(uuidParam(id), ctx.platformUserId, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('tenants/:id/devices')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Devices of the organization (platform, build, status, last seen), paged' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('TenantDeviceViewList', { paginated: true })
  async tenantDevices(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.views.devices(uuidParam(id), ctx.platformUserId, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('tenants/:id/audit')
  @PlatformTenantRead()
  @ApiOperation({ summary: "The organization's own audit trail (action prefix filter), newest first" })
  @ApiQuery({ name: 'action', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('TenantAuditViewList', { paginated: true })
  async tenantAudit(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(TenantAuditQuery, query);
    const r = await this.views.audit(uuidParam(id), ctx.platformUserId, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('tenants/:id/hierarchy-summary')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Users per hierarchy tree and level (interim level source until Phase 5)' })
  @ApiEnvelope('HierarchySummary')
  hierarchySummary(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string) {
    return this.views.hierarchySummary(uuidParam(id), ctx.platformUserId);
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
