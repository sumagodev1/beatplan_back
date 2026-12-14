import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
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
import { AllowArchivedWrite, RequireRoles, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AdminSecurityService } from './admin-security.service.js';

/**
 * Organization admin security screens (OA-28 devices, login history, sessions). Until the Phase 4 permission
 * engine, every route needs the seeded system role ORG_ADMIN (see DECISIONS_LOG).
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@RequireRoles('ORG_ADMIN')
@SkipDevice()
export class AdminController {
  constructor(private readonly security: AdminSecurityService) {}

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

  @Post('devices/:id/revoke')
  @HttpCode(200)
  @AllowArchivedWrite()
  @ApiOperation({ summary: 'Revoke a device (optional remote wipe); its sessions are revoked immediately' })
  @ApiZodBody('DeviceRevokeRequest')
  @ApiEnvelope('AdminDevice')
  revokeDevice(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.security.revokeDevice(auth, uuidParam(id), parseOrThrow(DeviceRevokeRequest, body));
  }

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

  @Get('sessions')
  @ApiOperation({ summary: 'Active sessions of the organization (optionally one user)' })
  @ApiQuery({ name: 'userId', required: false })
  @ApiEnvelope('AdminSessionList')
  sessions(@Auth() auth: AuthContext, @Query() query: unknown) {
    const { userId } = parseOrThrow(z.object({ userId: z.uuid().optional() }), query);
    return this.security.listSessions(auth, userId);
  }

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
