import { hash, verify } from '@node-rs/argon2';

/** @node-rs/argon2 Algorithm.Argon2id (const enum, not importable under isolatedModules). */
const ARGON2ID = 2;
/** Argon2id with the OWASP-recommended baseline (m = 19 MiB, t = 2, p = 1). Only the encoded hash is stored. */
const ARGON2_OPTIONS = { algorithm: ARGON2ID, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(plain: string): Promise<string> {
  return hash(plain, ARGON2_OPTIONS);
}

export async function verifyPassword(encoded: string, plain: string): Promise<boolean> {
  try {
    return await verify(encoded, plain);
  } catch {
    return false;
  }
}

/** Constant-ish work for unknown identifiers so response time does not reveal whether an account exists. */
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(plain: string): Promise<void> {
  dummyHash ??= hashPassword('dummy-password-for-timing-only');
  await verifyPassword(await dummyHash, plain);
}

export type PasswordPolicy = {
  minLength: number;
  maxLength: number;
  requireUpper: boolean;
  requireLower: boolean;
  requireDigit: boolean;
  requireSymbol: boolean;
};

/** Failed-rule keys returned in PASSWORD_POLICY_FAILED details.rules (same keys as DiscoverResponse.passwordPolicy). */
export type PasswordRule = 'minLength' | 'upper' | 'lower' | 'digit' | 'special';

/** Returns the rules the candidate breaks (empty = acceptable). Policy values are tenant / platform data. */
export function checkPasswordPolicy(candidate: string, policy: PasswordPolicy): PasswordRule[] {
  const failed: PasswordRule[] = [];
  if (candidate.length < policy.minLength) failed.push('minLength');
  if (policy.requireUpper && !/\p{Lu}/u.test(candidate)) failed.push('upper');
  if (policy.requireLower && !/\p{Ll}/u.test(candidate)) failed.push('lower');
  if (policy.requireDigit && !/\d/.test(candidate)) failed.push('digit');
  if (policy.requireSymbol && !/[^\p{L}\d]/u.test(candidate)) failed.push('special');
  return failed;
}

/** Client-facing policy shape (DiscoverResponse.passwordPolicy). */
export function publicPasswordPolicy(p: PasswordPolicy) {
  return {
    minLength: p.minLength,
    upper: p.requireUpper,
    lower: p.requireLower,
    digit: p.requireDigit,
    special: p.requireSymbol,
  };
}
