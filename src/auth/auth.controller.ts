import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  DiscoverRequest,
  LogoutRequest,
  OtpRequest,
  OtpResendRequest,
  OtpVerifyRequest,
  PasswordChangeRequest,
  PasswordForgotRequest,
  PasswordLoginRequest,
  PasswordResetRequest,
  RefreshRequest,
} from '../contracts/auth.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import {
  AllowArchivedWrite,
  AuthThrottle,
  LookupThrottle,
  Public,
  RefreshThrottle,
  SkipDevice,
} from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { clientInfo } from '../security/client-info.js';
import { AuthService } from './auth.service.js';
import { AuthenticatedOnly } from '../rbac/decorators.js';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('discover')
  @Public()
  @LookupThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Resolve an organization by org code, or by the domain of an e-mail address' })
  @ApiZodBody('DiscoverRequest')
  @ApiEnvelope('DiscoverResponse')
  discover(@Body() body: unknown) {
    return this.auth.discover(parseOrThrow(DiscoverRequest, body));
  }

  @Post('otp/request')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Send a login OTP (dev: console adapter, code 123456). Unknown / inactive / locked mobiles get the same response and nothing is sent',
  })
  @ApiZodBody('OtpRequest')
  @ApiEnvelope('OtpRequestResponse')
  requestOtp(@Body() body: unknown, @Req() req: Request) {
    const { orgCode, mobile } = parseOrThrow(OtpRequest, body);
    return this.auth.requestOtp(orgCode, mobile, clientInfo(req));
  }

  @Post('otp/resend')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Resend the login OTP (resend timer; RATE_LIMITED with retryAfterSeconds if too soon)' })
  @ApiZodBody('OtpResendRequest')
  @ApiEnvelope('OtpRequestResponse')
  resendOtp(@Body() body: unknown, @Req() req: Request) {
    const { orgCode, mobile } = parseOrThrow(OtpResendRequest, body);
    return this.auth.requestOtp(orgCode, mobile, clientInfo(req));
  }

  @Post('otp/verify')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Verify OTP → access token (15 min) + rotating refresh token. Channel from X-App-Platform' })
  @ApiZodBody('OtpVerifyRequest')
  @ApiEnvelope('TokenResponse')
  verifyOtp(@Body() body: unknown, @Req() req: Request) {
    const { orgCode, mobile, otp } = parseOrThrow(OtpVerifyRequest, body);
    return this.auth.verifyOtp(orgCode, mobile, otp, clientInfo(req));
  }

  @Post('password/login')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Password login; identifier = mobile, employee code or e-mail' })
  @ApiZodBody('PasswordLoginRequest')
  @ApiEnvelope('TokenResponse')
  passwordLogin(@Body() body: unknown, @Req() req: Request) {
    const { orgCode, identifier, password } = parseOrThrow(PasswordLoginRequest, body);
    return this.auth.passwordLogin(orgCode, identifier, password, clientInfo(req));
  }

  @Post('password/forgot')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a password-reset OTP (same response whether or not the mobile exists)' })
  @ApiZodBody('PasswordForgotRequest')
  @ApiEnvelope('OtpRequestResponse')
  forgotPassword(@Body() body: unknown, @Req() req: Request) {
    const { orgCode, mobile } = parseOrThrow(PasswordForgotRequest, body);
    return this.auth.forgotPassword(orgCode, mobile, clientInfo(req));
  }

  @Post('password/reset')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Reset the password with the reset OTP; revokes all of the user’s sessions' })
  @ApiZodBody('PasswordResetRequest')
  @ApiEnvelope('PasswordResetResponse')
  resetPassword(@Body() body: unknown, @Req() req: Request) {
    const { orgCode, mobile, otp, newPassword } = parseOrThrow(PasswordResetRequest, body);
    return this.auth.resetPassword(orgCode, mobile, otp, newPassword, clientInfo(req));
  }

  @Post('refresh')
  @Public()
  @RefreshThrottle()
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Rotate refresh token (single use; a retry within the grace window gets a sibling pair; other reuse revokes the session). 401 details.reason',
  })
  @ApiZodBody('RefreshRequest')
  @ApiEnvelope('TokenResponse')
  refresh(@Body() body: unknown) {
    const { refreshToken } = parseOrThrow(RefreshRequest, body);
    return this.auth.refresh(refreshToken);
  }

  @Post('logout')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke the session of the given refresh token' })
  @ApiZodBody('LogoutRequest')
  @ApiEnvelope('LogoutResponse')
  logout(@Body() body: unknown) {
    const { refreshToken } = parseOrThrow(LogoutRequest, body);
    return this.auth.logout(refreshToken);
  }

  @AuthenticatedOnly()
  @Post('password/change')
  @ApiBearerAuth()
  @SkipDevice()
  @AllowArchivedWrite()
  @HttpCode(200)
  @ApiOperation({ summary: 'Change own password (other sessions are signed out)' })
  @ApiZodBody('PasswordChangeRequest')
  @ApiEnvelope('PasswordChangeResponse')
  changePassword(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    const { currentPassword, newPassword } = parseOrThrow(PasswordChangeRequest, body);
    return this.auth.changePassword(auth, currentPassword, newPassword, clientInfo(req));
  }

  @AuthenticatedOnly()
  @Get('me')
  @ApiBearerAuth()
  @SkipDevice()
  @ApiOperation({ summary: 'Current user, organization, allowed channels and roles' })
  @ApiEnvelope('MeResponse')
  me(@Auth() auth: AuthContext) {
    return this.auth.me(auth);
  }

  @AuthenticatedOnly()
  @Get('sessions')
  @ApiBearerAuth()
  @SkipDevice()
  @ApiOperation({ summary: 'Own active sessions' })
  @ApiEnvelope('SessionList')
  sessions(@Auth() auth: AuthContext) {
    return this.auth.listOwnSessions(auth);
  }

  @AuthenticatedOnly()
  @Delete('sessions/:id')
  @ApiBearerAuth()
  @SkipDevice()
  @AllowArchivedWrite()
  @ApiOperation({ summary: 'Revoke one of your own sessions' })
  @ApiEnvelope('RevokedResponse')
  revokeSession(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.auth.revokeOwnSession(auth, uuidParam(id));
  }
}
