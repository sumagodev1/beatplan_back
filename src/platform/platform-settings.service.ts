import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  PlatformSecuritySetting,
  QuotaAlertsSetting,
  SYSTEM_SETTING_KEYS,
  SYSTEM_SETTING_SCHEMAS,
  type SystemSettingKey,
} from '../contracts/platform-admin.js';
import { AppError } from '../common/errors/app-error.js';
import { CLIENT_REQUESTS_KEY, DEFAULT_CLIENT_REQUESTS } from '../common/idempotency/client-requests.js';
import { zodIssues } from '../common/errors/error-envelope.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_BILLING_POLICY, DEFAULT_TRIAL_DAYS, parseBillingPolicy, trialDaysOf } from '../saas/billing-policy.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import {
  DEFAULT_LOCKOUT_POLICY,
  DEFAULT_PLATFORM_PASSWORD_POLICY,
  LockoutPolicySchema,
  PasswordPolicySchema,
} from '../security/security-policy.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION, DISCLOSURE_VERSION_KEY } from '../rbac/disclosure-version.js';
import { PlatformAuditService } from './platform-audit.service.js';

/** platform_settings keys (data; defaults are written by the seed / migration and mirrored here as the fallback). */
export const PLATFORM_SETTING_KEYS = {
  lockout: 'security.lockout',
  password: 'security.password',
  mfa: 'platform.mfa',
  billing: 'billing.policy',
  security: 'platform.security',
  quotaAlerts: 'quota.alerts',
  clientRequests: CLIENT_REQUESTS_KEY,
} as const;

export const DEFAULT_PLATFORM_SECURITY: PlatformSecuritySetting = {
  passwordMinLength: DEFAULT_PLATFORM_PASSWORD_POLICY.minLength,
  lockoutThreshold: DEFAULT_LOCKOUT_POLICY.maxFailedAttempts,
  lockoutMinutes: DEFAULT_LOCKOUT_POLICY.lockoutMinutes,
  sessionIdleMinutes: 480,
};
export const DEFAULT_QUOTA_ALERTS: QuotaAlertsSetting = { thresholdsPct: [80, 90, 100] };

export const DEFAULT_PLATFORM_SETTINGS: Record<string, unknown> = {
  [PLATFORM_SETTING_KEYS.lockout]: DEFAULT_LOCKOUT_POLICY,
  [PLATFORM_SETTING_KEYS.password]: DEFAULT_PLATFORM_PASSWORD_POLICY,
  [PLATFORM_SETTING_KEYS.mfa]: { enabled: false },
  [PLATFORM_SETTING_KEYS.billing]: {
    reminderDays: DEFAULT_BILLING_POLICY.renewalReminderDays,
    graceDays: DEFAULT_BILLING_POLICY.graceDays,
    trialDays: DEFAULT_TRIAL_DAYS,
  },
  [PLATFORM_SETTING_KEYS.security]: DEFAULT_PLATFORM_SECURITY,
  [PLATFORM_SETTING_KEYS.quotaAlerts]: DEFAULT_QUOTA_ALERTS,
  [PLATFORM_SETTING_KEYS.clientRequests]: DEFAULT_CLIENT_REQUESTS,
  [DISCLOSURE_VERSION_KEY]: DEFAULT_LOCATION_DISCLOSURE_VERSION,
};

const MfaSetting = z.object({ enabled: z.boolean().default(false) });
type PTx = Prisma.TransactionClient;
type SettingRow = { key: string; value: unknown; version: number; updatedBy: string | null; updatedAt: Date };

/** Serializes system-settings writes (one optimistic version over the whole set). */
const SETTINGS_LOCK = 'platform-system-settings';

/**
 * Platform settings: readers used by the platform auth (lockout, password, MFA, idle timeout) and the Super Admin
 * system-settings screen (close-out E3: billing.policy, platform.security, quota.alerts). Every write is zod-validated
 * per key, guarded by an optimistic version (the sum of the three rows' versions), audited with its reason; the
 * platform audit rows (entity platform_setting) are the settings history.
 */
@Injectable()
export class PlatformSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    private readonly entitlements: EntitlementService,
  ) {}

  private async raw(key: string): Promise<unknown> {
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key } });
    return row?.value ?? DEFAULT_PLATFORM_SETTINGS[key];
  }

  /** platform.security (E3) — invalid / missing values fall back to the defaults. */
  async security(): Promise<PlatformSecuritySetting> {
    const r = PlatformSecuritySetting.safeParse(await this.raw(PLATFORM_SETTING_KEYS.security));
    return r.success ? r.data : DEFAULT_PLATFORM_SECURITY;
  }

  /** Lockout: platform.security (threshold / minutes) wins over the older security.lockout row. */
  async lockout() {
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key: PLATFORM_SETTING_KEYS.security } });
    const sec = row ? PlatformSecuritySetting.safeParse(row.value) : null;
    if (sec?.success) return { maxFailedAttempts: sec.data.lockoutThreshold, lockoutMinutes: sec.data.lockoutMinutes };
    const r = LockoutPolicySchema.safeParse(await this.raw(PLATFORM_SETTING_KEYS.lockout));
    return r.success ? r.data : DEFAULT_LOCKOUT_POLICY;
  }

  /** Password rules from security.password; the minimum length from platform.security when set. */
  async passwordPolicy() {
    const r = PasswordPolicySchema.safeParse(await this.raw(PLATFORM_SETTING_KEYS.password));
    const base = r.success ? r.data : DEFAULT_PLATFORM_PASSWORD_POLICY;
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key: PLATFORM_SETTING_KEYS.security } });
    const sec = row ? PlatformSecuritySetting.safeParse(row.value) : null;
    if (!sec?.success) return base;
    return {
      ...base,
      minLength: sec.data.passwordMinLength,
      maxLength: Math.max(base.maxLength, sec.data.passwordMinLength),
    };
  }

  async mfaEnabled(): Promise<boolean> {
    const r = MfaSetting.safeParse(await this.raw(PLATFORM_SETTING_KEYS.mfa));
    return r.success ? r.data.enabled : false;
  }

  // ── system settings (E3) ──
  private async rows(tx?: PTx): Promise<Map<string, SettingRow>> {
    const db = tx ?? this.prisma.client;
    const rows = await db.platformSetting.findMany({ where: { key: { in: [...SYSTEM_SETTING_KEYS] } } });
    return new Map(rows.map((r) => [r.key, r]));
  }

  /** The API value of one key (stored value normalized; invalid → default). */
  private valueOf(key: SystemSettingKey, stored: unknown): unknown {
    if (key === 'billing.policy') {
      const p = parseBillingPolicy(stored ?? DEFAULT_PLATFORM_SETTINGS[key]);
      return { reminderDays: p.renewalReminderDays, graceDays: p.graceDays, trialDays: trialDaysOf(stored) };
    }
    const r = SYSTEM_SETTING_SCHEMAS[key].safeParse(stored);
    return r.success ? r.data : DEFAULT_PLATFORM_SETTINGS[key];
  }

  private static version(rows: Map<string, SettingRow>): number {
    return SYSTEM_SETTING_KEYS.reduce((n, k) => n + (rows.get(k)?.version ?? 0), 0);
  }

  async systemSettings() {
    const rows = await this.rows();
    // Last change made through this API (rows written by the seed / migration have no updatedBy).
    const byTime = (a: SettingRow, b: SettingRow) => b.updatedAt.getTime() - a.updatedAt.getTime();
    const all = [...rows.values()];
    const latest = all.filter((r) => r.updatedBy).sort(byTime)[0] ?? all.sort(byTime)[0];
    const actor = latest?.updatedBy
      ? await this.prisma.client.platformUser.findUnique({
          where: { id: latest.updatedBy },
          select: { id: true, fullName: true },
        })
      : null;
    return {
      version: PlatformSettingsService.version(rows),
      settings: Object.fromEntries(SYSTEM_SETTING_KEYS.map((k) => [k, this.valueOf(k, rows.get(k)?.value)])) as Record<
        SystemSettingKey,
        unknown
      >,
      updatedAt: latest?.updatedAt.toISOString() ?? null,
      updatedBy: latest?.updatedBy ? { id: latest.updatedBy, name: actor?.fullName ?? null } : null,
    };
  }

  async updateSystemSetting(
    input: { key: SystemSettingKey; value: unknown; reason: string; version: number },
    actorId: string,
  ) {
    const parsed = SYSTEM_SETTING_SCHEMAS[input.key].safeParse(input.value);
    if (!parsed.success) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Invalid setting value',
        zodIssues(parsed.error).map((i) => ({ ...i, path: i.path ? `value.${i.path}` : 'value' })),
      );
    }
    const value = parsed.data as Prisma.InputJsonValue;
    await this.prisma.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${SETTINGS_LOCK}, 0))`;
      const rows = await this.rows(tx);
      const current = PlatformSettingsService.version(rows);
      if (current !== input.version) {
        throw new AppError(
          'CONFLICT',
          'The settings were changed by someone else. Reload and try again.',
          { reason: 'VERSION_CONFLICT', currentVersion: current },
          { retryable: true },
        );
      }
      const prior = rows.get(input.key);
      const before = this.valueOf(input.key, prior?.value);
      const saved = prior
        ? await tx.platformSetting.update({
            where: { key: input.key },
            data: { value, version: { increment: 1 }, updatedBy: actorId },
          })
        : await tx.platformSetting.create({ data: { key: input.key, value, version: 1, updatedBy: actorId } });
      await this.audit.record(tx, {
        actorPlatformUserId: actorId,
        action: 'platform.settings.updated',
        entity: 'platform_setting',
        entityId: input.key,
        before,
        after: parsed.data,
        reason: input.reason,
        metadata: { keyVersion: saved.version, version: current + 1 },
      });
    });
    // Billing policy (grace days) is part of the cached entitlement state of every organization.
    if (input.key === 'billing.policy') this.entitlements.invalidateAll();
    return this.systemSettings();
  }

  async history(q: { key?: SystemSettingKey; page: number; pageSize: number }) {
    const where: Prisma.PlatformAuditLogWhereInput = {
      entity: 'platform_setting',
      action: 'platform.settings.updated',
      ...(q.key ? { entityId: q.key } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.client.platformAuditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.client.platformAuditLog.count({ where }),
    ]);
    const ids = [...new Set(rows.map((r) => r.actorPlatformUserId).filter((x): x is string => !!x))];
    const names = new Map(
      (
        await this.prisma.client.platformUser.findMany({
          where: { id: { in: ids } },
          select: { id: true, fullName: true },
        })
      ).map((u) => [u.id, u.fullName]),
    );
    return {
      total,
      items: rows.map((r) => {
        const meta = (r.metadata ?? {}) as { version?: unknown };
        return {
          id: r.id,
          key: r.entityId ?? '',
          version: typeof meta.version === 'number' ? meta.version : null,
          before: r.before ?? null,
          after: r.after ?? null,
          reason: r.reason,
          actorPlatformUserId: r.actorPlatformUserId,
          actorName: r.actorPlatformUserId ? (names.get(r.actorPlatformUserId) ?? null) : null,
          createdAt: r.createdAt.toISOString(),
        };
      }),
    };
  }
}
