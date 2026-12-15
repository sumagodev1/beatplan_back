import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  RoleCloneRequest,
  RoleConfirmChannelRequest,
  RoleCreateRequest,
  RoleDeactivateRequest,
  RoleFromTemplateRequest,
  RoleUpdateRequest,
  RoleVersionedReasonRequest,
} from '../contracts/admin.js';
import { PageQuery } from '../contracts/common.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { RequirePermissions } from './decorators.js';
import { PERM } from './permission-keys.js';
import { RolesService } from './roles.service.js';

/** PHASE4_CONTRACT §3 — roles, templates, access matrix, history. Reads role.record.view, writes role.record.manage. */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get('roles')
  @RequirePermissions(PERM.roleView)
  @ApiOperation({ summary: 'Roles of the organization with status, data scope, calculated and confirmed channel' })
  @ApiEnvelope('AdminRoleList')
  list(@Auth() auth: AuthContext) {
    return this.roles.list(auth);
  }

  @Get('roles/matrix')
  @RequirePermissions(PERM.roleView)
  @ApiOperation({ summary: 'Access matrix: every tenant permission key × every role' })
  @ApiEnvelope('RoleMatrix')
  matrix(@Auth() auth: AuthContext) {
    return this.roles.matrix(auth);
  }

  @Get('role-templates')
  @RequirePermissions(PERM.roleView)
  @ApiOperation({ summary: 'Default role templates (I.11) with the channel they calculate to in this organization' })
  @ApiEnvelope('RoleTemplateList')
  templates(@Auth() auth: AuthContext) {
    return this.roles.templates(auth);
  }

  @Get('roles/:id')
  @RequirePermissions(PERM.roleView)
  @ApiOperation({ summary: 'Role detail with permission keys and policy overrides' })
  @ApiEnvelope('AdminRoleDetail')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.roles.get(auth, uuidParam(id));
  }

  @Get('roles/:id/history')
  @RequirePermissions(PERM.roleView)
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiOperation({ summary: 'Role versions (snapshot, actor, reason), newest first' })
  @ApiEnvelope('RoleHistoryList', { paginated: true })
  async history(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.roles.history(auth, uuidParam(id), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('roles')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({
    summary:
      'Create a role: no permissions → DRAFT, else PENDING_CHANNEL_CONFIRMATION. Keys must exist, be tenant keys and ' +
      'selectable (400 with path)',
  })
  @ApiZodBody('RoleCreateRequest')
  @ApiEnvelope('RoleWriteResponse')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.roles.create(auth, parseOrThrow(RoleCreateRequest, body));
  }

  @Post('roles/from-template')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({ summary: 'Create a role from a template (permissions of modules not in the plan are left out)' })
  @ApiZodBody('RoleFromTemplateRequest')
  @ApiEnvelope('RoleWriteResponse')
  fromTemplate(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.roles.fromTemplate(auth, parseOrThrow(RoleFromTemplateRequest, body));
  }

  @Post('roles/:id/clone')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({ summary: 'Clone a role (new key and name); the copy needs its own channel confirmation' })
  @ApiZodBody('RoleCloneRequest')
  @ApiEnvelope('RoleWriteResponse')
  clone(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.roles.clone(auth, uuidParam(id), parseOrThrow(RoleCloneRequest, body));
  }

  @Patch('roles/:id')
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({
    summary:
      'Edit a role (version required → 409 VERSION_CONFLICT). On an ACTIVE role a changed calculated channel → ' +
      'RECONFIRMATION_REQUIRED (users keep the previous channel); permission changes apply at once',
  })
  @ApiZodBody('RoleUpdateRequest')
  @ApiEnvelope('RoleWriteResponse')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.roles.update(auth, uuidParam(id), parseOrThrow(RoleUpdateRequest, body));
  }

  @Post('roles/:id/confirm-channel')
  @HttpCode(200)
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({
    summary:
      'Confirm the calculated channel → ACTIVE. Body channel must equal the calculated one (409 CONFLICT ' +
      'CHANNEL_CHANGED). Sessions on a channel a holder lost are revoked (count returned)',
  })
  @ApiZodBody('RoleConfirmChannelRequest')
  @ApiEnvelope('RoleWriteResponse')
  confirm(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.roles.confirmChannel(auth, uuidParam(id), parseOrThrow(RoleConfirmChannelRequest, body));
  }

  @Post('roles/:id/deactivate')
  @HttpCode(200)
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({
    summary:
      'Deactivate (system roles cannot; a role held by users → 409 INVALID_TRANSITION ROLE_IN_USE unless ' +
      'reassignToRoleId moves them)',
  })
  @ApiZodBody('RoleDeactivateRequest')
  @ApiEnvelope('RoleWriteResponse')
  deactivate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.roles.deactivate(auth, uuidParam(id), parseOrThrow(RoleDeactivateRequest, body));
  }

  @Post('roles/:id/activate')
  @HttpCode(200)
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({ summary: 'Activate: ACTIVE when confirmed = calculated, else PENDING_CHANNEL_CONFIRMATION' })
  @ApiZodBody('RoleVersionedReasonRequest')
  @ApiEnvelope('RoleWriteResponse')
  activate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.roles.activate(auth, uuidParam(id), parseOrThrow(RoleVersionedReasonRequest, body));
  }

  @Delete('roles/:id')
  @RequirePermissions(PERM.roleManage)
  @ApiOperation({ summary: 'Soft delete: only a non-system role without users that was never ACTIVE (else 409)' })
  @ApiZodBody('RoleVersionedReasonRequest')
  @ApiEnvelope('RoleDeleteResponse')
  remove(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.roles.remove(auth, uuidParam(id), parseOrThrow(RoleVersionedReasonRequest, body));
  }
}
