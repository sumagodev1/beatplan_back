import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { PlatformTokenResponse } from '../contracts/platform.js';
import {
  formatPlatformRefreshToken,
  parsePlatformRefreshToken,
  safeEqualHex,
  sha256,
  TokenService,
} from '../auth/token.service.js';
import { EmailAdapter } from '../common/email/email.adapter.js';
import { AppError, unauthenticated } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { retryOnSerializationFailure } from '../common/prisma-errors.js';
import type { PlatformUser, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ClientInfo } from '../security/client-info.js';
import { type LockoutPolicy, lockRemainingSeconds, registerFailure } from '../security/lockout.js';
import { burnPasswordCheck, checkPasswordPolicy, hashPassword, verifyPassword } from '../security/password.js';
import { PlatformAuditService } from './platform-audit.service.js';
import type { PlatformAuthContext } from './platform-context.js';
import { PlatformSettingsService } from './platform-settings.service.js';

type PTx = Prisma.TransactionClient;
type Outcome<T> = { ok: true; value: T } | { ok: false; error: AppError };
const fail = (error: AppError): { ok: false; error: AppError } => ({ ok: false, error });

/**
 * MFA hook (S04-053): behind the `platform.mfa` setting (off by default). No MFA provider exists yet (GAP), so
 * when the flag is on for an MFA-enrolled user, login is refused with details.mfaRequired instead of being skipped.
 */
export abstract class PlatformMfaVerifier {
  abstract verify(user: PlatformUser, code: string | undefined): Promise<boolean>;
}
export class NotConfiguredMfaVerifier extends PlatformMfaVerifier {
  verify(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

const userInfo = (u: PlatformUser) => ({ id: u.id, name: u.fullName, email: u.email, roles: u.roleKeys });

@Injectable()
export class PlatformAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly settings: PlatformSettingsService,
    private readonly audit: PlatformAuditService,
    private readonly email: EmailAdapter,
    private readonly mfa: PlatformMfaVerifier,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private history(tx: PTx, user: PlatformUser | null, email: string, client: ClientInfo, reason: string | null) {
    return tx.platformLoginHistory.create({
      data: {
        platformUserId: user?.id ?? null,
        email,
        success: reason === null,
        failureReason: reason,
        ip: client.ip,
        userAgent: client.userAgent,
      },
    });
  }

  private securityEvent(tx: PTx, userId: string | null, type: string, ip: string | null, metadata?: object) {
    return tx.platformSecurityEvent.create({
      data: { platformUserId: userId, type, ip, metadata: (metadata ?? undefined) as Prisma.InputJsonValue },
    });
  }

  async login(email: string, password: string, mfaCode: string | undefined, client: ClientInfo) {
    const lockout = await this.settings.lockout();
    const mfaOn = await this.settings.mfaEnabled();
    const outcome = await this.prisma.client.$transaction<
      Outcome<{ user: PlatformUser; sessionId: string; refresh: string }>
    >(async (tx) => {
      const invalid = new AppError('INVALID_CREDENTIALS', 'Invalid e-mail or password');
      const user = await tx.platformUser.findUnique({ where: { email } });
      if (!user) {
        await burnPasswordCheck(password);
        await this.history(tx, null, email, client, 'UNKNOWN_IDENTIFIER');
        return fail(invalid);
      }
      const lockedFor = lockRemainingSeconds(user.lockedUntil);
      if (lockedFor > 0) {
        await this.history(tx, user, email, client, 'ACCOUNT_LOCKED');
        return fail(
          new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', {
            retryAfterSeconds: lockedFor,
          }),
        );
      }
      if (!(await verifyPassword(user.passwordHash, password))) {
        const step = await this.countFailure(tx, user.id, lockout);
        await this.history(tx, user, email, client, 'WRONG_PASSWORD');
        if (step.alreadyLockedFor > 0) {
          return fail(
            new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', {
              retryAfterSeconds: step.alreadyLockedFor,
            }),
          );
        }
        if (!step.locked) return fail(invalid);
        await this.securityEvent(tx, user.id, 'SUSPICIOUS_LOGIN', client.ip, {
          reason: 'REPEATED_FAILURES',
          failedAttempts: lockout.maxFailedAttempts,
        });
        await this.audit.record(tx, {
          actorPlatformUserId: user.id,
          action: 'platform.auth.account_locked',
          entity: 'platform_user',
          entityId: user.id,
          metadata: { lockoutMinutes: lockout.lockoutMinutes },
        });
        return fail(
          new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', {
            retryAfterSeconds: lockout.lockoutMinutes * 60,
          }),
        );
      }
      if (user.status !== 'ACTIVE') {
        await this.history(tx, user, email, client, 'ACCOUNT_INACTIVE');
        return fail(new AppError('ACCOUNT_INACTIVE', 'This account is not active', { status: user.status }));
      }
      if (mfaOn && user.mfaEnabled && !(await this.mfa.verify(user, mfaCode))) {
        await this.history(tx, user, email, client, 'MFA_REQUIRED');
        return fail(new AppError('FORBIDDEN', 'Multi-factor verification is required', { mfaRequired: true }));
      }
      const now = new Date();
      // Suspicious-login signal: first successful login from this IP for a user who has logged in before.
      if (client.ip && user.lastLoginAt) {
        const seen = await tx.platformLoginHistory.count({
          where: { platformUserId: user.id, success: true, ip: client.ip },
        });
        if (seen === 0) await this.securityEvent(tx, user.id, 'NEW_IP_LOGIN', client.ip);
      }
      const session = await tx.platformSession.create({
        data: {
          platformUserId: user.id,
          ip: client.ip,
          userAgent: client.userAgent,
          lastSeenAt: now,
          expiresAt: this.tokens.platformRefreshExpiry(now),
        },
      });
      const refresh = await this.issueRefresh(tx, session.id, null);
      const updated = await tx.platformUser.update({
        where: { id: user.id },
        data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now },
      });
      await this.history(tx, user, email, client, null);
      await this.audit.record(tx, {
        actorPlatformUserId: user.id,
        action: 'platform.auth.login',
        entity: 'platform_session',
        entityId: session.id,
      });
      return { ok: true, value: { user: updated, sessionId: session.id, refresh } };
    });
    if (!outcome.ok) throw outcome.error;
    return this.tokenResponse(outcome.value.user, outcome.value.sessionId, outcome.value.refresh);
  }

  /**
   * Atomic lockout step (same rule as tenant login): row lock FOR NO KEY UPDATE, decision from the locked value,
   * an already-locked account is not counted again.
   */
  private async countFailure(
    tx: PTx,
    userId: string,
    policy: LockoutPolicy,
  ): Promise<{ locked: boolean; alreadyLockedFor: number }> {
    const rows = await tx.$queryRaw<{ failed_login_count: number; locked_until: Date | null }[]>`
      SELECT failed_login_count, locked_until FROM platform_users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    const row = rows[0];
    if (!row) return { locked: false, alreadyLockedFor: 0 };
    const now = new Date();
    const alreadyLockedFor = lockRemainingSeconds(row.locked_until, now);
    if (alreadyLockedFor > 0) return { locked: true, alreadyLockedFor };
    const step = registerFailure(row.failed_login_count, policy, now);
    await tx.platformUser.update({
      where: { id: userId },
      data: { failedLoginCount: step.failedCount, ...(step.locked ? { lockedUntil: step.lockedUntil } : {}) },
    });
    return { locked: step.locked, alreadyLockedFor: 0 };
  }

  private async tokenResponse(user: PlatformUser, sessionId: string, refresh: string): Promise<PlatformTokenResponse> {
    const accessToken = await this.tokens.signPlatformAccess({ sub: user.id, sid: sessionId });
    return { accessToken, refreshToken: refresh, expiresIn: this.tokens.accessTtlSeconds, user: userInfo(user) };
  }

  private async issueRefresh(tx: PTx, sessionId: string, parentId: string | null): Promise<string> {
    const id = randomUUID();
    const secret = this.tokens.newRefreshSecret();
    await tx.platformRefreshToken.create({
      data: { id, sessionId, parentId, tokenHash: sha256(secret), expiresAt: this.tokens.platformRefreshExpiry() },
    });
    return formatPlatformRefreshToken(id, secret);
  }

  /**
   * Rotating refresh with family reuse detection (S04-056); same rules as the tenant refresh: row lock on the
   * presented token, one internal retry on a serialization failure, grace window for a retried lost response
   * (REFRESH_REUSE_GRACE_SECONDS, contract C5) and details.reason on every 401 (C4).
   */
  async refresh(refreshToken: string): Promise<PlatformTokenResponse> {
    const parsed = parsePlatformRefreshToken(refreshToken);
    if (!parsed) throw unauthenticated('TOKEN_INVALID', 'Invalid refresh token');
    const idleMs = (await this.settings.security()).sessionIdleMinutes * 60_000;
    const outcome = await retryOnSerializationFailure(() =>
      this.prisma.client.$transaction<Outcome<{ user: PlatformUser; sessionId: string; refresh: string }>>((tx) =>
        this.rotate(tx, parsed.tokenId, parsed.secret, new Date(), idleMs),
      ),
    );
    if (!outcome.ok) throw outcome.error;
    return this.tokenResponse(outcome.value.user, outcome.value.sessionId, outcome.value.refresh);
  }

  private async rotate(
    tx: PTx,
    tokenId: string,
    secret: string,
    now: Date,
    idleMs: number,
  ): Promise<Outcome<{ user: PlatformUser; sessionId: string; refresh: string }>> {
    const invalid = unauthenticated('TOKEN_INVALID', 'Invalid refresh token');
    const expired = unauthenticated('SESSION_EXPIRED', 'Session expired. Please sign in again.');
    const lockedRows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM platform_refresh_tokens WHERE id = ${tokenId}::uuid FOR UPDATE`;
    if (!lockedRows.length) return fail(invalid);
    const token = await tx.platformRefreshToken.findUnique({ where: { id: tokenId } });
    if (!token || !safeEqualHex(sha256(secret), token.tokenHash)) return fail(invalid);
    const session = await tx.platformSession.findUnique({ where: { id: token.sessionId }, include: { user: true } });
    if (!session) return fail(invalid);
    if (session.revokedAt) {
      return fail(
        session.revokeReason === 'REFRESH_TOKEN_REUSE'
          ? unauthenticated('REFRESH_TOKEN_REUSE', 'Session revoked after refresh token reuse. Please sign in again.')
          : unauthenticated('SESSION_REVOKED', 'Session revoked. Please sign in again.'),
      );
    }
    if (session.expiresAt <= now) return fail(expired);
    // Idle timeout (platform.security.sessionIdleMinutes): a session not refreshed for that long is closed.
    const lastActive = session.lastSeenAt ?? session.createdAt;
    if (now.getTime() - lastActive.getTime() > idleMs) {
      await this.revokeSessions(tx, [session.id], 'IDLE_TIMEOUT');
      return fail(expired);
    }

    let graceChildren: string[] | null = null;
    if (token.usedAt || token.revokedAt) {
      const graceMs = this.config.REFRESH_REUSE_GRACE_SECONDS * 1000;
      const withinGrace = !!token.usedAt && !token.revokedAt && now.getTime() - token.usedAt.getTime() < graceMs;
      const children = withinGrace
        ? await tx.platformRefreshToken.findMany({
            where: { parentId: token.id },
            select: { id: true, usedAt: true, revokedAt: true },
          })
        : null;
      if (!children || children.some((c) => c.usedAt)) {
        await tx.platformSession.update({
          where: { id: session.id },
          data: { revokedAt: now, revokeReason: 'REFRESH_TOKEN_REUSE' },
        });
        await tx.platformRefreshToken.updateMany({
          where: { sessionId: session.id, revokedAt: null },
          data: { revokedAt: now },
        });
        await this.securityEvent(tx, session.platformUserId, 'REFRESH_TOKEN_REUSE', null, { sessionId: session.id });
        await this.audit.record(tx, {
          actorPlatformUserId: session.platformUserId,
          action: 'platform.auth.refresh_reuse_detected',
          entity: 'platform_session',
          entityId: session.id,
        });
        logger.warn({ sessionId: session.id }, 'platform refresh token reuse detected; session revoked');
        return fail(
          unauthenticated('REFRESH_TOKEN_REUSE', 'Session revoked after refresh token reuse. Please sign in again.'),
        );
      }
      graceChildren = children.filter((c) => !c.revokedAt).map((c) => c.id);
    } else if (token.expiresAt <= now) {
      return fail(expired);
    }
    if (session.user.status !== 'ACTIVE') {
      return fail(new AppError('ACCOUNT_INACTIVE', 'This account is not active'));
    }
    if (graceChildren) {
      if (graceChildren.length) {
        await tx.platformRefreshToken.updateMany({ where: { id: { in: graceChildren } }, data: { revokedAt: now } });
      }
      logger.info({ sessionId: session.id }, 'platform refresh retried within the grace window; sibling token issued');
    } else {
      const claimed = await tx.platformRefreshToken.updateMany({
        where: { id: token.id, usedAt: null },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) return fail(invalid);
    }
    await tx.platformSession.update({ where: { id: session.id }, data: { lastSeenAt: now } });
    const refresh = await this.issueRefresh(tx, session.id, token.id);
    return { ok: true, value: { user: session.user, sessionId: session.id, refresh } };
  }

  async logout(refreshToken: string) {
    const parsed = parsePlatformRefreshToken(refreshToken);
    if (!parsed) return { loggedOut: true as const };
    await this.prisma.client.$transaction(async (tx) => {
      const token = await tx.platformRefreshToken.findUnique({ where: { id: parsed.tokenId } });
      if (!token || !safeEqualHex(sha256(parsed.secret), token.tokenHash)) return;
      const session = await tx.platformSession.findUnique({ where: { id: token.sessionId } });
      if (!session || session.revokedAt) return;
      await this.revokeSessions(tx, [session.id], 'LOGOUT');
      await this.audit.record(tx, {
        actorPlatformUserId: session.platformUserId,
        action: 'platform.auth.logout',
        entity: 'platform_session',
        entityId: session.id,
      });
    });
    return { loggedOut: true as const };
  }

  private async revokeSessions(tx: PTx, ids: string[], reason: string) {
    if (!ids.length) return;
    const now = new Date();
    await tx.platformSession.updateMany({
      where: { id: { in: ids }, revokedAt: null },
      data: { revokedAt: now, revokeReason: reason },
    });
    await tx.platformRefreshToken.updateMany({
      where: { sessionId: { in: ids }, revokedAt: null },
      data: { revokedAt: now },
    });
  }

  async me(ctx: PlatformAuthContext) {
    const user = await this.prisma.client.platformUser.findUnique({ where: { id: ctx.platformUserId } });
    if (!user) throw unauthenticated('TOKEN_INVALID', 'User not found');
    return userInfo(user);
  }

  async sessions(ctx: PlatformAuthContext) {
    const rows = await this.prisma.client.platformSession.findMany({
      where: { platformUserId: ctx.platformUserId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((s) => ({
      id: s.id,
      createdAt: s.createdAt.toISOString(),
      lastUsedAt: s.lastSeenAt?.toISOString() ?? null,
      ip: s.ip,
      userAgent: s.userAgent,
      current: s.id === ctx.sessionId,
    }));
  }

  async revokeSession(ctx: PlatformAuthContext, sessionId: string) {
    await this.prisma.client.$transaction(async (tx) => {
      const s = await tx.platformSession.findFirst({ where: { id: sessionId, platformUserId: ctx.platformUserId } });
      if (!s) throw new AppError('NOT_FOUND', 'Session not found');
      if (s.revokedAt) return;
      await this.revokeSessions(tx, [s.id], 'USER_REVOKED');
      await this.audit.record(tx, {
        actorPlatformUserId: ctx.platformUserId,
        action: 'platform.auth.session_revoked',
        entity: 'platform_session',
        entityId: s.id,
        metadata: { by: 'self' },
      });
    });
    return { revoked: true as const };
  }

  /** Always `{sent:true}` (no enumeration). Reset link is e-mailed via the e-mail adapter. */
  async forgotPassword(email: string, client: ClientInfo) {
    const user = await this.prisma.client.platformUser.findUnique({ where: { email } });
    if (!user || user.status !== 'ACTIVE') return { sent: true as const };
    const id = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const now = new Date();
    await this.prisma.client.$transaction(async (tx) => {
      await tx.platformPasswordReset.updateMany({
        where: { platformUserId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await tx.platformPasswordReset.create({
        data: {
          id,
          platformUserId: user.id,
          tokenHash: sha256(secret),
          expiresAt: new Date(now.getTime() + this.config.PLATFORM_RESET_TOKEN_TTL_MINUTES * 60_000),
        },
      });
      await this.securityEvent(tx, user.id, 'PASSWORD_RESET_REQUESTED', client.ip);
    });
    const token = `${id}.${secret}`;
    const link = `${this.config.PLATFORM_WEB_URL.replace(/\/$/, '')}/sa/reset-password?token=${encodeURIComponent(token)}`;
    await this.email.send({
      to: user.email,
      subject: 'Reset your Beatplan platform password',
      text: `A password reset was requested for your Beatplan platform account.\n\nOpen this link within ${this.config.PLATFORM_RESET_TOKEN_TTL_MINUTES} minutes to choose a new password:\n${link}\n\nIf you did not request this, ignore this e-mail.`,
    });
    return { sent: true as const };
  }

  async resetPassword(token: string, newPassword: string, client: ClientInfo) {
    const invalid = new AppError('INVALID_CREDENTIALS', 'This reset link is invalid or has expired');
    const [id, secret] = token.split('.');
    if (!id || !secret || !/^[0-9a-f-]{36}$/i.test(id)) throw invalid;
    const policy = await this.settings.passwordPolicy();
    const reset = await this.prisma.client.platformPasswordReset.findUnique({ where: { id } });
    if (!reset || reset.usedAt || reset.expiresAt <= new Date() || !safeEqualHex(sha256(secret), reset.tokenHash)) {
      throw invalid;
    }
    const user = await this.prisma.client.platformUser.findUnique({ where: { id: reset.platformUserId } });
    if (!user || user.status !== 'ACTIVE') throw invalid;
    const rules = checkPasswordPolicy(newPassword, policy);
    if (rules.length) {
      throw new AppError('PASSWORD_POLICY_FAILED', 'The new password does not meet the password policy', { rules });
    }
    const passwordHash = await hashPassword(newPassword);
    await this.prisma.client.$transaction(async (tx) => {
      const claimed = await tx.platformPasswordReset.updateMany({
        where: { id: reset.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) throw invalid;
      await tx.platformUser.update({
        where: { id: user.id },
        data: { passwordHash, passwordChangedAt: new Date(), failedLoginCount: 0, lockedUntil: null },
      });
      const sessions = await tx.platformSession.findMany({
        where: { platformUserId: user.id, revokedAt: null },
        select: { id: true },
      });
      await this.revokeSessions(
        tx,
        sessions.map((s) => s.id),
        'PASSWORD_RESET',
      );
      await this.securityEvent(tx, user.id, 'PASSWORD_RESET', client.ip, { revokedSessions: sessions.length });
      await this.audit.record(tx, {
        actorPlatformUserId: user.id,
        action: 'platform.auth.password_reset',
        entity: 'platform_user',
        entityId: user.id,
        metadata: { revokedSessions: sessions.length },
      });
    });
    return { reset: true as const };
  }
}
