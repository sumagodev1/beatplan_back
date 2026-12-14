import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AppVersionCreateRequest,
  AppVersionUpdateRequest,
  MaintenanceDisableRequest,
  MaintenanceEnableRequest,
} from '../contracts/platform.js';
import { PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AppVersionsAdminService } from './app-versions.service.js';
import { MaintenanceAdminService } from './maintenance-admin.service.js';
import { PlatformAuth, type PlatformAuthContext } from './platform-context.js';
import { PlatformRead, SUPER_ADMIN } from './platform-roles.js';

@ApiTags('platform')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformAdminController {
  constructor(
    private readonly versions: AppVersionsAdminService,
    private readonly maintenance: MaintenanceAdminService,
  ) {}

  @Get('app-versions')
  @PlatformRead()
  @ApiOperation({ summary: 'Android / iOS release catalogue with the current update policy' })
  @ApiEnvelope('AppVersionList')
  listVersions() {
    return this.versions.list();
  }

  @Post('app-versions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Add a release (and optionally change minimum / latest / blocked builds); audited' })
  @ApiZodBody('AppVersionCreateRequest')
  @ApiEnvelope('AppVersionRow')
  createVersion(@Body() body: unknown) {
    return this.versions.create(parseOrThrow(AppVersionCreateRequest, body));
  }

  @Patch('app-versions/:id')
  @ApiOperation({ summary: 'Edit a release / the platform update policy (emergency rollback); audited' })
  @ApiZodBody('AppVersionUpdateRequest')
  @ApiEnvelope('AppVersionRow')
  updateVersion(@Param('id') id: string, @Body() body: unknown) {
    return this.versions.update(uuidParam(id), parseOrThrow(AppVersionUpdateRequest, body));
  }

  @Get('maintenance')
  @PlatformRead()
  @ApiOperation({ summary: 'Maintenance windows (global and organization-scoped)' })
  @ApiEnvelope('MaintenanceWindowList')
  listMaintenance() {
    return this.maintenance.list();
  }

  @Post('maintenance/enable')
  @HttpCode(200)
  @ApiOperation({ summary: 'Schedule / start maintenance (GLOBAL or TENANT); audited' })
  @ApiZodBody('MaintenanceEnableRequest')
  @ApiEnvelope('MaintenanceWindowRow')
  enableMaintenance(@PlatformAuth() ctx: PlatformAuthContext, @Body() body: unknown) {
    return this.maintenance.enable(parseOrThrow(MaintenanceEnableRequest, body), ctx.platformUserId);
  }

  @Post('maintenance/disable')
  @HttpCode(200)
  @ApiOperation({ summary: 'End a maintenance window; audited' })
  @ApiZodBody('MaintenanceDisableRequest')
  @ApiEnvelope('MaintenanceWindowRow')
  disableMaintenance(@PlatformAuth() ctx: PlatformAuthContext, @Body() body: unknown) {
    const { id, reason } = parseOrThrow(MaintenanceDisableRequest, body);
    return this.maintenance.disable(id, ctx.platformUserId, reason);
  }
}
