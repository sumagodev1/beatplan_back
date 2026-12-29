import { Body, Controller, Get, Param, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  EntitlementHistoryQuery,
  LevelQuotasUpdateRequest,
  OverridesUpdateRequest,
  UsageQuery,
} from '../contracts/quotas.js';
import {
  DashboardQuery,
  QuotaAlertQuery,
  Rpt19ExportQuery,
  Rpt19Query,
  Rpt20ExportQuery,
  Rpt20Query,
  UsageReportQuery,
} from '../contracts/platform-admin.js';
import { PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PlatformRead, PlatformTenantRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PlatformExportService } from '../platform/platform-export.service.js';
import { RPT19_FILE, RPT20_FILE } from './platform-report-files.js';
import { PlatformReportsService } from './platform-reports.service.js';
import { QuotaAlertsService } from './quota-alerts.service.js';
import { QuotasService } from './quotas.service.js';

/** Super Admin: effective entitlements, overrides, level quotas, entitlement history, usage, dashboard. */
@ApiTags('platform-quotas')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformQuotasController {
  constructor(
    private readonly quotas: QuotasService,
    private readonly reports: PlatformReportsService,
    private readonly alerts: QuotaAlertsService,
    private readonly exporter: PlatformExportService,
  ) {}

  @Get('dashboard')
  @PlatformRead()
  @ApiOperation({
    summary:
      'Platform dashboard: organizations, subscriptions, renewals due, users, utilization, module adoption, ' +
      'force-update compliance, recent activity / security alerts (not for PLATFORM_SUPPORT). Filters: plan, status, ' +
      'industry, country; from / to bound activity and alerts',
  })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'planKey', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'industry', required: false })
  @ApiQuery({ name: 'country', required: false })
  @ApiEnvelope('PlatformDashboard')
  dashboard(@PlatformAuth() ctx: PlatformAuthContext, @Query() query: unknown) {
    return this.reports.dashboard(parseOrThrow(DashboardQuery, query), ctx.roles);
  }

  @Get('usage')
  @PlatformTenantRead()
  @ApiOperation({
    summary: 'Usage and licence report per organization from the latest usage_daily row on or before asOf',
  })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'planKey', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('UsageReport')
  usageReport(@Query() query: unknown) {
    return this.reports.usageReport(parseOrThrow(UsageReportQuery, query));
  }

  @Get('usage/export.csv')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'CSV export of the usage report (same filters; row cap; audited platform.export)' })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'planKey', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'q', required: false })
  async usageExport(@PlatformAuth() ctx: PlatformAuthContext, @Query() query: unknown, @Res() res: Response) {
    const q = parseOrThrow(UsageReportQuery, query);
    const r = await this.reports.usageReport(q, { exportMax: this.exporter.maxRows });
    const headers = [
      'tenantId',
      'orgCode',
      'name',
      'status',
      'planKey',
      'planName',
      'activeUsers',
      'totalUsers',
      'maxUsers',
      'utilizationPct',
      'devices',
      'hierarchyDepthUsed',
      'maxHierarchyLevels',
      'modulesEnabled',
      'storageGb',
      'measuredOn',
    ] as const;
    await this.exporter.send(res, {
      actorId: ctx.platformUserId,
      export: 'usage',
      filters: { asOf: r.asOf, planKey: q.planKey, status: q.status, q: q.q },
      headers: [...headers],
      rows: r.rows.map((row) => headers.map((h) => row[h])),
    });
  }

  @Get('reports/rpt-19')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'RPT-19 Platform Usage: one row per organization and day (default: the last 30 days)' })
  @ApiZodQuery(Rpt19Query)
  @ApiEnvelope('Rpt19Report')
  rpt19(@Query() query: unknown) {
    return this.reports.usageByDay(parseOrThrow(Rpt19Query, query));
  }

  @Get('reports/rpt-19/export')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'RPT-19 as CSV, XLSX or PDF (same filters; row cap; audited platform.export)' })
  @ApiZodQuery(Rpt19ExportQuery)
  async rpt19Export(@PlatformAuth() ctx: PlatformAuthContext, @Query() query: unknown, @Res() res: Response) {
    const q = parseOrThrow(Rpt19ExportQuery, query);
    const r = await this.reports.usageByDay(q, { exportMax: this.exporter.maxRows });
    const { planKey, status, industry, country, q: search } = q;
    await this.exporter.sendReport(res, {
      actorId: ctx.platformUserId,
      export: 'rpt-19',
      filters: { from: r.from, to: r.to, planKey, status, industry, country, q: search },
      format: q.format,
      lang: q.lang,
      file: RPT19_FILE,
      rows: r.rows,
    });
  }

  @Get('reports/rpt-20')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'RPT-20 Subscription & Licence Utilisation: one row per organization' })
  @ApiZodQuery(Rpt20Query)
  @ApiEnvelope('Rpt20Report')
  rpt20(@Query() query: unknown) {
    return this.reports.licenceUse(parseOrThrow(Rpt20Query, query));
  }

  @Get('reports/rpt-20/export')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'RPT-20 as CSV, XLSX or PDF (same filters; row cap; audited platform.export)' })
  @ApiZodQuery(Rpt20ExportQuery)
  async rpt20Export(@PlatformAuth() ctx: PlatformAuthContext, @Query() query: unknown, @Res() res: Response) {
    const q = parseOrThrow(Rpt20ExportQuery, query);
    const r = await this.reports.licenceUse(q, { exportMax: this.exporter.maxRows });
    await this.exporter.sendReport(res, {
      actorId: ctx.platformUserId,
      export: 'rpt-20',
      filters: { asOf: r.asOf, planKey: q.planKey, status: q.status, over80: q.over80, q: q.q },
      format: q.format,
      lang: q.lang,
      file: RPT20_FILE,
      rows: r.rows,
    });
  }

  @Get('quota-alerts')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Quota threshold alerts (all organizations or one), newest first' })
  @ApiQuery({ name: 'tenantId', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('QuotaAlertList', { paginated: true })
  async quotaAlerts(@Query() query: unknown) {
    const q = parseOrThrow(QuotaAlertQuery, query);
    const r = await this.alerts.list(q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('tenants/:id/entitlements')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Effective modules / limits / features with source layer, usage, overrides, level quotas' })
  @ApiEnvelope('TenantEntitlements')
  entitlements(@Param('id') id: string) {
    return this.quotas.entitlements(uuidParam(id));
  }

  @Put('tenants/:id/entitlements/overrides')
  @ApiOperation({
    summary:
      'Set / remove per-organization overrides (enable or disable a module, change a limit). Below usage → 409 ' +
      'QUOTA_EXCEEDED with details.preflight unless force + remediationPlan',
  })
  @ApiZodBody('OverridesUpdateRequest')
  @ApiEnvelope('OverridesUpdateResponse')
  overrides(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.quotas.updateOverrides(uuidParam(id), parseOrThrow(OverridesUpdateRequest, body), {
      type: 'PLATFORM_USER',
      id: ctx.platformUserId,
    });
  }

  @Get('tenants/:id/entitlements/history')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Entitlement history: key, previous / new value, source, effective date, actor' })
  @ApiQuery({ name: 'featureKey', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('EntitlementHistoryList', { paginated: true })
  async history(@Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(EntitlementHistoryQuery, query);
    const r = await this.quotas.history(uuidParam(id), q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('tenants/:id/quotas')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Per-level user quotas with current users at each level' })
  @ApiEnvelope('LevelQuotaList')
  levelQuotas(@Param('id') id: string) {
    return this.quotas.levelQuotas(uuidParam(id));
  }

  @Put('tenants/:id/quotas')
  @ApiOperation({
    summary:
      'Replace per-level quotas. Level deeper than the plan → 409 HIERARCHY_LIMIT_EXCEEDED; quota below current ' +
      'users → 409 QUOTA_EXCEEDED',
  })
  @ApiZodBody('LevelQuotasUpdateRequest')
  @ApiEnvelope('LevelQuotaList')
  updateLevelQuotas(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.quotas.updateLevelQuotas(uuidParam(id), parseOrThrow(LevelQuotasUpdateRequest, body), {
      type: 'PLATFORM_USER',
      id: ctx.platformUserId,
    });
  }

  @Get('tenants/:id/usage')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Current usage and daily metering rows (default: last 30 days)' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiEnvelope('TenantUsage')
  usage(@Param('id') id: string, @Query() query: unknown) {
    return this.quotas.usage(uuidParam(id), parseOrThrow(UsageQuery, query));
  }
}
