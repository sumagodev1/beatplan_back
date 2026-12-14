import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { DiscoverRequest, LogoutRequest, OtpRequest, OtpVerifyRequest, RefreshRequest } from '../contracts/auth.js';
import { Public } from '../common/decorators/route-flags.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AuthService } from './auth.service.js';

/** Stricter per-IP limit for unauthenticated auth endpoints (resolved lazily from validated env). */
const AUTH_LIMIT = { default: { limit: () => Number(process.env.AUTH_RATE_LIMIT_MAX ?? 20), ttl: 60_000 } };

@ApiTags('auth')
@Controller('auth')
@Public()
@Throttle(AUTH_LIMIT)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('discover')
  @HttpCode(200)
  @ApiOperation({ summary: 'Resolve an organization by org code' })
  @ApiZodBody('DiscoverRequest')
  @ApiEnvelope('DiscoverResponse')
  discover(@Body() body: unknown) {
    const { orgCode } = parseOrThrow(DiscoverRequest, body);
    return this.auth.discover(orgCode);
  }

  @Post('otp/request')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a login OTP to a registered mobile (dev: console adapter, code 123456)' })
  @ApiZodBody('OtpRequest')
  @ApiEnvelope('OtpRequestResponse')
  requestOtp(@Body() body: unknown) {
    const { orgCode, mobile } = parseOrThrow(OtpRequest, body);
    return this.auth.requestOtp(orgCode, mobile);
  }

  @Post('otp/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify OTP → access token (15 min) + rotating refresh token' })
  @ApiZodBody('OtpVerifyRequest')
  @ApiEnvelope('TokenResponse')
  verifyOtp(@Body() body: unknown) {
    const { orgCode, mobile, otp } = parseOrThrow(OtpVerifyRequest, body);
    return this.auth.verifyOtp(orgCode, mobile, otp);
  }

  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ summary: 'Rotate refresh token (single use; reuse revokes the session)' })
  @ApiZodBody('RefreshRequest')
  @ApiEnvelope('TokenResponse')
  refresh(@Body() body: unknown) {
    const { refreshToken } = parseOrThrow(RefreshRequest, body);
    return this.auth.refresh(refreshToken);
  }

  @Post('logout')
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke the session of the given refresh token' })
  @ApiZodBody('LogoutRequest')
  @ApiEnvelope('LogoutResponse')
  logout(@Body() body: unknown) {
    const { refreshToken } = parseOrThrow(LogoutRequest, body);
    return this.auth.logout(refreshToken);
  }
}
