import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestContext } from '../context/request-context.js';
import { SKIP_DEVICE } from '../decorators/route-flags.js';
import { AppError } from '../errors/app-error.js';
import { flag, httpRequest, skipsTenantChain } from './guard-utils.js';

/**
 * F.1 step: device validation for mobile clients. The X-Device-Id must be a device registered by this user in this
 * tenant, ACTIVE, and — once the session is bound to a device — the same device. Revoked → DEVICE_REVOKED with details.wipe.
 */
@Injectable()
export class DeviceGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (skipsTenantChain(this.reflector, ctx) || flag(this.reflector, ctx, SKIP_DEVICE)) return true;
    const c = RequestContext.get();
    if (!c?.platform) return true; // web / non-mobile client
    const req = httpRequest(ctx);
    const deviceKey = req.header('x-device-id');
    if (!deviceKey) throw new AppError('DEVICE_NOT_ALLOWED', 'Device is not registered (X-Device-Id missing)');
    if (!c.tenantId || !c.userId) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    const { tenantId, userId } = c;

    const device = await this.prisma.withTenant(tenantId, (tx) =>
      tx.device.findUnique({ where: { tenantId_userId_deviceKey: { tenantId, userId, deviceKey } } }),
    );
    if (!device) throw new AppError('DEVICE_NOT_ALLOWED', 'Device is not registered for this user');
    if (device.status === 'REVOKED') {
      throw new AppError('DEVICE_REVOKED', 'This device has been revoked', { wipe: device.wipeRequested });
    }
    if (device.status !== 'ACTIVE') throw new AppError('DEVICE_NOT_ALLOWED', 'This device is not allowed');
    const bound = req.beatplan?.sessionDeviceId;
    if (bound && bound !== device.id) throw new AppError('DEVICE_NOT_ALLOWED', 'Session belongs to another device');
    RequestContext.set({ devicePk: device.id });
    return true;
  }
}
