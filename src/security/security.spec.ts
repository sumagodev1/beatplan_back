import { unionChannels as channelsFromRoles } from '../rbac/channel.js';
import { isMobilePlatformHeader, requestChannel } from './channels.js';
import { maskIdentifier } from './client-info.js';
import { lockRemainingSeconds, registerFailure } from './lockout.js';
import { checkPasswordPolicy, hashPassword, publicPasswordPolicy, verifyPassword } from './password.js';
import { DEFAULT_PASSWORD_POLICY, tenantSecurityPolicy } from './security-policy.js';

describe('password policy (tenant data, not constants)', () => {
  it('default policy: min 8, upper, lower, digit', () => {
    expect(checkPasswordPolicy('Demo@1234', DEFAULT_PASSWORD_POLICY)).toEqual([]);
    expect(checkPasswordPolicy('demo1234', DEFAULT_PASSWORD_POLICY)).toEqual(['upper']);
    expect(checkPasswordPolicy('Ab1', DEFAULT_PASSWORD_POLICY)).toEqual(['minLength']);
    expect(checkPasswordPolicy('ABCDEFGH', DEFAULT_PASSWORD_POLICY).sort()).toEqual(['digit', 'lower']);
    expect(publicPasswordPolicy(DEFAULT_PASSWORD_POLICY)).toEqual({
      minLength: 8,
      upper: true,
      lower: true,
      digit: true,
      special: false,
    });
  });
  it('honours a tenant override (symbol required, longer minimum)', () => {
    const policy = tenantSecurityPolicy({ auth: { password: { minLength: 12, requireSymbol: true } } }).auth.password;
    expect(policy).toMatchObject({ minLength: 12, requireSymbol: true, requireUpper: true });
    expect(checkPasswordPolicy('Demo12345678', policy)).toEqual(['special']);
    expect(checkPasswordPolicy('Demo@123', policy)).toEqual(['minLength']);
  });
  it('missing or invalid tenant policy falls back to the seeded defaults', () => {
    const p = tenantSecurityPolicy({ visitRadiusMeters: 200 });
    expect(p.auth.loginMethods).toEqual(['OTP', 'PASSWORD']);
    expect(p.auth.lockout).toEqual({ maxFailedAttempts: 5, lockoutMinutes: 15 });
    expect(p.device.maxPerUser).toBe(1);
    expect(tenantSecurityPolicy(null).auth.password).toEqual(DEFAULT_PASSWORD_POLICY);
    expect(tenantSecurityPolicy({ device: { maxPerUser: 3 }, auth: { loginMethods: ['OTP'] } })).toMatchObject({
      device: { maxPerUser: 3 },
      auth: { loginMethods: ['OTP'] },
    });
  });
  it('hashes with Argon2id and verifies', async () => {
    const h = await hashPassword('Demo@1234');
    expect(h.startsWith('$argon2id$')).toBe(true);
    await expect(verifyPassword(h, 'Demo@1234')).resolves.toBe(true);
    await expect(verifyPassword(h, 'demo@1234')).resolves.toBe(false);
    await expect(verifyPassword('not-a-hash', 'x')).resolves.toBe(false);
  });
});

describe('lockout', () => {
  const policy = { maxFailedAttempts: 5, lockoutMinutes: 15 };
  it('locks on the 5th failure for 15 minutes and resets the counter', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    let count = 0;
    for (let i = 1; i <= 4; i++) {
      const r = registerFailure(count, policy, now);
      expect(r.locked).toBe(false);
      count = r.failedCount;
    }
    expect(count).toBe(4);
    const fifth = registerFailure(count, policy, now);
    expect(fifth).toEqual({ failedCount: 0, locked: true, lockedUntil: new Date('2026-01-01T00:15:00Z') });
    expect(lockRemainingSeconds(fifth.lockedUntil, now)).toBe(900);
    expect(lockRemainingSeconds(fifth.lockedUntil, new Date('2026-01-01T00:16:00Z'))).toBe(0);
    expect(lockRemainingSeconds(null, now)).toBe(0);
  });
});

describe('login channel', () => {
  it('union of confirmed role channels (Phase 4: rbac/channel unionChannels)', () => {
    expect(channelsFromRoles(['MOBILE'])).toEqual(['MOBILE']);
    expect(channelsFromRoles(['WEB'])).toEqual(['WEB']);
    expect(channelsFromRoles(['BOTH'])).toEqual(['WEB', 'MOBILE']);
    expect(channelsFromRoles(['WEB', 'MOBILE'])).toEqual(['WEB', 'MOBILE']);
    expect(channelsFromRoles(['PLATFORM', 'nonsense'])).toEqual([]);
    expect(channelsFromRoles([])).toEqual([]);
  });
  it('request channel from X-App-Platform', () => {
    expect(requestChannel('android')).toBe('MOBILE');
    expect(requestChannel('iOS')).toBe('MOBILE');
    expect(requestChannel('web')).toBe('WEB');
    expect(requestChannel(undefined)).toBe('WEB');
    expect(() => requestChannel('windows')).toThrow(/X-App-Platform/);
    expect(isMobilePlatformHeader('ios')).toBe(true);
    expect(isMobilePlatformHeader('web')).toBe(false);
  });
  it('login history masks identifiers', () => {
    expect(maskIdentifier('9876543210')).toBe('******3210');
    expect(maskIdentifier('admin@demo.local')).toBe('a***@demo.local');
    expect(maskIdentifier('EMP-0001')).toBe('EM***1');
  });
});
