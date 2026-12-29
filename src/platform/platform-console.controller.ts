import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  PlatformUserCreateRequest,
  PlatformUserQuery,
  PlatformUserUpdateRequest,
  SystemSettingHistoryQuery,
  SystemSettingUpdateRequest,
} from '../contracts/platform-admin.js';
import { Idempotent, PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { WriteTransactionAge } from '../prisma/write-transaction-age.js';
import { PlatformAuth, type PlatformAuthContext } from './platform-context.js';
import { PlatformTenantRead, SUPER_ADMIN } from './platform-roles.js';
import { PlatformSettingsService } from './platform-settings.service.js';
import { PlatformUsersService } from './platform-users.service.js';

/**
 * Super Admin console (close-out E1 + E3): platform users and roles, platform system settings. Reads: SUPER_ADMIN and
 * PLATFORM_VIEWER; changes: SUPER_ADMIN, reason (≥ 5) required, audited.
 */
@ApiTags('platform-console')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformConsoleController {
  constructor(
    private readonly users: PlatformUsersService,
    private readonly settings: PlatformSettingsService,
    private readonly writeAge: WriteTransactionAge,
  ) {}

  @Get('system/status')
  @ApiOperation({ summary: 'State of the server: age of the oldest open write transaction and its limits' })
  @ApiEnvelope('PlatformSystemStatus')
  systemStatus() {
    return { database: this.writeAge.status() };
  }

  @Get('roles')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Platform role catalogue (data)' })
  @ApiEnvelope('PlatformRoleList')
  roles() {
    return this.users.roles();
  }

  @Get('users')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Platform users: search (e-mail / name), role and status filters, paged' })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'role', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'DISABLED'] })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('PlatformUserList', { paginated: true })
  async listUsers(@Query() query: unknown) {
    const q = parseOrThrow(PlatformUserQuery, query);
    const r = await this.users.list(q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('users')
  @HttpCode(200)
  @Idempotent()
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Replays the first response for 24 h' })
  @ApiOperation({ summary: 'Create a platform user and e-mail a set-password invitation; 409 DUPLICATE on e-mail' })
  @ApiZodBody('PlatformUserCreateRequest')
  @ApiEnvelope('PlatformUserCreateResponse')
  createUser(@PlatformAuth() ctx: PlatformAuthContext, @Body() body: unknown) {
    return this.users.create(parseOrThrow(PlatformUserCreateRequest, body), ctx.platformUserId);
  }

  @Patch('users/:id')
  @ApiOperation({
    summary:
      'Change roles / status. Self-disable or dropping your own SUPER_ADMIN, and disabling / demoting the last active ' +
      'SUPER_ADMIN → 409 INVALID_TRANSITION (details.reason SELF | LAST_SUPER_ADMIN). Disabling revokes sessions',
  })
  @ApiZodBody('PlatformUserUpdateRequest')
  @ApiEnvelope('PlatformUserRow')
  updateUser(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.users.update(uuidParam(id), parseOrThrow(PlatformUserUpdateRequest, body), ctx.platformUserId);
  }

  @Get('settings')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Platform system settings (billing.policy, platform.security, quota.alerts) + version' })
  @ApiEnvelope('SystemSettings')
  systemSettings() {
    return this.settings.systemSettings();
  }

  @Patch('settings')
  @ApiOperation({
    summary:
      'Change one setting key (validated per key); `version` must be the current one (else 409 CONFLICT ' +
      'VERSION_CONFLICT); audited, history kept',
  })
  @ApiZodBody('SystemSettingUpdateRequest')
  @ApiEnvelope('SystemSettings')
  updateSystemSetting(@PlatformAuth() ctx: PlatformAuthContext, @Body() body: unknown) {
    return this.settings.updateSystemSetting(parseOrThrow(SystemSettingUpdateRequest, body), ctx.platformUserId);
  }

  @Get('settings/history')
  @PlatformTenantRead()
  @ApiOperation({ summary: 'Settings change history (before / after / reason / actor), newest first' })
  @ApiQuery({ name: 'key', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('SystemSettingHistoryList', { paginated: true })
  async settingsHistory(@Query() query: unknown) {
    const q = parseOrThrow(SystemSettingHistoryQuery, query);
    const r = await this.settings.history(q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }
}
