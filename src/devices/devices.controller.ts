import { RequireAnyPermission } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { Body, Controller, HttpCode, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { DeviceHeartbeatRequest, DeviceRegisterRequest, ProfileConfirmRequest } from '../contracts/auth.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { AllowArchivedWrite, Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { DevicesService } from './devices.service.js';

@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile')
@RequireChannel('MOBILE')
// Every /mobile/* route needs the mobile portal permission (audit L-2).
@RequireAnyPermission(PERM.mobileAccess)
export class DevicesController {
  constructor(private readonly devices: DevicesService) {}

  @Post('devices/register')
  @HttpCode(200)
  @SkipDevice()
  @Idempotent({ repeatable: true })
  @AllowArchivedWrite()
  @ApiOperation({
    summary:
      'Register this installation and bind the session to it (MOBILE only; body deviceId must equal X-Device-Id; a session bound to another device is refused)',
  })
  @ApiZodBody('DeviceRegisterRequest')
  @ApiEnvelope('DeviceRegisterResponse')
  register(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    const input = parseOrThrow(DeviceRegisterRequest, body);
    if (input.deviceId !== req.header('x-device-id')?.trim()) {
      throw new AppError('VALIDATION_FAILED', 'deviceId must equal the X-Device-Id header', [
        { path: 'deviceId', message: 'must equal X-Device-Id' },
      ]);
    }
    return this.devices.register(auth, input);
  }

  @Post('devices/heartbeat')
  @HttpCode(200)
  @AllowArchivedWrite()
  @ApiOperation({ summary: 'Device heartbeat (launch / resume): device facts in, status + configurationVersion out' })
  @ApiZodBody('DeviceHeartbeatRequest')
  @ApiEnvelope('DeviceHeartbeatResponse')
  heartbeat(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.devices.heartbeat(auth, parseOrThrow(DeviceHeartbeatRequest, body));
  }

  @Patch('profile/confirm')
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['forUserId'] })
  @ApiOperation({ summary: 'One-time profile confirmation after first login (MB-05)' })
  @ApiZodBody('ProfileConfirmRequest')
  @ApiEnvelope('ProfileConfirmResponse')
  confirmProfile(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.devices.confirmProfile(auth, parseOrThrow(ProfileConfirmRequest, body ?? {}));
  }
}
