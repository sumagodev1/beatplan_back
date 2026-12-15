import { Controller, Get, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { NAV_SURFACES, NavigationQuery } from '../contracts/rbac.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { ApiEnvelope } from '../openapi/api-docs.js';
import { authzOf } from './assert-permission.js';
import { AuthenticatedOnly } from './decorators.js';
import { NavigationService } from './navigation.service.js';

@ApiTags('auth')
@ApiBearerAuth()
@Controller('me')
@SkipDevice()
@AuthenticatedOnly()
export class NavigationController {
  constructor(private readonly navigation: NavigationService) {}

  @Get('navigation')
  @ApiQuery({ name: 'surface', enum: NAV_SURFACES })
  @ApiOperation({
    summary:
      'Menu items the caller may see on a surface (portal access + any-of permission + enabled module), nested; ' +
      'empty list when the caller has no access to the surface',
  })
  @ApiEnvelope('NavigationList')
  get(@Auth() auth: AuthContext, @Query() query: unknown, @Req() req: Request) {
    const q = parseOrThrow(NavigationQuery, query);
    return this.navigation.surface(auth.tenantId, authzOf(req), q.surface);
  }
}
