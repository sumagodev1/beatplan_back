import { describe, expect, it } from 'vitest';
import { channelOf, grantedChannel, loginChannelsOf, permissionAllowsChannel, unionChannels } from './channel.js';
import {
  NAVIGATION,
  NAVIGATION_SURFACES,
  PERMISSION_GATES,
  PERMISSIONS,
  ROLE_TEMPLATES,
  templateChannel,
} from '../../prisma/seed-rbac.js';
import { NAV_SURFACES } from '../contracts/rbac.js';
import { mayLoseChannel } from './roles.service.js';
import { GATE, PERM, SYNC_PULL_GATES, SYNC_PUSH_GATES } from './permission-keys.js';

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
  it('gates (review M5): every gate key the code uses is seeded, gate sets hold catalogue keys only', () => {
    const seeded = new Map(PERMISSION_GATES.map((g) => [g.key, g.anyOf]));
    for (const k of Object.values(GATE)) expect(seeded.has(k), k).toBe(true);
    for (const ops of Object.values(SYNC_PUSH_GATES))
      for (const g of Object.values(ops)) expect(seeded.has(g), g).toBe(true);
    for (const g of Object.values(SYNC_PULL_GATES)) expect(seeded.has(g!), g).toBe(true);
    for (const [g, anyOf] of seeded) {
      expect(anyOf.length, g).toBeGreaterThan(0);
      // Phase 10: `entity.*.<action>` = any organization entity (gate mobile.records)
      for (const k of anyOf)
        expect(keys.has(k) || /^entity\.\*\.(view|create|update)$/.test(k), `${g}:${k}`).toBe(true);
    }
  });
  it('navigation (review M5): surfaces = the contract enum, items use seeded gates, access keys exist', () => {
    expect(NAVIGATION_SURFACES.map((s) => s.key).sort()).toEqual([...NAV_SURFACES].sort());
    for (const s of NAVIGATION_SURFACES) expect(keys.has(s.access), s.key).toBe(true);
    const gates = new Set(PERMISSION_GATES.map((g) => g.key));
    for (const n of NAVIGATION) {
      if (n.gate) {
        expect(gates.has(n.gate), n.key).toBe(true);
        expect(n.perms, `${n.key}: gate OR perms, never both`).toBeUndefined();
      }
      // Phase 10: `entity.*.<action>` = the generated key of any organization entity (records item, D-8)
      for (const k of n.perms ?? [])
        expect(keys.has(k) || /^entity\.\*\.(view|create|update)$/.test(k), `${n.key}:${k}`).toBe(true);
    }
  });
  it('grantedChannel = confirmed ∩ calculated (review M8: a plan change can only shrink a confirmed channel)', () => {
    expect(grantedChannel('BOTH', 'WEB')).toBe('WEB');
    expect(grantedChannel('WEB', 'BOTH')).toBe('WEB');
    expect(grantedChannel('MOBILE', 'WEB')).toBe('NONE');
    expect(grantedChannel(null, 'BOTH')).toBe('NONE');
    expect(grantedChannel('BOTH', 'BOTH')).toBe('BOTH');
  });
  it('mayLoseChannel (review H2): revocation runs only when a holder can lose a channel', () => {
    const r = (status: string, confirmedChannel: string | null, calculatedChannel: string) =>
      ({ status, confirmedChannel, calculatedChannel }) as Parameters<typeof mayLoseChannel>[0];
    expect(mayLoseChannel(r('ACTIVE', 'BOTH', 'BOTH'), r('ACTIVE', 'BOTH', 'BOTH'))).toBe(false);
    expect(mayLoseChannel(r('ACTIVE', 'WEB', 'WEB'), r('RECONFIRMATION_REQUIRED', 'WEB', 'BOTH'))).toBe(false);
    expect(mayLoseChannel(r('ACTIVE', 'BOTH', 'BOTH'), r('RECONFIRMATION_REQUIRED', 'BOTH', 'WEB'))).toBe(true);
    expect(mayLoseChannel(r('ACTIVE', 'WEB', 'WEB'), r('INACTIVE', 'WEB', 'WEB'))).toBe(true);
    expect(mayLoseChannel(r('DRAFT', null, 'NONE'), r('PENDING_CHANNEL_CONFIRMATION', null, 'WEB'))).toBe(false);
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
      // I.11 "Web (+ Mobile if approval permissions given)": the Org Admin holds the approval / dashboard keys (H1)
      ORG_ADMIN: 'BOTH',
      BUSINESS_HEAD: 'BOTH',
      REGIONAL_MANAGER: 'BOTH',
      MANAGER: 'BOTH',
      TEAM_LEADER: 'BOTH',
      FIELD_EMPLOYEE: 'MOBILE',
      DEALER: 'BOTH',
      AUDITOR: 'WEB',
      CONFIGURATOR: 'WEB',
    });
    expect(ROLE_TEMPLATES).toHaveLength(11);
  });
});
