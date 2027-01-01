import {
  correctionNow,
  correctionView,
  correctionWaiting,
  lockUser,
  requestProfileCorrection,
} from '../people/employee-profile.js';
import { attPolicy } from '../attendance/attendance-context.js';
import { deviceClockAudit, deviceMoment } from '../common/device-moment.js';
import { ClientRequests } from '../common/idempotency/client-requests.js';
import { Injectable, Optional } from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service.js';
import { AppVersionService } from '../app-config/app-version.service.js';
import type { DeviceHeartbeatRequest, DeviceRegisterRequest } from '../contracts/auth.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError, unauthenticated } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { logger } from '../common/logging/logger.js';
import type { UnsentWork } from '../contracts/unsent.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService, type TenantRef } from '../saas/entitlement.service.js';
import type { DeviceLimit } from '../contracts/people.js';
import type { resolvePolicy } from '../policy/policy-engine.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tenant } from '../generated/prisma/client.js';

/**
 * Device limit of one user (review M10): the user's EFFECTIVE policy `device.maxDevicesPerUser` (organization → role
 * → employee overrides, bounded by policy_fields) ∩ the plan entitlement. Read inside the caller's transaction.
 */
export async function deviceLimitFor(
  tx: Tx,
  policy: PolicyService,
  entitlements: EntitlementService,
  tenant: Tenant,
  userId: string,
) {
  return limitOf(await policy.effectiveFor(tx, tenant.id, userId), entitlements, tenant);
}

const LIMIT_PATH = 'device.maxDevicesPerUser';
async function limitOf(
  { effective }: Pick<ReturnType<typeof resolvePolicy>, 'effective'>,
  entitlements: EntitlementService,
  tenant: TenantRef,
) {
  const v = Number(effective.device?.maxDevicesPerUser);
  return entitlements.maxDevicesPerUser(tenant, Number.isInteger(v) && v >= 1 ? v : 1);
}

/** The same limit for display, of many people at once, with the policy layer it comes from. */
export async function deviceLimitsFor(
  tx: Tx,
  policy: PolicyService,
  entitlements: EntitlementService,
  tenant: TenantRef,
  userIds: readonly string[],
): Promise<Map<string, DeviceLimit>> {
  const out = new Map<string, DeviceLimit>();
  for (const [id, p] of await policy.effectiveForMany(tx, tenant.id, userIds))
    out.set(id, {
      ...(await limitOf(p, entitlements, tenant)),
      // the role's key is not told: seeing a device does not mean seeing the roles
      policySource: (p.sources[LIMIT_PATH] ?? 'DEFAULT').split(':')[0] as DeviceLimit['policySource'],
    });
  return out;
}
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { sameText } from '../common/like.js';

/**
 * Serializes device-binding decisions of one user (registration, admin reactivation): the user row is locked
 * FOR NO KEY UPDATE until the transaction ends, so two concurrent "count ACTIVE devices → insert" sequences can
 * never both pass the device limit.
 */
export async function lockUserForDeviceBinding(tx: Tx, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
}

/** P11-C51: what a phone reported; a time after now is a wrong clock. */
export const unsentData = (u: UnsentWork, now: Date) => {
  const oldest = u.oldestAt && u.operations + u.files > 0 ? new Date(u.oldestAt) : null;
  return {
    unsentOperations: u.operations,
    unsentFiles: u.files,
    unsentOldestAt: oldest && oldest > now ? now : oldest,
    unsentReportedAt: now,
  };
};

@Injectable()
export class DevicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly versions: AppVersionService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly entitlements: EntitlementService,
    private readonly policy: PolicyService,
    private readonly clientRequests: ClientRequests,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /**
   * Registers (or refreshes) the caller's device and binds the current session to it. Binding policy: at most
   * min(the user's effective `device.maxDevicesPerUser` policy, `max_devices_per_user` entitlement) ACTIVE devices per
   * user (close-out E6, review M10) → DEVICE_LIMIT_REACHED; re-registering the same
   * device id is idempotent. A revoked device cannot re-register itself (DEVICE_REVOKED + wipe). Contract C8: the
   * body deviceId must equal the X-Device-Id header (checked by the controller) and a session already bound to
   * another device is never re-bound (DEVICE_NOT_ALLOWED).
   */
  async register(auth: AuthContext, input: DeviceRegisterRequest) {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw unauthenticated('TOKEN_INVALID', 'Unknown organization');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await lockUserForDeviceBinding(tx, auth.userId);
      const limits = await deviceLimitFor(tx, this.policy, this.entitlements, tenant, auth.userId);
      const maxDevices = limits.maxDevices;
      const key = {
        tenantId_userId_deviceKey: { tenantId: auth.tenantId, userId: auth.userId, deviceKey: input.deviceId },
      };
      const existing = await tx.device.findUnique({ where: key });
      if (existing?.status === 'REVOKED') {
        throw new AppError('DEVICE_REVOKED', 'This device has been revoked', { wipe: existing.wipeRequested });
      }
      if (existing?.status === 'BLOCKED') throw new AppError('DEVICE_NOT_ALLOWED', 'This device is not allowed');
      const session = await tx.session.findUnique({ where: { id: auth.sessionId }, select: { deviceId: true } });
      if (!session) throw unauthenticated('TOKEN_INVALID', 'Session not found');
      if (session.deviceId && session.deviceId !== existing?.id) {
        throw new AppError('DEVICE_NOT_ALLOWED', 'This session is already bound to another device', {
          reason: 'SESSION_BOUND_TO_OTHER_DEVICE',
        });
      }
      if (!existing) {
        const active = await tx.device.count({ where: { userId: auth.userId, status: 'ACTIVE' } });
        if (active >= maxDevices) {
          throw new AppError(
            'DEVICE_LIMIT_REACHED',
            'The device limit for your account is reached. Ask your administrator to revoke the old device.',
            { ...limits },
          );
        }
      }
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
      RequestContext.set({ devicePk: device.id });
      // Phase 9: the legacy device push token feeds push_tokens (Expo push by default; POST /me/push-tokens names it)
      if (input.pushToken && this.notifications)
        await this.notifications.upsertPushToken(tx, auth.tenantId, auth.userId, device.id, 'EXPO', input.pushToken);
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
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'user',
          aggregateId: auth.userId,
          eventType: 'security.new_device_login',
          payload: { deviceId: device.id, platform: device.platform, model: device.model, sessionId: auth.sessionId },
        });
      }
      return { deviceId: device.deviceKey, status: device.status };
    });
  }

  /** P11-C51: the number that came with a push. Never a reason to fail the push, which is saved already. */
  async reportUnsent(auth: AuthContext, unsent: UnsentWork): Promise<void> {
    if (!auth.devicePk) return;
    const id = auth.devicePk;
    try {
      await this.prisma.withTenant(auth.tenantId, (tx) =>
        tx.device.updateMany({ where: { id, userId: auth.userId }, data: unsentData(unsent, new Date()) }),
      );
    } catch (err) {
      logger.warn({ err, tenantId: auth.tenantId }, 'the unsent count of a push could not be saved');
    }
  }

  /** Heartbeat on launch / resume: refreshes device facts and tells the app the current configurationVersion. */
  async heartbeat(auth: AuthContext, input: DeviceHeartbeatRequest) {
    if (!auth.devicePk) throw new AppError('DEVICE_NOT_ALLOWED', 'Device is not registered');
    const devicePk = auth.devicePk;
    if (input.pushToken && this.notifications) {
      const token = input.pushToken;
      await this.prisma.withTenant(auth.tenantId, (tx) =>
        this.notifications!.upsertPushToken(tx, auth.tenantId, auth.userId, devicePk, 'EXPO', token),
      );
    }
    const [device, tenant] = await this.prisma.withTenant(auth.tenantId, (tx) =>
      Promise.all([
        tx.device.update({
          where: { id: devicePk },
          data: {
            appVersion: input.appVersion,
            appBuild: input.appBuild,
            ...(input.osVersion !== undefined ? { osVersion: input.osVersion } : {}),
            ...(input.pushToken !== undefined ? { pushToken: input.pushToken } : {}),
            ...(input.batteryLevel !== undefined ? { batteryLevel: input.batteryLevel } : {}),
            ...(input.locationPermission !== undefined ? { locationPermission: input.locationPermission } : {}),
            ...(input.unsent ? unsentData(input.unsent, new Date()) : {}),
            lastSeenAt: new Date(),
          },
        }),
        tx.tenant.findUnique({ where: { id: auth.tenantId }, select: { configVersion: true, authzVersion: true } }),
      ]),
    );
    return {
      // Defence in depth, not dead code: DeviceGuard only admits ACTIVE devices, but an admin revoke that commits
      // between the guard and this update is reported here as REVOKED (+ wipe) instead of a stale ACTIVE.
      status: device.status === 'ACTIVE' ? ('ACTIVE' as const) : ('REVOKED' as const),
      wipe: device.wipeRequested,
      configurationVersion: await this.versions.configurationVersion(device.platform),
      // Tenant settings version (branding, policies, …): the app re-fetches bootstrap when it changes.
      tenantConfigVersion: tenant?.configVersion ?? 1,
      // Phase 4: roles / assignments / scopes version — re-fetch bootstrap (permissions, navigation) when it changes.
      authzVersion: tenant?.authzVersion ?? 1,
      serverTime: new Date().toISOString(),
    };
  }

  /**
   * MB-05 one-time profile confirmation (contract C9). The name may be corrected at any time through this call; the
   * e-mail only until the profile is confirmed (afterwards a different e-mail → 409 INVALID_TRANSITION; an admin
   * changes it). An e-mail used by another ACTIVE user of the organization → 409 DUPLICATE (also enforced by the
   * partial unique index idx_users_active_email).
   */
  async confirmProfile(
    auth: AuthContext,
    input: {
      name?: string;
      email?: string;
      correction?: { fields: string[]; note?: string | null };
      clientId?: string;
      deviceConfirmedAt?: string;
    },
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await lockUser(tx, auth.userId);
      const before = await tx.user.findUnique({ where: { id: auth.userId } });
      if (!before) throw unauthenticated('TOKEN_INVALID', 'User not found');
      // Sent before, however long ago: a later name, e-mail or decision about the correction stays as it is.
      const c = input.correction;
      const known =
        input.clientId &&
        !(await this.clientRequests.claim(tx, {
          tenantId: auth.tenantId,
          userId: auth.userId,
          kind: 'PROFILE_CONFIRM',
          clientId: input.clientId,
          recordId: auth.userId,
          content: [
            input.name ?? null,
            input.email ?? null,
            c ? [[...new Set(c.fields)].sort(), c.note ?? null] : null,
          ],
        }));
      if (known && before.profileConfirmedAt)
        return {
          profileConfirmedAt: before.profileConfirmedAt.toISOString(),
          deviceConfirmedAt: before.profileConfirmedDeviceAt?.toISOString() ?? null,
          correctionRequest: c ? await correctionNow(tx, auth.tenantId, auth.userId) : null,
        };
      const emailChanges =
        input.email !== undefined && input.email.toLowerCase() !== (before.email ?? '').toLowerCase();
      if (emailChanges && before.profileConfirmedAt) {
        throw new AppError(
          'INVALID_TRANSITION',
          'The profile is already confirmed; ask your administrator to change the e-mail',
          {
            field: 'email',
            profileConfirmedAt: before.profileConfirmedAt.toISOString(),
          },
        );
      }
      if (emailChanges) {
        const taken = await tx.user.count({
          where: {
            id: { not: auth.userId },
            status: 'ACTIVE',
            email: sameText(input.email!),
          },
        });
        if (taken > 0)
          throw new AppError('DUPLICATE', 'This e-mail is already used by another user', { field: 'email' });
      }
      // the same confirmation once more (the phone sends it again when no answer came): nothing new, nobody is told twice
      const waiting = input.correction
        ? await correctionWaiting(tx, auth.tenantId, auth.userId, input.correction)
        : null;
      if (
        before.profileConfirmedAt &&
        (input.name === undefined || input.name === before.name) &&
        !emailChanges &&
        (!input.correction || waiting)
      )
        return {
          profileConfirmedAt: before.profileConfirmedAt.toISOString(),
          deviceConfirmedAt: before.profileConfirmedDeviceAt?.toISOString() ?? null,
          correctionRequest: waiting ? correctionView(waiting) : null,
        };
      const now = new Date();
      const { effective } = await this.policy.effectiveFor(tx, auth.tenantId, auth.userId);
      const device = deviceMoment(input.deviceConfirmedAt, {
        now,
        toleranceMin: attPolicy(effective).clockSkewToleranceMin,
        notBefore: before.createdAt,
      });
      const user = await tx.user.update({
        where: { id: auth.userId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(emailChanges ? { email: input.email } : {}),
          ...(before.profileConfirmedAt ? {} : { profileConfirmedAt: now, profileConfirmedDeviceAt: device.at }),
        },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'user.profile_confirmed',
        entity: 'user',
        entityId: auth.userId,
        before: { name: before.name, email: before.email },
        after: {
          name: user.name,
          email: user.email,
          ...(device.at ? { deviceConfirmedAt: device.at.toISOString() } : {}),
        },
        ...(input.correction || device.sent
          ? {
              metadata: { ...(input.correction ? { correction: input.correction } : {}), ...deviceClockAudit(device) },
            }
          : {}),
      });
      const correctionRequest = input.correction
        ? correctionView(
            await requestProfileCorrection(tx, auth.tenantId, auth.userId, input.correction, input.clientId ?? null),
          )
        : null;
      if (input.correction)
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'user',
          aggregateId: auth.userId,
          eventType: 'employee.correction_requested',
          payload: { userId: auth.userId, fields: input.correction.fields },
        });
      return {
        profileConfirmedAt: user.profileConfirmedAt!.toISOString(),
        deviceConfirmedAt: user.profileConfirmedDeviceAt?.toISOString() ?? null,
        correctionRequest,
      };
    });
  }
}
