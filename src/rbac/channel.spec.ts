import { describe, expect, it } from 'vitest';
import { channelOf, loginChannelsOf, permissionAllowsChannel, unionChannels } from './channel.js';
import { PERMISSIONS, ROLE_TEMPLATES, templateChannel } from '../../prisma/seed-rbac.js';
import { PERM } from './permission-keys.js';

const e = (channel: string, selectable?: boolean) => ({ channel, selectable });

describe('channelOf (F.6)', () => {
  it('no permission → NONE', () => {
    expect(channelOf([])).toBe('NONE');
    expect(channelOf([undefined])).toBe('NONE');
  });
  it('WEB-only → WEB, MOBILE-only → MOBILE', () => {
    expect(channelOf([e('WEB'), e('WEB')])).toBe('WEB');
    expect(channelOf([e('MOBILE')])).toBe('MOBILE');
  });
  it('BOTH → web + mobile; WEB + MOBILE → BOTH', () => {
    expect(channelOf([e('BOTH')])).toBe('BOTH');
    expect(channelOf([e('WEB'), e('MOBILE')])).toBe('BOTH');
    expect(channelOf([e('MOBILE'), e('BOTH')])).toBe('BOTH');
  });
  it('any PLATFORM permission forces WEB only (M.2 #11)', () => {
    expect(channelOf([e('MOBILE'), e('PLATFORM')])).toBe('WEB');
    expect(channelOf([e('BOTH'), e('PLATFORM'), e('MOBILE')])).toBe('WEB');
    expect(channelOf([e('PLATFORM')])).toBe('WEB');
  });
  it('unselectable permissions (module not subscribed) never add a channel', () => {
    expect(channelOf([e('WEB'), e('MOBILE', false)])).toBe('WEB');
    expect(channelOf([e('BOTH', false)])).toBe('NONE');
    expect(channelOf([e('PLATFORM', false), e('MOBILE')])).toBe('MOBILE');
  });
  it('unknown channel values grant nothing', () => {
    expect(channelOf([e('nonsense')])).toBe('NONE');
  });
});

describe('channel helpers', () => {
  it('loginChannelsOf / unionChannels (M.2 #12 union)', () => {
    expect(loginChannelsOf('BOTH')).toEqual(['WEB', 'MOBILE']);
    expect(loginChannelsOf('NONE')).toEqual([]);
    expect(loginChannelsOf(null)).toEqual([]);
    expect(unionChannels(['MOBILE', 'WEB'])).toEqual(['WEB', 'MOBILE']);
    expect(unionChannels(['MOBILE', 'MOBILE'])).toEqual(['MOBILE']);
    expect(unionChannels([])).toEqual([]);
  });
  it('permissionAllowsChannel', () => {
    expect(permissionAllowsChannel('BOTH', 'MOBILE')).toBe(true);
    expect(permissionAllowsChannel('WEB', 'MOBILE')).toBe(false);
    expect(permissionAllowsChannel('MOBILE', 'MOBILE')).toBe(true);
    expect(permissionAllowsChannel('PLATFORM', 'WEB')).toBe(false);
  });
});

describe('seeded catalogue consistency', () => {
  const keys = new Set(PERMISSIONS.map((p) => p.key));
  it('keys are unique module.entity.action', () => {
    expect(keys.size).toBe(PERMISSIONS.length);
    for (const k of keys) expect(k).toMatch(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/);
  });
  it('every permission key the code uses exists in the catalogue', () => {
    for (const k of Object.values(PERM)) expect(keys.has(k), k).toBe(true);
  });
  it('templates reference catalogue keys only; tenant templates hold no PLATFORM key', () => {
    for (const t of ROLE_TEMPLATES) {
      for (const k of t.permissionKeys) expect(keys.has(k), `${t.key}:${k}`).toBe(true);
      if (!t.platformOnly) {
        const platform = t.permissionKeys.filter((k) => PERMISSIONS.find((p) => p.key === k)?.channel === 'PLATFORM');
        expect(platform, t.key).toEqual([]);
      }
    }
  });
  it('I.11 typical channels are what the calculation gives', () => {
    const ch = Object.fromEntries(ROLE_TEMPLATES.map((t) => [t.key, templateChannel(t)]));
    expect(ch).toMatchObject({
      SUPER_ADMIN: 'WEB',
      PARTNER_ADMIN: 'WEB',
      ORG_ADMIN: 'WEB',
      BUSINESS_HEAD: 'BOTH',
      REGIONAL_MANAGER: 'BOTH',
      MANAGER: 'BOTH',
      TEAM_LEADER: 'BOTH',
      FIELD_EMPLOYEE: 'MOBILE',
      DEALER: 'BOTH',
      AUDITOR: 'WEB',
    });
    expect(ROLE_TEMPLATES).toHaveLength(10);
  });
});
