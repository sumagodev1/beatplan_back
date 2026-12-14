import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { TokenResponse } from '../contracts/auth.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { Tenant } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { assertTenantOperational } from '../tenancy/tenant-access.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { generateOtp, hashOtp } from './otp.js';
import { SmsAdapter } from './sms/sms.adapter.js';
import { formatRefreshToken, parseRefreshToken, safeEqualHex, sha256, TokenService } from './token.service.js';

const OTP_WINDOW_MS = 15 * 60 * 1000;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly tokens: TokenService,
    private readonly sms: SmsAdapter,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private async operationalTenant(orgCode: string): Promise<Tenant> {
    const tenant = await this.tenants.findByCode(orgCode);
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    assertTenantOperational(tenant.status);
    return tenant;
  }

  async discover(orgCode: string) {
    const tenant = await this.operationalTenant(orgCode);
    return { tenantName: tenant.name, orgCode: tenant.code, loginMethods: ['OTP'] };
  }

  async requestOtp(orgCode: string, mobile: string) {
    const tenant = await this.operationalTenant(orgCode);
    const now = Date.now();
    const code = generateOtp(this.config.OTP_DEV_FIXED_CODE);

    await this.prisma.withTenant(tenant.id, async (tx) => {
      const user = await tx.user.findFirst({ where: { mobile, status: 'ACTIVE' } });
      if (!user) throw new AppError('NOT_FOUND', 'Mobile number not registered');

      const recent = await tx.otpChallenge.findMany({
        where: { userId: user.id, createdAt: { gt: new Date(now - OTP_WINDOW_MS) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const last = recent[0];
      if (last && now - last.createdAt.getTime() < this.config.OTP_RESEND_SECONDS * 1000) {
        const wait = Math.ceil((this.config.OTP_RESEND_SECONDS * 1000 - (now - last.createdAt.getTime())) / 1000);
        throw new AppError('RATE_LIMITED', 'Please wait before requesting another OTP', { retryAfterSeconds: wait });
      }
      if (recent.length >= this.config.OTP_MAX_PER_WINDOW) {
        throw new AppError('RATE_LIMITED', 'Too many OTP requests. Try again later.', { retryAfterSeconds: 900 });
      }
      // Older open challenges are superseded.
      await tx.otpChallenge.updateMany({
        where: { userId: user.id, consumedAt: null },
        data: { consumedAt: new Date(now) },
      });
      const id = randomUUID();
      await tx.otpChallenge.create({
        data: {
          id,
          tenantId: tenant.id,
          userId: user.id,
          codeHash: hashOtp(code, this.config.OTP_PEPPER, id),
          expiresAt: new Date(now + this.config.OTP_TTL_SECONDS * 1000),
        },
      });
      await this.audit.record(tx, {
        tenantId: tenant.id,
        actorUserId: user.id,
        action: 'auth.otp_requested',
        entity: 'user',
        entityId: user.id,
      });
    });

    await this.sms.sendOtp({ mobile, code, tenantName: tenant.name, ttlSeconds: this.config.OTP_TTL_SECONDS });
    return { resendAfterSeconds: this.config.OTP_RESEND_SECONDS, expiresInSeconds: this.config.OTP_TTL_SECONDS };
  }

  async verifyOtp(orgCode: string, mobile: string, otp: string): Promise<TokenResponse> {
    const tenant = await this.operationalTenant(orgCode);
    const now = new Date();

    type Outcome =
      { ok: true; tokens: { sessionId: string; userId: string; refresh: string } } | { ok: false; error: AppError };
    const outcome = await this.prisma.withTenant<Outcome>(tenant.id, async (tx) => {
      const user = await tx.user.findFirst({ where: { mobile, status: 'ACTIVE' } });
      const invalid = new AppError('VALIDATION_FAILED', 'Invalid or expired OTP');
      if (!user) return { ok: false, error: invalid };
      const challenge = await tx.otpChallenge.findFirst({
        where: { userId: user.id, consumedAt: null, expiresAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
      });
      if (!challenge) return { ok: false, error: invalid };
      if (challenge.attempts >= this.config.OTP_MAX_ATTEMPTS) {
        return { ok: false, error: new AppError('RATE_LIMITED', 'Too many wrong attempts. Request a new OTP.') };
      }
      const matches = safeEqualHex(hashOtp(otp, this.config.OTP_PEPPER, challenge.id), challenge.codeHash);
      if (!matches) {
        // Persist the failed attempt (this transaction commits; the error is thrown after it).
        await tx.otpChallenge.update({ where: { id: challenge.id }, data: { attempts: { increment: 1 } } });
        await this.audit.record(tx, {
          tenantId: tenant.id,
          actorUserId: user.id,
          action: 'auth.otp_failed',
          entity: 'user',
          entityId: user.id,
        });
        const remaining = Math.max(0, this.config.OTP_MAX_ATTEMPTS - challenge.attempts - 1);
        return {
          ok: false,
          error: new AppError('VALIDATION_FAILED', 'Invalid or expired OTP', { attemptsRemaining: remaining }),
        };
      }
      await tx.otpChallenge.update({ where: { id: challenge.id }, data: { consumedAt: now } });
      const session = await tx.session.create({
        data: { tenantId: tenant.id, userId: user.id, expiresAt: this.tokens.refreshExpiry(now) },
      });
      const refresh = await this.issueRefresh(tx, tenant.id, session.id, null);
      await this.audit.record(tx, {
        tenantId: tenant.id,
        actorUserId: user.id,
        action: 'auth.login',
        entity: 'session',
        entityId: session.id,
        metadata: { method: 'OTP' },
      });
      await this.outbox.enqueue(tx, {
        tenantId: tenant.id,
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: 'auth.login',
        payload: { sessionId: session.id },
      });
      return { ok: true, tokens: { sessionId: session.id, userId: user.id, refresh } };
    });

    if (!outcome.ok) throw outcome.error;
    const accessToken = await this.tokens.signAccess({
      sub: outcome.tokens.userId,
      tid: tenant.id,
      sid: outcome.tokens.sessionId,
    });
    return { accessToken, refreshToken: outcome.tokens.refresh, expiresIn: this.tokens.accessTtlSeconds };
  }

  private async issueRefresh(tx: Tx, tenantId: string, sessionId: string, parentId: string | null): Promise<string> {
    const id = randomUUID();
    const secret = this.tokens.newRefreshSecret();
    await tx.refreshToken.create({
      data: { id, tenantId, sessionId, parentId, tokenHash: sha256(secret), expiresAt: this.tokens.refreshExpiry() },
    });
    return formatRefreshToken(tenantId, id, secret);
  }

  /**
   * Rotating refresh with reuse detection: each refresh token works once. Presenting an already-used (or revoked)
   * token revokes the whole session family — a stolen token cannot outlive the legitimate client's next refresh.
   */
  async refresh(refreshToken: string): Promise<TokenResponse> {
    const parsed = parseRefreshToken(refreshToken);
    const invalid = new AppError('UNAUTHENTICATED', 'Invalid refresh token');
    if (!parsed) throw invalid;
    const tenant = await this.tenants.findById(parsed.tenantId);
    if (!tenant) throw invalid;
    assertTenantOperational(tenant.status);
    const now = new Date();

    type Outcome = { ok: true; userId: string; sessionId: string; refresh: string } | { ok: false; error: AppError };
    const outcome = await this.prisma.withTenant<Outcome>(
      tenant.id,
      async (tx) => {
        const token = await tx.refreshToken.findUnique({ where: { id: parsed.tokenId } });
        if (!token || !safeEqualHex(sha256(parsed.secret), token.tokenHash)) return { ok: false, error: invalid };
        const session = await tx.session.findUnique({ where: { id: token.sessionId } });
        if (!session || session.revokedAt || session.expiresAt <= now) return { ok: false, error: invalid };

        if (token.usedAt || token.revokedAt) {
          await tx.session.update({
            where: { id: session.id },
            data: { revokedAt: now, revokeReason: 'REFRESH_TOKEN_REUSE' },
          });
          await tx.refreshToken.updateMany({
            where: { sessionId: session.id, revokedAt: null },
            data: { revokedAt: now },
          });
          await this.audit.record(tx, {
            tenantId: tenant.id,
            actorUserId: session.userId,
            action: 'auth.refresh_reuse_detected',
            entity: 'session',
            entityId: session.id,
          });
          await this.outbox.enqueue(tx, {
            tenantId: tenant.id,
            aggregateType: 'session',
            aggregateId: session.id,
            eventType: 'security.refresh_token_reuse',
            payload: { userId: session.userId },
          });
          logger.warn({ sessionId: session.id }, 'refresh token reuse detected; session revoked');
          return { ok: false, error: new AppError('UNAUTHENTICATED', 'Session revoked. Please log in again.') };
        }
        if (token.expiresAt <= now) return { ok: false, error: invalid };

        const user = await tx.user.findUnique({ where: { id: session.userId } });
        if (user?.status !== 'ACTIVE') return { ok: false, error: invalid };
        if (session.deviceId) {
          const device = await tx.device.findUnique({ where: { id: session.deviceId } });
          if (device?.status === 'REVOKED')
            return { ok: false, error: new AppError('DEVICE_REVOKED', 'This device has been revoked') };
        }
        // Conditional update = only one concurrent refresh can win the rotation.
        const claimed = await tx.refreshToken.updateMany({
          where: { id: token.id, usedAt: null },
          data: { usedAt: now },
        });
        if (claimed.count !== 1) return { ok: false, error: invalid };
        await tx.session.update({ where: { id: session.id }, data: { lastSeenAt: now } });
        const refresh = await this.issueRefresh(tx, tenant.id, session.id, token.id);
        return { ok: true, userId: session.userId, sessionId: session.id, refresh };
      },
      { isolationLevel: 'Serializable' },
    );
    if (!outcome.ok) throw outcome.error;
    const accessToken = await this.tokens.signAccess({ sub: outcome.userId, tid: tenant.id, sid: outcome.sessionId });
    return { accessToken, refreshToken: outcome.refresh, expiresIn: this.tokens.accessTtlSeconds };
  }

  /** Revokes the session (token family) the refresh token belongs to. Idempotent: unknown tokens still succeed. */
  async logout(refreshToken: string): Promise<{ loggedOut: true }> {
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) return { loggedOut: true };
    const tenant = await this.tenants.findById(parsed.tenantId);
    if (!tenant) return { loggedOut: true };
    const now = new Date();
    await this.prisma.withTenant(tenant.id, async (tx) => {
      const token = await tx.refreshToken.findUnique({ where: { id: parsed.tokenId } });
      if (!token || !safeEqualHex(sha256(parsed.secret), token.tokenHash)) return;
      const session = await tx.session.findUnique({ where: { id: token.sessionId } });
      if (!session || session.revokedAt) return;
      await tx.session.update({ where: { id: session.id }, data: { revokedAt: now, revokeReason: 'LOGOUT' } });
      await tx.refreshToken.updateMany({ where: { sessionId: session.id, revokedAt: null }, data: { revokedAt: now } });
      await this.audit.record(tx, {
        tenantId: tenant.id,
        actorUserId: session.userId,
        action: 'auth.logout',
        entity: 'session',
        entityId: session.id,
      });
    });
    return { loggedOut: true };
  }
}
