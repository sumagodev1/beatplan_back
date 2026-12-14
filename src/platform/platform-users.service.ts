import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { sha256 } from '../auth/token.service.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type {
  PlatformUserCreateRequest,
  PlatformUserQuery,
  PlatformUserUpdateRequest,
} from '../contracts/platform-admin.js';
import { EmailAdapter } from '../common/email/email.adapter.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { PlatformUser, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { hashPassword } from '../security/password.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { SUPER_ADMIN } from './platform-roles.js';

type PTx = Prisma.TransactionClient;
/** Serializes role / status changes so two parallel demotions cannot remove the last Super Admin. */
const USERS_LOCK = 'platform-users-admin';

/** API status ↔ stored status (platform_users.status INACTIVE = DISABLED in the API). */
const apiStatus = (s: PlatformUser['status']) => (s === 'ACTIVE' ? 'ACTIVE' : 'DISABLED');
const dbStatus = (s: 'ACTIVE' | 'DISABLED') => (s === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE');

export const platformUserRow = (u: PlatformUser) => ({
  id: u.id,
  email: u.email,
  name: u.fullName,
  roles: [...u.roleKeys].sort(),
  status: apiStatus(u.status),
  lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
  createdAt: u.createdAt.toISOString(),
});

/**
 * Platform users and roles (close-out E1, J.2 #13). The role catalogue is data (platform_roles). Rules: nobody can
 * disable themselves or drop their own SUPER_ADMIN; the last ACTIVE SUPER_ADMIN can be neither disabled nor demoted
 * (409 INVALID_TRANSITION details.reason SELF / LAST_SUPER_ADMIN); disabling revokes every platform session.
 */
@Injectable()
export class PlatformUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    private readonly email: EmailAdapter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async roles() {
    const rows = await this.prisma.client.platformRole.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }],
    });
    return rows.map((r) => ({ key: r.key, name: r.name, description: r.description }));
  }

  private async assertRoles(tx: PTx, roles: string[]) {
    const known = new Set(
      (await tx.platformRole.findMany({ where: { key: { in: roles }, isActive: true }, select: { key: true } })).map(
        (r) => r.key,
      ),
    );
    const unknown = roles.filter((r) => !known.has(r));
    if (unknown.length) {
      throw new AppError('VALIDATION_FAILED', 'Unknown platform role', [
        { path: 'roles', message: unknown.join(', ') },
      ]);
    }
  }

  async list(q: z.infer<typeof PlatformUserQuery>) {
    const where: Prisma.PlatformUserWhereInput = {
      ...(q.q
        ? {
            OR: [
              { email: { contains: q.q, mode: 'insensitive' } },
              { fullName: { contains: q.q, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(q.role ? { roleKeys: { has: q.role } } : {}),
      ...(q.status ? { status: dbStatus(q.status) } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.platformUser.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.client.platformUser.count({ where }),
    ]);
    return { total, items: rows.map(platformUserRow) };
  }

  async create(input: z.infer<typeof PlatformUserCreateRequest>, actorId: string) {
    const roles = [...new Set(input.roles)];
    // Unusable random password: the user chooses one through the invitation link.
    const passwordHash = await hashPassword(randomBytes(32).toString('base64url'));
    const tokenId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + this.config.PLATFORM_INVITE_TTL_HOURS * 3600_000);
    let user: PlatformUser;
    try {
      user = await this.prisma.client.$transaction(async (tx) => {
        await this.assertRoles(tx, roles);
        const u = await tx.platformUser.create({
          data: { email: input.email, fullName: input.name, passwordHash, roleKeys: roles, status: 'ACTIVE' },
        });
        await tx.platformPasswordReset.create({
          data: { id: tokenId, platformUserId: u.id, tokenHash: sha256(secret), expiresAt },
        });
        await this.audit.record(tx, {
          actorPlatformUserId: actorId,
          action: 'platform.user.created',
          entity: 'platform_user',
          entityId: u.id,
          after: platformUserRow(u),
          reason: input.reason,
          metadata: { invitationExpiresAt: expiresAt.toISOString() },
        });
        return u;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'A platform user with this e-mail already exists');
      throw e;
    }
    // Invitation after commit: a mail failure never rolls the user back (the link can be re-sent via forgot password).
    let status: 'SENT' | 'FAILED' = 'SENT';
    try {
      const token = `${tokenId}.${secret}`;
      const link = `${this.config.PLATFORM_WEB_URL.replace(/\/$/, '')}/sa/reset-password?token=${encodeURIComponent(token)}&invite=1`;
      await this.email.send({
        to: user.email,
        subject: 'You have been invited to the Beatplan platform console',
        text: `Hello ${user.fullName},\n\nAn account was created for you on the Beatplan platform console.\n\nChoose your password within ${this.config.PLATFORM_INVITE_TTL_HOURS} hours:\n${link}\n\nIf you did not expect this, ignore this e-mail.`,
      });
    } catch (err) {
      status = 'FAILED';
      logger.warn({ err, platformUserId: user.id }, 'platform user invitation e-mail failed');
    }
    return {
      user: platformUserRow(user),
      invitation: { status, channel: 'EMAIL' as const, expiresAt: expiresAt.toISOString() },
    };
  }

  async update(id: string, input: z.infer<typeof PlatformUserUpdateRequest>, actorId: string) {
    const updated = await this.prisma.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${USERS_LOCK}, 0))`;
      const before = await tx.platformUser.findUnique({ where: { id } });
      if (!before) throw new AppError('NOT_FOUND', 'Platform user not found');
      const roles = input.roles ? [...new Set(input.roles)] : before.roleKeys;
      if (input.roles) await this.assertRoles(tx, roles);
      const status = input.status ? dbStatus(input.status) : before.status;
      const wasSa = before.status === 'ACTIVE' && before.roleKeys.includes(SUPER_ADMIN);
      const staysSa = status === 'ACTIVE' && roles.includes(SUPER_ADMIN);
      // The platform must keep one active Super Admin (checked first, so it also covers a self-change).
      if (wasSa && !staysSa) {
        const others = await tx.platformUser.count({
          where: { id: { not: id }, status: 'ACTIVE', roleKeys: { has: SUPER_ADMIN } },
        });
        if (others === 0) {
          throw new AppError('INVALID_TRANSITION', 'The last active Super Admin cannot be disabled or demoted', {
            reason: 'LAST_SUPER_ADMIN',
          });
        }
      }
      if (
        id === actorId &&
        (status !== 'ACTIVE' || (before.roleKeys.includes(SUPER_ADMIN) && !roles.includes(SUPER_ADMIN)))
      ) {
        throw new AppError('INVALID_TRANSITION', 'You cannot disable yourself or remove your own Super Admin role', {
          reason: 'SELF',
        });
      }
      const u = await tx.platformUser.update({ where: { id }, data: { roleKeys: roles, status } });
      let revokedSessions = 0;
      if (before.status === 'ACTIVE' && status !== 'ACTIVE') {
        const now = new Date();
        const sessions = await tx.platformSession.findMany({
          where: { platformUserId: id, revokedAt: null },
          select: { id: true },
        });
        const ids = sessions.map((s) => s.id);
        if (ids.length) {
          await tx.platformSession.updateMany({
            where: { id: { in: ids }, revokedAt: null },
            data: { revokedAt: now, revokeReason: 'USER_DISABLED' },
          });
          await tx.platformRefreshToken.updateMany({
            where: { sessionId: { in: ids }, revokedAt: null },
            data: { revokedAt: now },
          });
        }
        revokedSessions = ids.length;
      }
      await this.audit.record(tx, {
        actorPlatformUserId: actorId,
        action: 'platform.user.updated',
        entity: 'platform_user',
        entityId: id,
        before: platformUserRow(before),
        after: platformUserRow(u),
        reason: input.reason,
        metadata: { revokedSessions },
      });
      return u;
    });
    return platformUserRow(updated);
  }
}
