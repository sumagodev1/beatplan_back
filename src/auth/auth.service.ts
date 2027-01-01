import { ORG_SETTINGS_DEFAULTS } from '../org-setup/org-defaults.js';
import { readBranding } from '../tenants/branding.js';
import { AttendanceContext } from '../attendance/attendance-context.js';
import { HierarchyService } from '../hierarchy/hierarchy.service.js';
import { scopesView } from '../rbac/scope.js';
import { randomUUID } from 'node:crypto';
import { employeeProfileOf } from '../people/employee-profile.js';
import { Inject, Injectable } from '@nestjs/common';
import { AppVersionService } from '../app-config/app-version.service.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { type LoginMethod, type MeResponse, MOBILE_PATTERN, type TokenResponse } from '../contracts/auth.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, unauthenticated } from '../common/errors/app-error.js';
import { REFRESH_TOKEN_REUSE_REASON, revokedSessionError } from '../common/guards/session-state.js';
import { logger } from '../common/logging/logger.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { retryOnSerializationFailure } from '../common/prisma-errors.js';
import type { Tenant, User } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { type ClientInfo, maskIdentifier } from '../security/client-info.js';
import { type LockoutPolicy, lockRemainingSeconds, registerFailure } from '../security/lockout.js';
import {
  burnPasswordCheck,
  checkPasswordPolicy,
  hashPassword,
  publicPasswordPolicy,
  verifyPassword,
} from '../security/password.js';
import { tenantSecurityPolicy } from '../security/security-policy.js';
import { assertTenantAccessible } from '../tenancy/tenant-access.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { generateOtp, hashOtp } from './otp.js';
import { SmsAdapter } from './sms/sms.adapter.js';
import {
  formatRefreshToken,
  parseRefreshToken,
  type ParsedRefreshToken,
  safeEqualHex,
  sha256,
  TokenService,
} from './token.service.js';
import { sameText } from '../common/like.js';

const OTP_WINDOW_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export type OtpPurpose = 'LOGIN' | 'PASSWORD_RESET';
type Outcome<T> = { ok: true; value: T } | { ok: false; error: AppError };
type LoginTokens = { userId: string; sessionId: string; refresh: string };
const fail = (error: AppError): { ok: false; error: AppError } => ({ ok: false, error });

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly tokens: TokenService,
    private readonly sms: SmsAdapter,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly versions: AppVersionService,
    private readonly authz: AuthzService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly hierarchy: HierarchyService,
    private readonly attendance: AttendanceContext,
  ) {}

  /** SUSPENDED / EXPIRED block login (TENANT_SUSPENDED); ARCHIVED may log in to read. */
  private async loginTenant(orgCode: string): Promise<Tenant> {
    const tenant = await this.tenants.findByCode(orgCode);
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    assertTenantAccessible(tenant.status);
    return tenant;
  }

  private assertMethod(tenant: Tenant, method: LoginMethod): void {
    if (!tenantSecurityPolicy(tenant.policyDefaults).auth.loginMethods.includes(method)) {
      throw new AppError('FORBIDDEN', `${method} login is not enabled for this organization`);
    }
  }

  async discover(input: { orgCode: string } | { email: string }) {
    const tenant =
      'orgCode' in input
        ? await this.tenants.findByCode(input.orgCode)
        : await this.tenants.findByEmailDomain(input.email);
    if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    assertTenantAccessible(tenant.status);
    const policy = tenantSecurityPolicy(tenant.policyDefaults);
    return {
      tenantName: tenant.name,
      orgCode: tenant.code,
      loginMethods: policy.auth.loginMethods,
      passwordPolicy: publicPasswordPolicy(policy.auth.password),
      branding: readBranding(tenant.branding),
      country: tenant.country,
    };
  }

  /** Prefers the ACTIVE account when the same mobile exists on an inactive one too. */
  private async findByMobile(tx: Tx, mobile: string): Promise<User | null> {
    const users = await tx.user.findMany({ where: { mobile }, orderBy: { createdAt: 'asc' } });
    return users.find((u) => u.status === 'ACTIVE') ?? users[0] ?? null;
  }

  /**
   * Mobile (shared MOBILE_PATTERN), e-mail or employee code: the typed text as it stands (`sameText`), never a pattern.
   * Prefers the ACTIVE account; if more than one ACTIVE user matches (should be impossible with the partial unique
   * indexes, contract C9) the login fails closed.
   */
  private async findByIdentifier(tx: Tx, identifier: string): Promise<User | 'AMBIGUOUS' | null> {
    const id = identifier.trim();
    const orderBy = { createdAt: 'asc' } as const;
    let users: User[];
    if (id.includes('@')) {
      users = await tx.user.findMany({ where: { email: sameText(id) }, orderBy });
    } else if (MOBILE_PATTERN.test(id)) {
      users = await tx.user.findMany({ where: { mobile: id }, orderBy });
    } else {
      users = await tx.user.findMany({ where: { employeeCode: sameText(id) }, orderBy });
    }
    const active = users.filter((u) => u.status === 'ACTIVE');
    if (active.length > 1) return 'AMBIGUOUS';
    return active[0] ?? users[0] ?? null;
  }

  // ───────────────────────────── OTP ─────────────────────────────

  /**
   * LOGIN (contract C7): unknown, inactive and locked mobiles get the same 200 response as a real send and nothing is
   * sent — verify then fails with INVALID_CREDENTIALS. Resend timer / window limits still answer RATE_LIMITED for a
   * real account. PASSWORD_RESET: the same silent no-send, also for rate-limit hits and the daily reset cap.
   */
  async requestOtp(orgCode: string, mobile: string, client: ClientInfo, purpose: OtpPurpose = 'LOGIN') {
    const tenant = await this.loginTenant(orgCode);
    if (purpose === 'LOGIN') {
      this.assertMethod(tenant, 'OTP');
      await this.versions.assertLoginAllowed(client.platform, tenant.id);
    } else {
      this.assertMethod(tenant, 'PASSWORD');
    }
    const response = {
      resendAfterSeconds: this.config.OTP_RESEND_SECONDS,
      expiresInSeconds: this.config.OTP_TTL_SECONDS,
    };
    const now = Date.now();
    const code = generateOtp(this.config.OTP_DEV_FIXED_CODE);
    const silent = purpose === 'PASSWORD_RESET';

    const sent = await this.prisma.withTenant(tenant.id, async (tx) => {
      const user = await this.findByMobile(tx, mobile);
      // No enumeration: unknown / inactive / locked accounts look exactly like a successful send.
      if (!user || user.status !== 'ACTIVE' || lockRemainingSeconds(user.lockedUntil) > 0) return false;
      const recent = await tx.otpChallenge.findMany({
        where: { userId: user.id, createdAt: { gt: new Date(now - OTP_WINDOW_MS) } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const last = recent[0];
      if (last && now - last.createdAt.getTime() < this.config.OTP_RESEND_SECONDS * 1000) {
        if (silent) return false;
        const wait = Math.ceil((this.config.OTP_RESEND_SECONDS * 1000 - (now - last.createdAt.getTime())) / 1000);
        throw new AppError('RATE_LIMITED', 'Please wait before requesting another OTP', { retryAfterSeconds: wait });
      }
      if (recent.length >= this.config.OTP_MAX_PER_WINDOW) {
        if (silent) return false;
        throw new AppError('RATE_LIMITED', 'Too many OTP requests. Try again later.', { retryAfterSeconds: 900 });
      }
      if (purpose === 'PASSWORD_RESET') {
        const today = await tx.otpChallenge.count({
          where: { userId: user.id, purpose, createdAt: { gt: new Date(now - DAY_MS) } },
        });
        if (today >= this.config.PASSWORD_RESET_MAX_PER_DAY) return false;
      }
      // Older open challenges of the same purpose are superseded.
      await tx.otpChallenge.updateMany({
        where: { userId: user.id, purpose, consumedAt: null },
        data: { consumedAt: new Date(now) },
      });
      const id = randomUUID();
      await tx.otpChallenge.create({
        data: {
          id,
          tenantId: tenant.id,
          userId: user.id,
          purpose,
          codeHash: hashOtp(code, this.config.OTP_PEPPER, id),
          expiresAt: new Date(now + this.config.OTP_TTL_SECONDS * 1000),
        },
      });
      await this.audit.record(tx, {
        tenantId: tenant.id,
        actorUserId: user.id,
        action: purpose === 'LOGIN' ? 'auth.otp_requested' : 'auth.password_reset_requested',
        entity: 'user',
        entityId: user.id,
      });
      return true;
    });

    if (sent) {
      await this.sms.sendOtp({ mobile, code, tenantName: tenant.name, ttlSeconds: this.config.OTP_TTL_SECONDS });
    }
    return response;
  }

  /**
   * Validates the newest open challenge of `purpose` and, when `consume` is set, claims it (single use, conditional
   * update). A wrong code atomically increments the challenge attempts (`attempts < max`) and — when
   * `countsTowardLockout` — the user's lockout counter; both commit even though the request fails.
   */
  private async checkOtp(
    tx: Tx,
    tenant: Tenant,
    user: User,
    otp: string,
    purpose: OtpPurpose,
    client: ClientInfo,
    identifier: string,
    opts: { countsTowardLockout: boolean; consume: boolean },
  ): Promise<Outcome<{ challengeId: string }>> {
    const invalid = new AppError('INVALID_CREDENTIALS', 'Invalid or expired OTP');
    const method = purpose === 'LOGIN' ? 'OTP' : 'PASSWORD_RESET';
    const max = this.config.OTP_MAX_ATTEMPTS;
    const challenge = await tx.otpChallenge.findFirst({
      where: { userId: user.id, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!challenge) {
      await this.recordFailure(tx, tenant, user, method, client, identifier, 'OTP_EXPIRED', false);
      return fail(invalid);
    }
    const exhausted = (): { ok: false; error: AppError } => {
      const elapsed = Date.now() - challenge.createdAt.getTime();
      const retryAfterSeconds = Math.max(0, Math.ceil((this.config.OTP_RESEND_SECONDS * 1000 - elapsed) / 1000));
      return fail(new AppError('RATE_LIMITED', 'Too many wrong attempts. Request a new OTP.', { retryAfterSeconds }));
    };
    if (challenge.attempts >= max) return exhausted();
    if (!safeEqualHex(hashOtp(otp, this.config.OTP_PEPPER, challenge.id), challenge.codeHash)) {
      const rows = await tx.$queryRaw<{ attempts: number }[]>`
        UPDATE otp_challenges SET attempts = attempts + 1
        WHERE id = ${challenge.id}::uuid AND attempts < ${max}
        RETURNING attempts`;
      const attempts = rows[0]?.attempts;
      if (attempts === undefined) return exhausted();
      const lock = await this.recordFailure(
        tx,
        tenant,
        user,
        method,
        client,
        identifier,
        'WRONG_OTP',
        opts.countsTowardLockout,
      );
      if (lock) return fail(lock);
      return fail(
        new AppError('INVALID_CREDENTIALS', 'Invalid or expired OTP', {
          attemptsRemaining: Math.max(0, max - attempts),
        }),
      );
    }
    if (opts.consume) {
      const claimed = await tx.otpChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null, attempts: { lt: max } },
        data: { consumedAt: new Date() },
      });
      if (claimed.count !== 1) return fail(invalid); // a concurrent verify consumed it first
    }
    return { ok: true, value: { challengeId: challenge.id } };
  }

  /**
   * Locked accounts (contract C7 decision): a wrong or missing code answers INVALID_CREDENTIALS like any other
   * failure (and does not extend the lock); only the CORRECT code reveals ACCOUNT_LOCKED (the challenge stays open).
   */
  async verifyOtp(orgCode: string, mobile: string, otp: string, client: ClientInfo): Promise<TokenResponse> {
    const tenant = await this.loginTenant(orgCode);
    this.assertMethod(tenant, 'OTP');
    await this.versions.assertLoginAllowed(client.platform, tenant.id);
    const outcome = await this.prisma.withTenant<Outcome<LoginTokens>>(tenant.id, async (tx) => {
      const user = await this.findByMobile(tx, mobile);
      if (!user) {
        await this.recordFailure(tx, tenant, null, 'OTP', client, mobile, 'UNKNOWN_IDENTIFIER', false);
        return fail(new AppError('INVALID_CREDENTIALS', 'Invalid or expired OTP'));
      }
      const locked = lockRemainingSeconds(user.lockedUntil) > 0;
      const checked = await this.checkOtp(tx, tenant, user, otp, 'LOGIN', client, mobile, {
        countsTowardLockout: !locked,
        consume: !locked,
      });
      if (!checked.ok) return checked;
      const lockedOut = await this.lockedOutcome(tx, tenant, user, 'OTP', client, mobile);
      if (lockedOut) return lockedOut;
      return this.completeLogin(tx, tenant, user, 'OTP', client, mobile);
    });
    return this.issueAccess(tenant.id, outcome);
  }

  // ───────────────────────────── Password ─────────────────────────────

  async passwordLogin(orgCode: string, identifier: string, password: string, client: ClientInfo) {
    const tenant = await this.loginTenant(orgCode);
    this.assertMethod(tenant, 'PASSWORD');
    await this.versions.assertLoginAllowed(client.platform, tenant.id);
    const outcome = await this.prisma.withTenant<Outcome<LoginTokens>>(tenant.id, async (tx) => {
      const invalid = new AppError('INVALID_CREDENTIALS', 'Invalid credentials');
      const user = await this.findByIdentifier(tx, identifier);
      if (!user || user === 'AMBIGUOUS') {
        await burnPasswordCheck(password);
        const reason = user === 'AMBIGUOUS' ? 'AMBIGUOUS_IDENTIFIER' : 'UNKNOWN_IDENTIFIER';
        await this.recordFailure(tx, tenant, null, 'PASSWORD', client, identifier, reason, false);
        return fail(invalid);
      }
      const locked = await this.lockedOutcome(tx, tenant, user, 'PASSWORD', client, identifier);
      if (locked) return locked;
      const credential = await tx.userCredential.findUnique({
        where: { tenantId_userId: { tenantId: tenant.id, userId: user.id } },
      });
      const ok = credential ? await verifyPassword(credential.passwordHash, password) : false;
      if (!credential) await burnPasswordCheck(password);
      if (!ok) {
        const lock = await this.recordFailure(tx, tenant, user, 'PASSWORD', client, identifier, 'WRONG_PASSWORD', true);
        return fail(lock ?? invalid);
      }
      return this.completeLogin(tx, tenant, user, 'PASSWORD', client, identifier);
    });
    return this.issueAccess(tenant.id, outcome);
  }

  forgotPassword(orgCode: string, mobile: string, client: ClientInfo) {
    return this.requestOtp(orgCode, mobile, client, 'PASSWORD_RESET');
  }

  /**
   * Order matters: method enabled (FORBIDDEN otherwise) → password policy (before any user lookup, so a policy error
   * never depends on the account) → user → lock (ACCOUNT_LOCKED; reset is no way around a lock) → OTP → Argon2 hash
   * of the new password (only after the OTP was accepted).
   */
  async resetPassword(orgCode: string, mobile: string, otp: string, newPassword: string, client: ClientInfo) {
    const tenant = await this.loginTenant(orgCode);
    this.assertMethod(tenant, 'PASSWORD');
    const rules = checkPasswordPolicy(newPassword, tenantSecurityPolicy(tenant.policyDefaults).auth.password);
    if (rules.length) throw this.policyError(rules);
    const outcome = await this.prisma.withTenant<Outcome<true>>(tenant.id, async (tx) => {
      const user = await this.findByMobile(tx, mobile);
      if (!user || user.status !== 'ACTIVE') {
        return fail(new AppError('INVALID_CREDENTIALS', 'Invalid or expired OTP'));
      }
      const locked = await this.lockedOutcome(tx, tenant, user, 'PASSWORD_RESET', client, mobile);
      if (locked) return locked;
      const checked = await this.checkOtp(tx, tenant, user, otp, 'PASSWORD_RESET', client, mobile, {
        countsTowardLockout: true,
        consume: true,
      });
      if (!checked.ok) return checked;
      const now = new Date();
      await this.setPassword(tx, tenant.id, user.id, await hashPassword(newPassword), now);
      await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
      const revoked = await this.revokeUserSessions(tx, user.id, 'PASSWORD_RESET', now);
      await this.audit.record(tx, {
        tenantId: tenant.id,
        actorUserId: user.id,
        action: 'auth.password_reset',
        entity: 'user',
        entityId: user.id,
        metadata: { revokedSessions: revoked },
      });
      await this.outbox.enqueue(tx, {
        tenantId: tenant.id,
        aggregateType: 'user',
        aggregateId: user.id,
        eventType: 'security.password_reset',
        payload: { revokedSessions: revoked },
      });
      return { ok: true, value: true };
    });
    if (!outcome.ok) throw outcome.error;
    return { reset: true as const };
  }

  /** A wrong current password counts toward lockout (committed); the new password is hashed only after it matched. */
  async changePassword(auth: AuthContext, currentPassword: string, newPassword: string, client: ClientInfo) {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw unauthenticated('TOKEN_INVALID', 'Unknown organization');
    const policy = tenantSecurityPolicy(tenant.policyDefaults).auth.password;
    const outcome = await this.prisma.withTenant<Outcome<true>>(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: auth.userId } });
      if (!user) return fail(unauthenticated('TOKEN_INVALID', 'User not found'));
      const identifier = user.mobile;
      const locked = await this.lockedOutcome(tx, tenant, user, 'PASSWORD_CHANGE', client, identifier);
      if (locked) return locked;
      const credential = await tx.userCredential.findUnique({
        where: { tenantId_userId: { tenantId: auth.tenantId, userId: user.id } },
      });
      const ok = credential ? await verifyPassword(credential.passwordHash, currentPassword) : false;
      if (!credential) await burnPasswordCheck(currentPassword);
      if (!ok) {
        const lock = await this.recordFailure(
          tx,
          tenant,
          user,
          'PASSWORD_CHANGE',
          client,
          identifier,
          'WRONG_PASSWORD',
          true,
        );
        return fail(lock ?? new AppError('INVALID_CREDENTIALS', 'Current password is incorrect'));
      }
      const rules = checkPasswordPolicy(newPassword, policy);
      if (rules.length) return fail(this.policyError(rules));
      const now = new Date();
      await this.setPassword(tx, auth.tenantId, user.id, await hashPassword(newPassword), now);
      await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0 } });
      // Other sessions are signed out; the current one stays.
      const revoked = await this.revokeUserSessions(tx, user.id, 'PASSWORD_CHANGED', now, auth.sessionId);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: user.id,
        action: 'auth.password_changed',
        entity: 'user',
        entityId: user.id,
        metadata: { revokedSessions: revoked },
      });
      return { ok: true, value: true };
    });
    if (!outcome.ok) throw outcome.error;
    return { changed: true as const };
  }

  private policyError(rules: string[]): AppError {
    return new AppError('PASSWORD_POLICY_FAILED', 'The new password does not meet the password policy', { rules });
  }

  private async setPassword(tx: Tx, tenantId: string, userId: string, passwordHash: string, now: Date) {
    await tx.userCredential.upsert({
      where: { tenantId_userId: { tenantId, userId } },
      create: { tenantId, userId, passwordHash, passwordChangedAt: now },
      update: { passwordHash, passwordChangedAt: now },
    });
  }

  // ───────────────────────────── Login building blocks ─────────────────────────────

  private async lockedOutcome(
    tx: Tx,
    tenant: Tenant,
    user: User,
    method: string,
    client: ClientInfo,
    identifier: string,
  ): Promise<{ ok: false; error: AppError } | null> {
    const lockedFor = lockRemainingSeconds(user.lockedUntil);
    if (lockedFor <= 0) return null;
    await this.recordFailure(tx, tenant, user, method, client, identifier, 'ACCOUNT_LOCKED', false);
    return fail(
      new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', { retryAfterSeconds: lockedFor }),
    );
  }

  /** Login history row for a failed attempt; optionally counts toward lockout. Returns ACCOUNT_LOCKED when it locks. */
  private async recordFailure(
    tx: Tx,
    tenant: Tenant,
    user: User | null,
    method: string,
    client: ClientInfo,
    identifier: string,
    reason: string,
    countsTowardLockout: boolean,
  ): Promise<AppError | null> {
    await tx.loginHistory.create({
      data: {
        tenantId: tenant.id,
        userId: user?.id ?? null,
        identifier: maskIdentifier(identifier),
        method,
        channel: client.channel,
        success: false,
        failureReason: reason,
        ip: client.ip,
        userAgent: client.userAgent,
        deviceKey: client.deviceKey,
      },
    });
    if (!user || !countsTowardLockout) return null;
    const policy = tenantSecurityPolicy(tenant.policyDefaults).auth.lockout;
    const step = await this.countFailure(tx, user.id, policy);
    if (step.alreadyLockedFor > 0) {
      // Another attempt locked the account while this one was checking its password.
      return new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', {
        retryAfterSeconds: step.alreadyLockedFor,
      });
    }
    if (!step.locked) return null;
    await this.audit.record(tx, {
      tenantId: tenant.id,
      actorUserId: user.id,
      action: 'auth.account_locked',
      entity: 'user',
      entityId: user.id,
      metadata: { method, failedAttempts: policy.maxFailedAttempts, lockoutMinutes: policy.lockoutMinutes },
    });
    await this.outbox.enqueue(tx, {
      tenantId: tenant.id,
      aggregateType: 'user',
      aggregateId: user.id,
      eventType: 'security.suspicious_login',
      payload: { reason: 'REPEATED_FAILURES', method, failedAttempts: policy.maxFailedAttempts, ip: client.ip },
    });
    return new AppError('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later.', {
      retryAfterSeconds: policy.lockoutMinutes * 60,
    });
  }

  /**
   * Atomic lockout step: the user row is locked (SELECT … FOR NO KEY UPDATE — the same lock an UPDATE of a non-key
   * column takes, so it does not conflict with the KEY SHARE locks of FK inserts such as login_history) and parallel
   * wrong attempts serialize; none is lost and the lock decision is made from the value read under the row lock. An
   * account that is already locked is not counted again.
   */
  private async countFailure(
    tx: Tx,
    userId: string,
    policy: LockoutPolicy,
  ): Promise<{ locked: boolean; alreadyLockedFor: number }> {
    const rows = await tx.$queryRaw<{ failed_login_count: number; locked_until: Date | null }[]>`
      SELECT failed_login_count, locked_until FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    const row = rows[0];
    if (!row) return { locked: false, alreadyLockedFor: 0 };
    const now = new Date();
    const alreadyLockedFor = lockRemainingSeconds(row.locked_until, now);
    if (alreadyLockedFor > 0) return { locked: true, alreadyLockedFor };
    const step = registerFailure(row.failed_login_count, policy, now);
    await tx.user.update({
      where: { id: userId },
      data: { failedLoginCount: step.failedCount, ...(step.locked ? { lockedUntil: step.lockedUntil } : {}) },
    });
    return { locked: step.locked, alreadyLockedFor: 0 };
  }

  /** Account status, channel and device checks, then session + refresh token, history, audit, outbox. */
  private async completeLogin(
    tx: Tx,
    tenant: Tenant,
    user: User,
    method: LoginMethod,
    client: ClientInfo,
    identifier: string,
  ): Promise<Outcome<LoginTokens>> {
    if (user.status !== 'ACTIVE') {
      await this.recordFailure(tx, tenant, user, method, client, identifier, 'ACCOUNT_INACTIVE', false);
      return fail(new AppError('ACCOUNT_INACTIVE', 'This account is not active', { status: user.status }));
    }
    // Channels = union of the CONFIRMED channels of the user's ACTIVE / RECONFIRMATION_REQUIRED roles (F.6).
    const allowed = (await this.authz.resolve(tx, tenant, user.id)).channels;
    if (!allowed.includes(client.channel)) {
      await this.recordFailure(tx, tenant, user, method, client, identifier, 'CHANNEL_NOT_ALLOWED', false);
      return fail(
        new AppError('CHANNEL_NOT_ALLOWED', 'Your role cannot sign in on this channel', {
          channel: client.channel,
          allowed,
        }),
      );
    }
    let deviceId: string | null = null;
    if (client.deviceKey) {
      const device = await tx.device.findUnique({
        where: { tenantId_userId_deviceKey: { tenantId: tenant.id, userId: user.id, deviceKey: client.deviceKey } },
      });
      if (device?.status === 'REVOKED') {
        await this.recordFailure(tx, tenant, user, method, client, identifier, 'DEVICE_REVOKED', false);
        return fail(new AppError('DEVICE_REVOKED', 'This device has been revoked', { wipe: device.wipeRequested }));
      }
      if (device?.status === 'ACTIVE') deviceId = device.id;
    }
    const now = new Date();
    const session = await tx.session.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        channel: client.channel,
        method,
        ip: client.ip,
        userAgent: client.userAgent,
        deviceId,
        lastSeenAt: now,
        expiresAt: this.tokens.refreshExpiry(now),
      },
    });
    const refresh = await this.issueRefresh(tx, tenant.id, session.id, null);
    await tx.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now },
    });
    await tx.loginHistory.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        identifier: maskIdentifier(identifier),
        method,
        channel: client.channel,
        success: true,
        ip: client.ip,
        userAgent: client.userAgent,
        deviceKey: client.deviceKey,
        sessionId: session.id,
      },
    });
    await this.audit.record(tx, {
      tenantId: tenant.id,
      actorUserId: user.id,
      action: 'auth.login',
      entity: 'session',
      entityId: session.id,
      metadata: { method, channel: client.channel },
    });
    await this.outbox.enqueue(tx, {
      tenantId: tenant.id,
      aggregateType: 'user',
      aggregateId: user.id,
      eventType: 'auth.login',
      payload: { sessionId: session.id, method, channel: client.channel },
    });
    return { ok: true, value: { userId: user.id, sessionId: session.id, refresh } };
  }

  private async issueAccess(tenantId: string, outcome: Outcome<LoginTokens>): Promise<TokenResponse> {
    if (!outcome.ok) throw outcome.error;
    const accessToken = await this.tokens.signAccess({
      sub: outcome.value.userId,
      tid: tenantId,
      sid: outcome.value.sessionId,
    });
    return { accessToken, refreshToken: outcome.value.refresh, expiresIn: this.tokens.accessTtlSeconds };
  }

  private async issueRefresh(tx: Tx, tenantId: string, sessionId: string, parentId: string | null): Promise<string> {
    const id = randomUUID();
    const secret = this.tokens.newRefreshSecret();
    await tx.refreshToken.create({
      data: { id, tenantId, sessionId, parentId, tokenHash: sha256(secret), expiresAt: this.tokens.refreshExpiry() },
    });
    return formatRefreshToken(tenantId, id, secret);
  }

  /** Revokes every live session (and its refresh tokens) of the user, except `keepSessionId`. */
  async revokeUserSessions(tx: Tx, userId: string, reason: string, now: Date, keepSessionId?: string) {
    const sessions = await tx.session.findMany({
      where: { userId, revokedAt: null, ...(keepSessionId ? { id: { not: keepSessionId } } : {}) },
      select: { id: true },
    });
    const ids = sessions.map((s) => s.id);
    if (!ids.length) return 0;
    await tx.session.updateMany({ where: { id: { in: ids } }, data: { revokedAt: now, revokeReason: reason } });
    await tx.refreshToken.updateMany({ where: { sessionId: { in: ids }, revokedAt: null }, data: { revokedAt: now } });
    return ids.length;
  }

  // ───────────────────────────── Refresh / logout ─────────────────────────────

  /**
   * Rotating refresh with reuse detection: each refresh token works once. Concurrent refreshes of the same token are
   * serialized on its row (SELECT … FOR UPDATE), and a serialization failure is retried once (then 409 CONFLICT,
   * retryable). Grace window (contract C5): a token presented again less than REFRESH_REUSE_GRACE_SECONDS after its
   * first use, while none of the tokens it produced was ever used, is a retried lost response — the unused children
   * are revoked and a new sibling pair is issued. Anything else presenting a used / revoked token revokes the whole
   * session (REFRESH_TOKEN_REUSE). Every 401 carries details.reason (C4).
   */
  async refresh(refreshToken: string): Promise<TokenResponse> {
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) throw unauthenticated('TOKEN_INVALID', 'Invalid refresh token');
    const tenant = await this.tenants.findById(parsed.tenantId);
    if (!tenant) throw unauthenticated('TOKEN_INVALID', 'Invalid refresh token');
    assertTenantAccessible(tenant.status);
    const outcome = await retryOnSerializationFailure(() =>
      this.prisma.withTenant<Outcome<LoginTokens>>(tenant.id, (tx) => this.rotate(tx, tenant, parsed, new Date())),
    );
    return this.issueAccess(tenant.id, outcome);
  }

  private async rotate(tx: Tx, tenant: Tenant, parsed: ParsedRefreshToken, now: Date): Promise<Outcome<LoginTokens>> {
    const invalid = unauthenticated('TOKEN_INVALID', 'Invalid refresh token');
    const expired = unauthenticated('SESSION_EXPIRED', 'Session expired. Please sign in again.');
    // Row lock: a concurrent refresh of the same token waits here and then sees the committed rotation.
    const lockedRows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM refresh_tokens WHERE id = ${parsed.tokenId}::uuid FOR UPDATE`;
    if (!lockedRows.length) return fail(invalid);
    const token = await tx.refreshToken.findUnique({ where: { id: parsed.tokenId } });
    if (!token || !safeEqualHex(sha256(parsed.secret), token.tokenHash)) return fail(invalid);
    const session = await tx.session.findUnique({ where: { id: token.sessionId } });
    if (!session) return fail(invalid);
    if (session.revokedAt) return fail(await revokedSessionError(tx, session));
    if (session.expiresAt <= now) return fail(expired);

    let graceChildren: string[] | null = null;
    if (token.usedAt || token.revokedAt) {
      const graceMs = this.config.REFRESH_REUSE_GRACE_SECONDS * 1000;
      const withinGrace = !!token.usedAt && !token.revokedAt && now.getTime() - token.usedAt.getTime() < graceMs;
      const children = withinGrace
        ? await tx.refreshToken.findMany({
            where: { parentId: token.id },
            select: { id: true, usedAt: true, revokedAt: true },
          })
        : null;
      if (!children || children.some((c) => c.usedAt)) {
        await this.reuseDetected(tx, tenant.id, session.id, session.userId, now);
        return fail(
          unauthenticated('REFRESH_TOKEN_REUSE', 'Session revoked after refresh token reuse. Please sign in again.'),
        );
      }
      graceChildren = children.filter((c) => !c.revokedAt).map((c) => c.id);
    } else if (token.expiresAt <= now) {
      return fail(expired);
    }

    const user = await tx.user.findUnique({ where: { id: session.userId } });
    if (!user) return fail(invalid);
    if (user.status !== 'ACTIVE') {
      return fail(new AppError('ACCOUNT_INACTIVE', 'This account is not active', { status: user.status }));
    }
    const allowed = (await this.authz.resolve(tx, tenant, user.id)).channels;
    if (!allowed.includes(session.channel as 'WEB' | 'MOBILE')) {
      return fail(new AppError('CHANNEL_NOT_ALLOWED', 'Your role cannot use this channel', { allowed }));
    }
    if (session.deviceId) {
      const device = await tx.device.findUnique({ where: { id: session.deviceId } });
      if (device?.status === 'REVOKED')
        return fail(new AppError('DEVICE_REVOKED', 'This device has been revoked', { wipe: device.wipeRequested }));
    }
    if (graceChildren) {
      if (graceChildren.length) {
        await tx.refreshToken.updateMany({ where: { id: { in: graceChildren } }, data: { revokedAt: now } });
      }
      logger.info({ sessionId: session.id }, 'refresh retried within the grace window; sibling token issued');
    } else {
      const claimed = await tx.refreshToken.updateMany({
        where: { id: token.id, usedAt: null },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) return fail(invalid);
    }
    await tx.session.update({ where: { id: session.id }, data: { lastSeenAt: now } });
    const refresh = await this.issueRefresh(tx, tenant.id, session.id, token.id);
    return { ok: true, value: { userId: session.userId, sessionId: session.id, refresh } };
  }

  private async reuseDetected(tx: Tx, tenantId: string, sessionId: string, userId: string, now: Date) {
    await tx.session.update({
      where: { id: sessionId },
      data: { revokedAt: now, revokeReason: REFRESH_TOKEN_REUSE_REASON },
    });
    await tx.refreshToken.updateMany({ where: { sessionId, revokedAt: null }, data: { revokedAt: now } });
    await this.audit.record(tx, {
      tenantId,
      actorUserId: userId,
      action: 'auth.refresh_reuse_detected',
      entity: 'session',
      entityId: sessionId,
    });
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'session',
      aggregateId: sessionId,
      eventType: 'security.refresh_token_reuse',
      payload: { userId },
    });
    logger.warn({ sessionId }, 'refresh token reuse detected; session revoked');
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

  // ───────────────────────────── Me / own sessions ─────────────────────────────

  async me(auth: AuthContext): Promise<MeResponse> {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw unauthenticated('TOKEN_INVALID', 'Unknown organization');
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw unauthenticated('TOKEN_INVALID', 'User not found');
      const authz = await this.authz.resolve(tx, tenant, user.id);
      const os = await tx.orgSettings.findUnique({ where: { tenantId: tenant.id } });
      const d = ORG_SETTINGS_DEFAULTS;
      return {
        user: {
          id: user.id,
          name: user.name,
          mobile: user.mobile,
          email: user.email,
          employeeCode: user.employeeCode,
          profileConfirmedAt: user.profileConfirmedAt?.toISOString() ?? null,
        },
        tenant: {
          id: tenant.id,
          name: tenant.name,
          orgCode: tenant.code,
          status: tenant.status,
          timezone: tenant.timezone,
          // §11.9: display formats for every signed-in user (also GET /admin/org-settings/display)
          formats: {
            timezone: tenant.timezone,
            dateFormat: os?.dateFormat ?? d.dateFormat,
            timeFormat: os?.timeFormat ?? d.timeFormat,
            currency: os?.currency ?? d.currency,
            locale: os?.defaultLanguage ?? d.defaultLanguage,
            language: os?.defaultLanguage ?? d.defaultLanguage,
            distanceUnit: os?.distanceUnit ?? d.distanceUnit,
            weekStart: os?.weekStart ?? d.weekStart,
          },
        },
        channels: authz.channels,
        roles: authz.roles.map((r) => ({
          key: r.key,
          name: r.name,
          dataScope: r.dataScope,
          scopeMaxDepth: r.scopeMaxDepth,
        })),
        permissions: [...authz.permissions].sort(),
        dataScope: authz.dataScope,
        scopesByPermission: scopesView(authz.scopes),
        authzVersion: authz.authzVersion,
        hierarchy: await this.hierarchy.summary(tx, user.id),
        employeeProfile: await employeeProfileOf(tx, tenant.id, user.id, tenant.timezone, this.attendance),
      };
    });
  }

  async listOwnSessions(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const sessions = await tx.session.findMany({
        where: { userId: auth.userId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
      });
      const deviceIds = sessions.map((s) => s.deviceId).filter((d): d is string => !!d);
      const devices = deviceIds.length
        ? await tx.device.findMany({ where: { id: { in: deviceIds } }, select: { id: true, deviceKey: true } })
        : [];
      const keyOf = new Map(devices.map((d) => [d.id, d.deviceKey]));
      return sessions.map((s) => ({
        id: s.id,
        channel: s.channel as 'WEB' | 'MOBILE',
        deviceId: s.deviceId ? (keyOf.get(s.deviceId) ?? null) : null,
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastSeenAt?.toISOString() ?? null,
        ip: s.ip,
        userAgent: s.userAgent,
        current: s.id === auth.sessionId,
      }));
    });
  }

  async revokeOwnSession(auth: AuthContext, sessionId: string) {
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const session = await tx.session.findFirst({ where: { id: sessionId, userId: auth.userId } });
      if (!session) throw new AppError('NOT_FOUND', 'Session not found');
      if (session.revokedAt) return;
      const now = new Date();
      await tx.session.update({ where: { id: session.id }, data: { revokedAt: now, revokeReason: 'USER_REVOKED' } });
      await tx.refreshToken.updateMany({ where: { sessionId: session.id, revokedAt: null }, data: { revokedAt: now } });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'auth.session_revoked',
        entity: 'session',
        entityId: session.id,
        metadata: { by: 'self' },
      });
    });
    return { revoked: true as const };
  }
}
