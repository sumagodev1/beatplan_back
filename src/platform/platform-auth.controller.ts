import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  PlatformForgotRequest,
  PlatformLoginRequest,
  PlatformRefreshRequest,
  PlatformResetRequest,
} from '../contracts/platform.js';
import { AuthThrottle, PlatformRoute, Public, RefreshThrottle } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { clientInfo } from '../security/client-info.js';
import { PlatformAuthService } from './platform-auth.service.js';
import { PlatformAuth, type PlatformAuthContext } from './platform-context.js';

/** Super Admin authentication — separate boundary, web only (contract §2). */
@ApiTags('platform')
@Controller('platform/auth')
@PlatformRoute()
export class PlatformAuthController {
  constructor(private readonly auth: PlatformAuthService) {}

  @Post('login')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Super Admin login (web only; lockout after repeated failures)' })
  @ApiZodBody('PlatformLoginRequest')
  @ApiEnvelope('PlatformTokenResponse')
  login(@Body() body: unknown, @Req() req: Request) {
    const { email, password, mfaCode } = parseOrThrow(PlatformLoginRequest, body);
    return this.auth.login(email, password, mfaCode, clientInfo(req));
  }

  @Post('refresh')
  @Public()
  @RefreshThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Rotate the platform refresh token (reuse revokes the family)' })
  @ApiZodBody('PlatformRefreshRequest')
  @ApiEnvelope('PlatformTokenResponse')
  refresh(@Body() body: unknown) {
    return this.auth.refresh(parseOrThrow(PlatformRefreshRequest, body).refreshToken);
  }

  @Post('logout')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Revoke the platform session of the given refresh token' })
  @ApiZodBody('PlatformRefreshRequest')
  @ApiEnvelope('LogoutResponse')
  logout(@Body() body: unknown) {
    return this.auth.logout(parseOrThrow(PlatformRefreshRequest, body).refreshToken);
  }

  @Post('password/forgot')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'E-mail a reset link (always {sent:true})' })
  @ApiZodBody('PlatformForgotRequest')
  @ApiEnvelope('PlatformForgotResponse')
  forgot(@Body() body: unknown, @Req() req: Request) {
    return this.auth.forgotPassword(parseOrThrow(PlatformForgotRequest, body).email, clientInfo(req));
  }

  @Post('password/reset')
  @Public()
  @AuthThrottle()
  @HttpCode(200)
  @ApiOperation({ summary: 'Set a new password with the e-mailed token; revokes all platform sessions' })
  @ApiZodBody('PlatformResetRequest')
  @ApiEnvelope('PasswordResetResponse')
  reset(@Body() body: unknown, @Req() req: Request) {
    const { token, newPassword } = parseOrThrow(PlatformResetRequest, body);
    return this.auth.resetPassword(token, newPassword, clientInfo(req));
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Current platform user' })
  @ApiEnvelope('PlatformUserInfo')
  me(@PlatformAuth() ctx: PlatformAuthContext) {
    return this.auth.me(ctx);
  }

  @Get('sessions')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Own platform sessions' })
  @ApiEnvelope('PlatformSessionList')
  sessions(@PlatformAuth() ctx: PlatformAuthContext) {
    return this.auth.sessions(ctx);
  }

  @Delete('sessions/:id')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke one of your platform sessions' })
  @ApiEnvelope('RevokedResponse')
  revoke(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string) {
    return this.auth.revokeSession(ctx, uuidParam(id));
  }
}
