import { RequireAnyPermission } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { LocationDisclosureRequest } from '../contracts/auth.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { ApiZodBody } from '../openapi/api-docs.js';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel } from '../common/decorators/route-flags.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { ApiEnvelope } from '../openapi/api-docs.js';
import { BootstrapService, LocationDisclosureService } from './bootstrap.service.js';

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile')
@RequireChannel('MOBILE')
// Every /mobile/* route needs the mobile portal permission (audit L-2).
@RequireAnyPermission(PERM.mobileAccess)
export class BootstrapController {
  constructor(
    private readonly bootstrap: BootstrapService,
    private readonly disclosure: LocationDisclosureService,
  ) {}

  @Get('bootstrap')
  @ApiOperation({
    summary:
      'User, tenant branding, effective permissions / channels / data scope / roles / authzVersion, ' +
      'mustAcceptLocationDisclosure, policies and workflows for the mobile app',
  })
  @ApiEnvelope('BootstrapResponse')
  get(@Auth() auth: AuthContext) {
    return this.bootstrap.get(auth);
  }

  @Post('me/location-disclosure')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['forUserId'] })
  @ApiOperation({
    summary:
      'Accept the background-location disclosure (prominent disclosure shown by the app). Until accepted, field sync ' +
      'operations are BLOCKED_BY_POLICY / FORBIDDEN details.reason LOCATION_DISCLOSURE. Repeating it is harmless.',
  })
  @ApiZodBody('LocationDisclosureRequest')
  @ApiEnvelope('LocationDisclosureResponse')
  acceptDisclosure(@Auth() auth: AuthContext, @Body() body: unknown) {
    const { textVersion, deviceAcceptedAt } = parseOrThrow(LocationDisclosureRequest, body);
    return this.disclosure.accept(auth, textVersion, deviceAcceptedAt);
  }
}
