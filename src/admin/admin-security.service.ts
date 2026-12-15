import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, unauthenticated } from '../common/errors/app-error.js';
import { DEVICE_REVOKED_REASON } from '../common/guards/session-state.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { lockUserForDeviceBinding } from '../devices/devices.service.js';
import type { Device, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { ScopeService } from '../rbac/scope.service.js';

type DeviceWithUser = Device & { user: { id: string; name: string; employeeCode: string } };

function deviceRow(d: DeviceWithUser) {
  return {
    id: d.id,
    user: d.user,
    platform: d.platform,
    model: d.model,
    osVersion: d.osVersion,
    appVersion: d.appVersion,
    appBuild: d.appBuild,
    status: d.status,
    lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    revokedAt: d.revokedAt?.toISOString() ?? null,
    revokeReason: d.revokeReason,
    wipeRequested: d.wipeRequested,
  };
}

/** Tenant admin: devices, login history and sessions of the caller's organization only (RLS + token tenant). */
@Injectable()
export class AdminSecurityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly tenants: TenantDirectoryService,
    private readonly entitlements: EntitlementService,
    private readonly scope: ScopeService,
  ) {}

  private async withUsers(tx: Tx, devices: Device[]): Promise<DeviceWithUser[]> {
    const ids = [...new Set(devices.map((d) => d.userId))];
    const users = ids.length
      ? await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, employeeCode: true } })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return devices.map((d) => ({ ...d, user: byId.get(d.userId) ?? { id: d.userId, name: '', employeeCode: '' } }));
  }

  async listDevices(
    auth: AuthContext,
    q: { userId?: string; status?: Device['status']; page: number; pageSize: number },
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const visible = await this.scope.visible(tx, auth);
      const where: Prisma.DeviceWhereInput = {
        AND: [
          this.scope.where(visible, 'userId'),
          q.userId ? { userId: q.userId } : {},
          q.status ? { status: q.status } : {},
        ],
      };
      const [total, rows] = await Promise.all([
        tx.device.count({ where }),
        tx.device.findMany({
          where,
          orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
      ]);
      return { total, items: (await this.withUsers(tx, rows)).map(deviceRow) };
    });
  }

  /** Revoke (+ optional remote wipe): the device's sessions die immediately; its next call gets DEVICE_REVOKED. */
  async revokeDevice(auth: AuthContext, deviceId: string, input: { reason: string; wipe: boolean }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const device = await tx.device.findUnique({ where: { id: deviceId } });
      if (device) this.scope.assertVisible(await this.scope.visible(tx, auth), device.userId, 'Device');
      if (!device) throw new AppError('NOT_FOUND', 'Device not found');
      const now = new Date();
      const updated = await tx.device.update({
        where: { id: device.id },
        data: {
          status: 'REVOKED',
          revokedAt: device.revokedAt ?? now,
          revokedBy: auth.userId,
          revokeReason: input.reason,
          wipeRequested: input.wipe,
        },
      });
      const sessions = await tx.session.findMany({
        where: { deviceId: device.id, revokedAt: null },
        select: { id: true },
      });
      const ids = sessions.map((s) => s.id);
      if (ids.length) {
        await tx.session.updateMany({
          where: { id: { in: ids } },
          data: { revokedAt: now, revokeReason: DEVICE_REVOKED_REASON },
        });
        await tx.refreshToken.updateMany({
          where: { sessionId: { in: ids }, revokedAt: null },
          data: { revokedAt: now },
        });
      }
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'device.revoked',
        entity: 'device',
        entityId: device.id,
        before: { status: device.status, wipeRequested: device.wipeRequested },
        after: { status: updated.status, wipeRequested: updated.wipeRequested },
        reason: input.reason,
        metadata: { wipe: input.wipe, revokedSessions: ids.length, deviceUserId: device.userId },
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'device',
        aggregateId: device.id,
        eventType: 'device.revoked',
        payload: { userId: device.userId, wipe: input.wipe, revokedSessions: ids.length },
      });
      const [row] = await this.withUsers(tx, [updated]);
      return deviceRow(row!);
    });
  }

  /**
   * Re-allow a REVOKED device (lost phone found, revoked by mistake). The device limit still applies, the pending
   * wipe order is cleared and the user must sign in again (old sessions stay revoked). Audited with a reason.
   */
  async reactivateDevice(auth: AuthContext, deviceId: string, reason: string) {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw unauthenticated('TOKEN_INVALID', 'Unknown organization');
    const limits = await this.entitlements.maxDevicesPerUser(tenant);
    const maxDevices = limits.maxDevices;
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const device = await tx.device.findUnique({ where: { id: deviceId } });
      if (device) this.scope.assertVisible(await this.scope.visible(tx, auth), device.userId, 'Device');
      if (!device) throw new AppError('NOT_FOUND', 'Device not found');
      if (device.status !== 'REVOKED') {
        throw new AppError('INVALID_TRANSITION', 'Only a revoked device can be reactivated', { status: device.status });
      }
      // Same per-user serialization as registration: the limit check and the status change are atomic.
      await lockUserForDeviceBinding(tx, device.userId);
      const active = await tx.device.count({ where: { userId: device.userId, status: 'ACTIVE' } });
      if (active >= maxDevices) {
        throw new AppError('DEVICE_LIMIT_REACHED', 'The user already has the maximum number of active devices', {
          ...limits,
        });
      }
      const updated = await tx.device.update({
        where: { id: device.id },
        data: { status: 'ACTIVE', revokedAt: null, revokedBy: null, revokeReason: null, wipeRequested: false },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'device.reactivated',
        entity: 'device',
        entityId: device.id,
        before: { status: device.status, wipeRequested: device.wipeRequested, revokeReason: device.revokeReason },
        after: { status: updated.status, wipeRequested: updated.wipeRequested },
        reason,
        metadata: { deviceUserId: device.userId },
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'device',
        aggregateId: device.id,
        eventType: 'device.reactivated',
        payload: { userId: device.userId },
      });
      const [row] = await this.withUsers(tx, [updated]);
      return deviceRow(row!);
    });
  }

  async loginHistory(auth: AuthContext, userId: string, page: number, pageSize: number) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (user) this.scope.assertVisible(await this.scope.visible(tx, auth), user.id);
      if (!user) throw new AppError('NOT_FOUND', 'User not found');
      const where = { userId };
      const [total, rows] = await Promise.all([
        tx.loginHistory.count({ where }),
        tx.loginHistory.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          identifier: r.identifier,
          method: r.method,
          channel: r.channel,
          success: r.success,
          failureReason: r.failureReason,
          ip: r.ip,
          userAgent: r.userAgent,
          deviceId: r.deviceKey,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    });
  }

  async listSessions(auth: AuthContext, userId?: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const visible = await this.scope.visible(tx, auth);
      const sessions = await tx.session.findMany({
        where: {
          AND: [
            { revokedAt: null, expiresAt: { gt: new Date() } },
            this.scope.where(visible, 'userId'),
            userId ? { userId } : {},
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      });
      const deviceIds = sessions.map((s) => s.deviceId).filter((d): d is string => !!d);
      const devices = deviceIds.length
        ? await tx.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, deviceKey: true } })
        : [];
      const keyOf = new Map(devices.map((d) => [d.id, d.deviceKey]));
      const userIds = [...new Set(sessions.map((s) => s.userId))];
      const users = userIds.length
        ? await tx.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true, employeeCode: true },
          })
        : [];
      const userOf = new Map(users.map((u) => [u.id, u]));
      return sessions.map((s) => ({
        id: s.id,
        userId: s.userId,
        user: userOf.get(s.userId) ?? { id: s.userId, name: '', employeeCode: '' },
        channel: s.channel as 'WEB' | 'MOBILE',
        deviceId: s.deviceId ? (keyOf.get(s.deviceId) ?? null) : null,
        method: s.method,
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastSeenAt?.toISOString() ?? null,
        ip: s.ip,
        userAgent: s.userAgent,
      }));
    });
  }

  async revokeSession(auth: AuthContext, sessionId: string, reason: string) {
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const session = await tx.session.findUnique({ where: { id: sessionId } });
      if (session) this.scope.assertVisible(await this.scope.visible(tx, auth), session.userId, 'Session');
      if (!session) throw new AppError('NOT_FOUND', 'Session not found');
      if (session.revokedAt) return;
      const now = new Date();
      await tx.session.update({ where: { id: session.id }, data: { revokedAt: now, revokeReason: 'ADMIN_REVOKED' } });
      await tx.refreshToken.updateMany({ where: { sessionId: session.id, revokedAt: null }, data: { revokedAt: now } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'auth.session_revoked',
        entity: 'session',
        entityId: session.id,
        reason,
        metadata: { by: 'admin', sessionUserId: session.userId },
      });
    });
    return { revoked: true as const };
  }
}
