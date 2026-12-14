import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ReasonRequest } from '../contracts/billing.js';
import { BrandingUpdateRequest, DomainCreateRequest, RollbackRequest, SnapshotQuery } from '../contracts/settings.js';
import { PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PlatformTenantRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { TenantSettingsService } from './tenant-settings.service.js';

const versionParam = (v: string) => parseOrThrow(z.coerce.number().int().min(1).max(2_147_483_647), v);
const actor = (ctx: PlatformAuthContext) => ({ type: 'PLATFORM_USER' as const, id: ctx.platformUserId });

/** Super Admin organization settings: branding, custom domains, configuration versions and rollback. */
@ApiTags('platform-tenant-settings')
@ApiBearerAuth()
@Controller('platform/tenants/:id')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformSettingsController {
  constructor(private readonly settings: TenantSettingsService) {}

  @Get('branding')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Branding with WCAG contrast warnings' })
  @ApiEnvelope('BrandingResponse')
  branding(@Param('id') id: string) {
    return this.settings.branding(uuidParam(id));
  }

  @Put('branding')
  @ApiOperation({
    summary: 'Change colours / logo URL / app name (partial; null clears). Warnings are advisory. Bumps config_version',
  })
  @ApiZodBody('BrandingUpdateRequest')
  @ApiEnvelope('BrandingResponse')
  updateBranding(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.settings.updateBranding(uuidParam(id), parseOrThrow(BrandingUpdateRequest, body), actor(ctx));
  }

  @Get('domains')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Custom domains with verification state and the DNS TXT record to publish' })
  @ApiEnvelope('DomainList')
  domains(@Param('id') id: string) {
    return this.settings.domains(uuidParam(id));
  }

  @Post('domains')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Register a custom domain (needs the custom_domain feature → else 403 FEATURE_NOT_INCLUDED); PENDING',
  })
  @ApiZodBody('DomainCreateRequest')
  @ApiEnvelope('DomainRow')
  addDomain(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.settings.addDomain(uuidParam(id), parseOrThrow(DomainCreateRequest, body), actor(ctx));
  }

  @Post('domains/:domainId/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Check the DNS TXT proof (mock adapter until DNS access exists) → VERIFIED / FAILED' })
  @ApiEnvelope('DomainRow')
  verifyDomain(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Param('domainId') domainId: string) {
    return this.settings.verifyDomain(uuidParam(id), uuidParam(domainId), actor(ctx));
  }

  @Post('domains/:domainId/remove')
  @HttpCode(200)
  @ApiOperation({ summary: 'Remove a custom domain (e-mail discovery stops resolving it)' })
  @ApiZodBody('ReasonRequest')
  @ApiEnvelope('DomainRemoveResponse')
  removeDomain(
    @PlatformAuth() ctx: PlatformAuthContext,
    @Param('id') id: string,
    @Param('domainId') domainId: string,
    @Body() body: unknown,
  ) {
    const { reason } = parseOrThrow(ReasonRequest, body);
    return this.settings.removeDomain(uuidParam(id), uuidParam(domainId), reason, actor(ctx));
  }

  @Get('config-versions')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Configuration versions (snapshots), newest first' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('SnapshotList', { paginated: true })
  async snapshots(@Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(SnapshotQuery, query);
    const r = await this.settings.snapshots(uuidParam(id), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('config-versions/:version')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'One configuration version with its captured data' })
  @ApiEnvelope('SnapshotDetail')
  snapshot(@Param('id') id: string, @Param('version') version: string) {
    return this.settings.snapshot(uuidParam(id), versionParam(version));
  }

  @Get('config-versions/:version/rollback-preview')
  @PlatformTenantRead()
  @ApiOperation({
    summary:
      'What a rollback to this version would change ({area,key,from,to}) and whether it touches security settings ' +
      '(auth / device policy, role permissions / channel); changes nothing',
  })
  @ApiEnvelope('RollbackPreviewResponse')
  rollbackPreview(@Param('id') id: string, @Param('version') version: string) {
    return this.settings.rollbackPreview(uuidParam(id), versionParam(version));
  }

  @Post('config-versions/:version/rollback')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Restore the configuration of a version in one transaction; recorded as a new version; business data untouched. ' +
      'Security-relevant changes need confirmSecurityChanges: true (else 409 SECURITY_CHANGES_REQUIRE_CONFIRMATION)',
  })
  @ApiZodBody('RollbackRequest')
  @ApiEnvelope('RollbackResponse')
  rollback(
    @PlatformAuth() ctx: PlatformAuthContext,
    @Param('id') id: string,
    @Param('version') version: string,
    @Body() body: unknown,
  ) {
    return this.settings.rollback(
      uuidParam(id),
      versionParam(version),
      parseOrThrow(RollbackRequest, body),
      actor(ctx),
    );
  }
}
