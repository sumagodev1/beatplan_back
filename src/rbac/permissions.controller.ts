import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireRoles, SkipDevice } from '../common/decorators/route-flags.js';
import { ApiEnvelope } from '../openapi/api-docs.js';
import { PermissionsService } from './permissions.service.js';

@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/permissions')
@RequireRoles('ORG_ADMIN')
@SkipDevice()
export class PermissionsController {
  constructor(private readonly permissions: PermissionsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Permission catalogue by group (PLATFORM keys never listed). Permissions of modules the organization does not ' +
      'have are selectable:false (unavailableReason MODULE_NOT_ENABLED) and never add a channel',
  })
  @ApiEnvelope('PermissionCatalogueResponse')
  list(@Auth() auth: AuthContext) {
    return this.permissions.list(auth.tenantId);
  }
}
