import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { channelsFromRoles, requestChannel } from '../../security/channels.js';
import { RequestContext } from '../context/request-context.js';
import { REQUIRE_CHANNEL } from '../decorators/route-flags.js';
import { AppError } from '../errors/app-error.js';
import { httpRequest, skipsTenantChain } from './guard-utils.js';

/**
 * F.1 step: login channel on every request. The request channel (X-App-Platform android/ios → MOBILE, web/absent →
 * WEB) must equal the channel recorded on the session, and must still be allowed for the user (union of role
 * channels until the Phase 4 permission → channel calculation). Otherwise CHANNEL_NOT_ALLOWED.
 */
@Injectable()
export class ChannelGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (skipsTenantChain(this.reflector, ctx)) return true;
    const req = httpRequest(ctx);
    const channel = requestChannel(req.header('x-app-platform'));
    const sessionChannel = req.beatplan?.sessionChannel;
    if (sessionChannel && sessionChannel !== channel) {
      throw new AppError('CHANNEL_NOT_ALLOWED', `This session was opened on ${sessionChannel}`, {
        channel,
        sessionChannel,
      });
    }
    const required = this.reflector.getAllAndOverride<'WEB' | 'MOBILE' | undefined>(REQUIRE_CHANNEL, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (required && (sessionChannel ?? channel) !== required) {
      throw new AppError('CHANNEL_NOT_ALLOWED', `This function is available on ${required} only`, {
        channel: sessionChannel ?? channel,
        required,
      });
    }
    const allowed = channelsFromRoles(req.beatplan?.roleChannels ?? []);
    if (!allowed.includes(channel)) {
      throw new AppError('CHANNEL_NOT_ALLOWED', 'Your role cannot use this channel', { channel, allowed });
    }
    RequestContext.set({ channel });
    return true;
  }
}
