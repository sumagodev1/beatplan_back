import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PageQuery } from '../contracts/common.js';
import {
  PlatformAuditQuery,
  SecurityEventQuery,
  SupportGrantRequest,
  SupportRevokeRequest,
} from '../contracts/support.js';
import { PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PLATFORM_SUPPORT, PlatformRead, PlatformTenantRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PlatformExportService } from '../platform/platform-export.service.js';
import { PlatformLogsService } from './platform-logs.service.js';
import { SupportAccessService } from './support-access.service.js';

const PAGE_QUERIES = [
  ApiQuery({ name: 'page', required: false }),
  ApiQuery({ name: 'pageSize', required: false }),
] as const;
const pageDocs = (target: object, key: string | symbol, d: PropertyDescriptor) => {
  for (const q of PAGE_QUERIES) q(target, key, d);
};

/**
 * Super Admin: support access grants and read-only support views, platform audit log, security events, release and
 * maintenance history.
 */
@ApiTags('platform-support')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformSupportController {
  constructor(
    private readonly support: SupportAccessService,
    private readonly logs: PlatformLogsService,
    private readonly exporter: PlatformExportService,
  ) {}

  // ── grants ──
  @Post('tenants/:id/support-access')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Grant time-boxed (15–480 min) READ-ONLY support access to a Super Admin / support user; reason required; ' +
      'the organization contact is notified; audited',
  })
  @ApiZodBody('SupportGrantRequest')
  @ApiEnvelope('SupportGrantRow')
  grant(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.support.grant(uuidParam(id), parseOrThrow(SupportGrantRequest, body), ctx.platformUserId);
  }

  @Get('tenants/:id/support-access')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Support access grants of an organization (active and past)' })
  @pageDocs
  @ApiEnvelope('SupportGrantList', { paginated: true })
  async grants(@Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.support.list(uuidParam(id), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('tenants/:id/support-access/:grantId/revoke')
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke a support access grant; audited' })
  @ApiZodBody('SupportRevokeRequest')
  @ApiEnvelope('SupportGrantRow')
  revoke(
    @PlatformAuth() ctx: PlatformAuthContext,
    @Param('id') id: string,
    @Param('grantId') grantId: string,
    @Body() body: unknown,
  ) {
    const { reason } = parseOrThrow(SupportRevokeRequest, body);
    return this.support.revoke(uuidParam(id), uuidParam(grantId), reason, {
      type: 'PLATFORM_USER',
      id: ctx.platformUserId,
    });
  }

  // ── read-only support views (need an active grant of the caller) ──
  @Get('support/tenants/:id/overview')
  @PlatformRoles(SUPER_ADMIN, PLATFORM_SUPPORT)
  @ApiOperation({
    summary: 'Read-only support overview; 403 FORBIDDEN (details.reason SUPPORT_ACCESS_REQUIRED) without a grant',
  })
  @ApiEnvelope('SupportOverview')
  overview(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string) {
    return this.support.overview(uuidParam(id), ctx.platformUserId);
  }

  @Get('support/tenants/:id/users')
  @PlatformRoles(SUPER_ADMIN, PLATFORM_SUPPORT)
  @ApiOperation({ summary: 'Read-only user list (masked mobile numbers) under a support grant' })
  @pageDocs
  @ApiEnvelope('SupportUserList', { paginated: true })
  async supportUsers(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.support.users(uuidParam(id), ctx.platformUserId, q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('support/tenants/:id/audit-logs')
  @PlatformRoles(SUPER_ADMIN, PLATFORM_SUPPORT)
  @ApiOperation({ summary: 'Read-only organization audit log under a support grant' })
  @pageDocs
  @ApiEnvelope('TenantAuditList', { paginated: true })
  async supportAudit(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.support.auditLogs(uuidParam(id), ctx.platformUserId, q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  // ── logs ──
  @Get('audit/export.csv')
  @PlatformTenantRead()
  @ApiOperation({
    summary:
      'CSV export of the platform audit log with the list filters (UTF-8 BOM; > EXPORT_MAX_ROWS rows → 400 ' +
      'VALIDATION_FAILED TOO_MANY_ROWS); audited platform.export',
  })
  @ApiQuery({ name: 'action', required: false })
  @ApiQuery({ name: 'entity', required: false })
  @ApiQuery({ name: 'entityId', required: false })
  @ApiQuery({ name: 'tenantId', required: false })
  @ApiQuery({ name: 'actorPlatformUserId', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  async auditExport(@PlatformAuth() ctx: PlatformAuthContext, @Query() query: unknown, @Res() res: Response) {
    const q = parseOrThrow(PlatformAuditQuery, query);
    const r = await this.logs.audit(q, undefined, { exportMax: this.exporter.maxRows });
    const json = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));
    await this.exporter.send(res, {
      actorId: ctx.platformUserId,
      export: 'platform-audit',
      filters: {
        action: q.action,
        entity: q.entity,
        entityId: q.entityId,
        tenantId: q.tenantId,
        actorPlatformUserId: q.actorPlatformUserId,
        from: q.from,
        to: q.to,
      },
      headers: [
        'createdAt',
        'action',
        'entity',
        'entityId',
        'tenantId',
        'actorPlatformUserId',
        'actorName',
        'reason',
        'ip',
        'requestId',
        'metadata',
      ],
      rows: r.items.map((a) => [
        a.createdAt,
        a.action,
        a.entity,
        a.entityId,
        a.tenantId,
        a.actorPlatformUserId,
        a.actorName,
        a.reason,
        a.ip,
        a.requestId,
        json(a.metadata),
      ]),
    });
  }

  @Get('audit-logs')
  @PlatformTenantRead()
  @ApiOperation({
    summary: 'Platform audit log (filters: action prefix, entity, entityId, tenantId, actor, date range)',
  })
  @ApiQuery({ name: 'action', required: false })
  @ApiQuery({ name: 'entity', required: false })
  @ApiQuery({ name: 'entityId', required: false })
  @ApiQuery({ name: 'tenantId', required: false })
  @ApiQuery({ name: 'actorPlatformUserId', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @pageDocs
  @ApiEnvelope('PlatformAuditList', { paginated: true })
  async audit(@Query() query: unknown) {
    const q = parseOrThrow(PlatformAuditQuery, query);
    const r = await this.logs.audit(q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('security-events')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Platform security events (failed logins, lockouts, token reuse …), filtered and paged' })
  @ApiQuery({ name: 'type', required: false })
  @ApiQuery({ name: 'platformUserId', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @pageDocs
  @ApiEnvelope('SecurityEventList', { paginated: true })
  async securityEvents(@Query() query: unknown) {
    const q = parseOrThrow(SecurityEventQuery, query);
    const r = await this.logs.securityEvents(q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('app-versions/history')
  @PlatformRead()
  @ApiOperation({ summary: 'Release / update-policy change history (audit rows of app versions)' })
  @pageDocs
  @ApiEnvelope('PlatformAuditList', { paginated: true })
  async versionHistory(@Query() query: unknown) {
    const q = parseOrThrow(PlatformAuditQuery, query);
    const r = await this.logs.audit(q, ['app_platform_version']);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('maintenance/history')
  @PlatformRead()
  @ApiOperation({ summary: 'Maintenance enable / disable history (audit rows of maintenance windows)' })
  @pageDocs
  @ApiEnvelope('PlatformAuditList', { paginated: true })
  async maintenanceHistory(@Query() query: unknown) {
    const q = parseOrThrow(PlatformAuditQuery, query);
    const r = await this.logs.audit(q, ['maintenance_window']);
    return paged(r.items, q.page, q.pageSize, r.total);
  }
}
