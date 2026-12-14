import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DeviceRegisterRequest } from '../contracts/auth.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { DevicesService } from './devices.service.js';

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/devices')
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Post('register')
  @HttpCode(200)
  @SkipDevice()
  @Idempotent()
  @ApiOperation({ summary: 'Register this installation (deviceId = X-Device-Id) and bind the session to it' })
  @ApiZodBody('DeviceRegisterRequest')
  @ApiEnvelope('DeviceRegisterResponse')
  register(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.devices.register(auth, parseOrThrow(DeviceRegisterRequest, body));
  }
}
