import { z } from 'zod';
import { LOGIN_METHODS } from '../contracts/auth.js';
import type { LockoutPolicy } from './lockout.js';
import type { PasswordPolicy } from './password.js';

/**
 * Tenant security policy (data in tenants.policy_settings). The DEFAULT_* values below are the platform defaults
 * written by the seed; at runtime a missing key falls back to the same default (one place, never scattered constants).
 */
export const DEFAULT_PASSWORD_POLICY: PasswordPolicy = {
  minLength: 8,
  maxLength: 128,
  requireUpper: true,
  requireLower: true,
  requireDigit: true,
  requireSymbol: false,
};
export const DEFAULT_LOCKOUT_POLICY: LockoutPolicy = { maxFailedAttempts: 5, lockoutMinutes: 15 };
export const DEFAULT_TENANT_SECURITY = {
  auth: {
    loginMethods: ['OTP', 'PASSWORD'] as ('OTP' | 'PASSWORD')[],
    password: DEFAULT_PASSWORD_POLICY,
    lockout: DEFAULT_LOCKOUT_POLICY,
  },
  /** Seed default of the legacy key mirrored from policy field device.maxDevicesPerUser (its bounds are policy_fields) */
  device: { maxPerUser: 1 },
};
/** Platform (Super Admin) defaults — stored in platform_settings by the seed. */
export const DEFAULT_PLATFORM_PASSWORD_POLICY: PasswordPolicy = {
  ...DEFAULT_PASSWORD_POLICY,
  minLength: 10,
  requireSymbol: true,
};

const PasswordPolicySchema = z.object({
  minLength: z.number().int().min(6).max(128).default(DEFAULT_PASSWORD_POLICY.minLength),
  maxLength: z.number().int().min(8).max(256).default(DEFAULT_PASSWORD_POLICY.maxLength),
  requireUpper: z.boolean().default(DEFAULT_PASSWORD_POLICY.requireUpper),
  requireLower: z.boolean().default(DEFAULT_PASSWORD_POLICY.requireLower),
  requireDigit: z.boolean().default(DEFAULT_PASSWORD_POLICY.requireDigit),
  requireSymbol: z.boolean().default(DEFAULT_PASSWORD_POLICY.requireSymbol),
});
export const LockoutPolicySchema = z.object({
  maxFailedAttempts: z.number().int().min(1).max(50).default(DEFAULT_LOCKOUT_POLICY.maxFailedAttempts),
  lockoutMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(DEFAULT_LOCKOUT_POLICY.lockoutMinutes),
});
export { PasswordPolicySchema };

const TenantSecuritySchema = z.object({
  auth: z
    .object({
      loginMethods: z.array(z.enum(LOGIN_METHODS)).min(1).default(DEFAULT_TENANT_SECURITY.auth.loginMethods),
      password: PasswordPolicySchema.default(DEFAULT_PASSWORD_POLICY),
      lockout: LockoutPolicySchema.default(DEFAULT_LOCKOUT_POLICY),
    })
    .default(DEFAULT_TENANT_SECURITY.auth),
});
export type TenantSecurityPolicy = z.infer<typeof TenantSecuritySchema>;

/** Reads the security part of tenants.policy_settings; invalid / missing parts fall back to the defaults. */
export function tenantSecurityPolicy(policySettings: unknown): TenantSecurityPolicy {
  const raw = (policySettings && typeof policySettings === 'object' ? policySettings : {}) as Record<string, unknown>;
  // The device limit is the policy field device.maxDevicesPerUser (bounds in policy_fields — one upper bound, M10).
  const parsed = TenantSecuritySchema.safeParse({ auth: raw.auth });
  return parsed.success ? parsed.data : TenantSecuritySchema.parse({});
}
