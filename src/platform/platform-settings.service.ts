import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  DEFAULT_LOCKOUT_POLICY,
  DEFAULT_PLATFORM_PASSWORD_POLICY,
  LockoutPolicySchema,
  PasswordPolicySchema,
} from '../security/security-policy.js';

/** platform_settings keys (data; defaults are written by the seed and mirrored here as the fallback). */
export const PLATFORM_SETTING_KEYS = {
  lockout: 'security.lockout',
  password: 'security.password',
  mfa: 'platform.mfa',
} as const;

export const DEFAULT_PLATFORM_SETTINGS: Record<string, unknown> = {
  [PLATFORM_SETTING_KEYS.lockout]: DEFAULT_LOCKOUT_POLICY,
  [PLATFORM_SETTING_KEYS.password]: DEFAULT_PLATFORM_PASSWORD_POLICY,
  [PLATFORM_SETTING_KEYS.mfa]: { enabled: false },
};

const MfaSetting = z.object({ enabled: z.boolean().default(false) });

@Injectable()
export class PlatformSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  private async raw(key: string): Promise<unknown> {
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key } });
    return row?.value ?? DEFAULT_PLATFORM_SETTINGS[key];
  }

  async lockout() {
    const r = LockoutPolicySchema.safeParse(await this.raw(PLATFORM_SETTING_KEYS.lockout));
    return r.success ? r.data : DEFAULT_LOCKOUT_POLICY;
  }

  async passwordPolicy() {
    const r = PasswordPolicySchema.safeParse(await this.raw(PLATFORM_SETTING_KEYS.password));
    return r.success ? r.data : DEFAULT_PLATFORM_PASSWORD_POLICY;
  }

  async mfaEnabled(): Promise<boolean> {
    const r = MfaSetting.safeParse(await this.raw(PLATFORM_SETTING_KEYS.mfa));
    return r.success ? r.data.enabled : false;
  }
}
