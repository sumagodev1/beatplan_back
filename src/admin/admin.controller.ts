import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  AdminDeviceQuery,
  DeviceReactivateRequest,
  DeviceRevokeRequest,
  SessionRevokeRequest,
} from '../contracts/auth.js';
import { PageQuery } from '../contracts/common.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { AllowArchivedWrite, Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { assertHeld } from '../rbac/assert-permission.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AdminUserCreateRequest, AdminUserQuery, AdminUserRolesRequest } from '../contracts/quotas.js';
import { QuotasService } from '../saas/quotas.service.js';
import { AdminSecurityService } from './admin-security.service.js';
import { AdminUsersService } from './admin-users.service.js';

/**
 * Organization admin screens (users, OA-28 devices, login history, sessions). Every route names its catalogue
 * permission (PHASE4_CONTRACT §7); reads are limited to the caller's data scope in the services (§5).
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
export class AdminController {
  constructor(
    private readonly security: AdminSecurityService,
    private readonly users: AdminUsersService,
    private readonly quotas: QuotasService,
  ) {}

  @RequirePermissions(PERM.orgProfileView)
  @Get('entitlements')
  @ApiOperation({ summary: 'Own plan: enabled modules, limits with usage, level quotas (read-only for the Org Admin)' })
  @ApiEnvelope('TenantEntitlements')
  entitlements(@Auth() auth: AuthContext) {
    return this.quotas.entitlements(auth.tenantId, { forOrganization: true });
  }

  @RequirePermissions(PERM.employeeView)
  @Get('users')
  @ApiOperation({ summary: 'Users of the organization (paged; search by name, code, mobile)' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('AdminUserList', { paginated: true })
  async listUsers(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(AdminUserQuery, query);
    const r = await this.users.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @RequirePermissions(PERM.employeeCreate)
  @Post('users')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({
    summary:
      'Create a user (quota-checked: 409 USER_LIMIT_EXCEEDED over the plan user limit, 409 ' +
      'HIERARCHY_LIMIT_EXCEEDED deeper than the plan, 409 QUOTA_EXCEEDED over the level quota)',
  })
  @ApiZodBody('AdminUserCreateRequest')
  @ApiEnvelope('AdminUserRow')
  createUser(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.users.create(auth, parseOrThrow(AdminUserCreateRequest, body));
  }

  @RequirePermissions(PERM.employeeView)
  @Get('users/:id')
  @ApiOperation({
    summary: 'User detail: roles (with status), union of confirmed channels, data scope, effective permissions',
  })
  @ApiEnvelope('AdminUserDetail')
  getUser(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.users.get(auth, uuidParam(id));
  }

  @RequirePermissions(PERM.employeeEdit, PERM.roleView)
  @Put('users/:id/roles')
  @ApiOperation({
    summary:
      'Replace the roles of a user (≥1 ACTIVE / RECONFIRMATION_REQUIRED role; version → 409 VERSION_CONFLICT; ' +
      'removing your own last role.record.manage role → 409 SELF_LOCKOUT; giving permissions you lack without ' +
      'role.record.manage → 403). Sessions on a channel the user lost are revoked (count returned)',
  })
  @ApiZodBody('AdminUserRolesRequest')
  @ApiEnvelope('AdminUserRolesResponse')
  setRoles(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.users.setRoles(auth, uuidParam(id), parseOrThrow(AdminUserRolesRequest, body));
  }

  @RequirePermissions(PERM.deviceView)
  @Get('devices')
  @ApiOperation({ summary: 'Devices of the organization (paged)' })
  @ApiQuery({ name: 'userId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'REVOKED', 'BLOCKED'] })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('AdminDeviceList', { paginated: true })
  async devices(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(AdminDeviceQuery, query);
    const r = await this.security.listDevices(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @RequirePermissions(PERM.deviceRevoke)
  @Post('devices/:id/revoke')
  @HttpCode(200)
  @AllowArchivedWrite()
  @ApiOperation({ summary: 'Revoke a device (optional remote wipe); its sessions are revoked immediately' })
  @ApiZodBody('DeviceRevokeRequest')
  @ApiEnvelope('AdminDevice')
  revokeDevice(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const input = parseOrThrow(DeviceRevokeRequest, body);
    if (input.wipe) assertHeld(req, PERM.deviceWipe);
    return this.security.revokeDevice(auth, uuidParam(id), input);
  }

  @RequirePermissions(PERM.deviceRevoke)
  @Post('devices/:id/reactivate')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Allow a revoked device again (e.g. a lost phone was found); clears the wipe order, respects the device limit',
  })
  @ApiZodBody('DeviceReactivateRequest')
  @ApiEnvelope('AdminDevice')
  reactivateDevice(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    const { reason } = parseOrThrow(DeviceReactivateRequest, body);
    return this.security.reactivateDevice(auth, uuidParam(id), reason);
  }

  @RequirePermissions(PERM.employeeView)
  @Get('users/:id/login-history')
  @ApiOperation({ summary: 'Login history of a user (paged)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('LoginHistoryList', { paginated: true })
  async loginHistory(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.security.loginHistory(auth, uuidParam(id), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @RequirePermissions(PERM.deviceView)
  @Get('sessions')
  @ApiOperation({ summary: 'Active sessions of the organization (optionally one user)' })
  @ApiQuery({ name: 'userId', required: false })
  @ApiEnvelope('AdminSessionList')
  sessions(@Auth() auth: AuthContext, @Query() query: unknown) {
    const { userId } = parseOrThrow(z.object({ userId: z.uuid().optional() }), query);
    return this.security.listSessions(auth, userId);
  }

  @RequirePermissions(PERM.deviceRevoke)
  @Post('sessions/:id/revoke')
  @HttpCode(200)
  @AllowArchivedWrite()
  @ApiOperation({ summary: 'Revoke a session' })
  @ApiZodBody('SessionRevokeRequest')
  @ApiEnvelope('RevokedResponse')
  revokeSession(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    const { reason } = parseOrThrow(SessionRevokeRequest, body);
    return this.security.revokeSession(auth, uuidParam(id), reason);
  }
}
