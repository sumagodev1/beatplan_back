import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PageQuery } from '../contracts/common.js';
import { SupportRevokeRequest } from '../contracts/support.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { AllowArchivedWrite, SkipDevice } from '../common/decorators/route-flags.js';
import { RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { SupportAccessService } from './support-access.service.js';

/** Org Admin: who at Sumago can view the organization, until when and why — and revoke it (S04-147). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/support-access')
@SkipDevice()
export class AdminSupportController {
  constructor(private readonly support: SupportAccessService) {}

  @Get()
  @RequirePermissions(PERM.orgProfileView)
  @ApiOperation({ summary: 'Support access grants of the organization (active and past)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('SupportGrantList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.support.listForTenantAdmin(auth, q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post(':id/revoke')
  @RequirePermissions(PERM.orgProfileManage)
  @HttpCode(200)
  @AllowArchivedWrite()
  @ApiOperation({ summary: 'Revoke Sumago support access immediately; audited' })
  @ApiZodBody('SupportRevokeRequest')
  @ApiEnvelope('SupportGrantRow')
  revoke(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    const { reason } = parseOrThrow(SupportRevokeRequest, body);
    return this.support.revokeByTenantAdmin(auth, uuidParam(id), reason);
  }
}
