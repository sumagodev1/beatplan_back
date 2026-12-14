import { Injectable } from '@nestjs/common';
import type { DeviceRegisterRequest } from '../contracts/auth.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Injectable()
export class DevicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /**
   * Registers (or refreshes) the caller's device and binds the current session to it. A revoked device can't
   * re-register itself — an admin must restore it (Phase 2 device admin, see GAPS).
   */
  async register(auth: AuthContext, input: DeviceRegisterRequest) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const key = {
        tenantId_userId_deviceKey: { tenantId: auth.tenantId, userId: auth.userId, deviceKey: input.deviceId },
      };
      const existing = await tx.device.findUnique({ where: key });
      if (existing?.status === 'REVOKED') throw new AppError('DEVICE_REVOKED', 'This device has been revoked');
      if (existing?.status === 'BLOCKED') throw new AppError('DEVICE_NOT_ALLOWED', 'This device is not allowed');
      const now = new Date();
      const fields = {
        platform: input.platform,
        model: input.model ?? null,
        osVersion: input.osVersion ?? null,
        appVersion: input.appVersion ?? null,
        appBuild: input.appBuild ?? null,
        pushToken: input.pushToken ?? null,
        lastSeenAt: now,
      };
      const device = existing
        ? await tx.device.update({ where: { id: existing.id }, data: fields })
        : await tx.device.create({
            data: { tenantId: auth.tenantId, userId: auth.userId, deviceKey: input.deviceId, ...fields },
          });
      await tx.session.update({ where: { id: auth.sessionId }, data: { deviceId: device.id, lastSeenAt: now } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: existing ? 'device.refreshed' : 'device.registered',
        entity: 'device',
        entityId: device.id,
        after: { platform: device.platform, model: device.model, appBuild: device.appBuild },
      });
      if (!existing) {
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'device',
          aggregateId: device.id,
          eventType: 'device.registered',
          payload: { userId: auth.userId, platform: device.platform },
        });
      }
      return { deviceId: device.deviceKey, status: device.status };
    });
  }
}
