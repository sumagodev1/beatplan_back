import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireChannel } from '../common/decorators/route-flags.js';
import { ApiEnvelope } from '../openapi/api-docs.js';
import { BootstrapService } from './bootstrap.service.js';

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile')
@RequireChannel('MOBILE')
export class BootstrapController {
  constructor(private readonly bootstrap: BootstrapService) {}

  @Get('bootstrap')
  @ApiOperation({ summary: 'User, tenant branding, permissions, policies and workflows for the mobile app' })
  @ApiEnvelope('BootstrapResponse')
  get(@Auth() auth: AuthContext) {
    return this.bootstrap.get(auth);
  }
}
