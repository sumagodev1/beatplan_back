import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  EntitlementHistoryQuery,
  LevelQuotasUpdateRequest,
  OverridesUpdateRequest,
  UsageQuery,
} from '../contracts/quotas.js';
import { PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PlatformRead, PlatformTenantRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { QuotasService } from './quotas.service.js';

/** Super Admin: effective entitlements, overrides, level quotas, entitlement history, usage, dashboard. */
@ApiTags('platform-quotas')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformQuotasController {
  constructor(private readonly quotas: QuotasService) {}

  @Get('dashboard')
  @PlatformRead()
  @ApiOperation({ summary: 'Platform dashboard: organizations, subscriptions, renewals due, billable users, builds' })
  @ApiEnvelope('PlatformDashboard')
  dashboard() {
    return this.quotas.dashboard();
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
