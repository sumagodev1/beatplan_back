import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AUTHZ_SEED_PATH, authzSeedJson, buildAuthzSeed } from '../../prisma/authz-seed.js';
import { DEMO_ROLES, PERMISSION_GATES } from '../../prisma/seed-rbac.js';
import {
  ACCESS_KEY_EXCEPTIONS,
  AUTHZ_MATRIX_PATH,
  buildAuthzMatrix,
  missingAccess,
  seedChannel,
} from '../../prisma/authz-matrix.js';

describe('docs/authz-seed.json (PHASE4_CONTRACT §11)', () => {
  it('the committed file equals the seed (run `npm run openapi` after changing the seed)', () => {
    const committed = readFileSync(path.resolve(import.meta.dirname, '..', '..', AUTHZ_SEED_PATH), 'utf8');
    expect(committed).toBe(authzSeedJson());
  });
  it('shape: every gate / nav / template key refers to the catalogue', () => {
    const s = buildAuthzSeed();
    const keys = new Set(s.catalogue.map((p) => p.key));
    // Phase 10: gate mobile.records holds `entity.*.<action>` (any organization entity)
    for (const g of Object.values(s.gates))
      for (const k of g) expect(keys.has(k) || /^entity\.\*\.(view|create|update)$/.test(k), k).toBe(true);
    for (const g of [...Object.values(s.syncPushGates), ...Object.values(s.syncPullGates)])
      expect(
        PERMISSION_GATES.some((x) => x.key === g),
        g,
      ).toBe(true);
    for (const n of s.navigation) {
      // Phase 10: `entity.*.<action>` = the generated key of any organization entity (src/entities/entity-permissions.ts)
      for (const k of n.permissionKeys)
        expect(keys.has(k) || /^entity\.\*\.(view|create|update)$/.test(k), `${n.key}:${k}`).toBe(true);
      if (n.gateKey) expect(s.gates[n.gateKey], n.key).toBeDefined();
    }
    for (const r of [...s.roleTemplates, ...s.systemRoles])
      for (const k of r.permissionKeys) expect(keys.has(k), `${r.key}:${k}`).toBe(true);
    expect(s.syncPushGates['customer/CREATE']).toBe('mobile.customer.create');
    expect(s.locationDisclosure.currentVersion).toBe('2026-12-v1');
  });
});

describe('templates, system roles and A2.4 demo roles hold the access key of every channel they calculate (P4-B2)', () => {
  const s = buildAuthzSeed();
  const roles = [...s.roleTemplates, ...s.systemRoles, ...s.demoRoles];

  it.each(roles.map((r) => [r.key, r] as const))('%s', (_k, r) => {
    expect(missingAccess(s, r)).toEqual([]);
  });
  it('the only exception is the logged Org Admin one (Web + Mobile without portal.mobile.access)', () => {
    expect(ACCESS_KEY_EXCEPTIONS).toEqual({ ORG_ADMIN: ['MOBILE'] });
    const oa = s.roleTemplates.find((t) => t.key === 'ORG_ADMIN')!;
    expect(seedChannel(s, oa.permissionKeys)).toBe('BOTH');
    expect(oa.permissionKeys).not.toContain('portal.mobile.access');
  });
  it('a role without the key is reported (the rule really checks)', () => {
    expect(missingAccess(s, { key: 'X', dataScope: 'OWN', permissionKeys: ['visit.record.view'] })).toEqual([
      'WEB',
      'MOBILE',
    ]);
  });
  it('I.11 channels: Business Head and Team Leader Web + Mobile; Team Leader direct reports only (CR-002)', () => {
    const t = (k: string) => s.roleTemplates.find((x) => x.key === k)!;
    expect(t('BUSINESS_HEAD').calculatedChannel).toBe('BOTH');
    expect(t('BUSINESS_HEAD').permissionKeys).toContain('portal.mobile.access');
    expect(t('TEAM_LEADER').calculatedChannel).toBe('BOTH');
    expect(t('TEAM_LEADER').permissionKeys).toContain('portal.manager.access');
    expect(t('TEAM_LEADER').scopeMaxDepth).toBe(1);
  });
  it('A2.4 demo roles calculate the expected channel', () => {
    for (const r of DEMO_ROLES) {
      expect(s.demoRoles.find((d) => d.key === r.key)!.calculatedChannel, r.key).toBe(r.expectedChannel);
    }
    expect(DEMO_ROLES.map((r) => r.key)).toEqual([
      'NATIONAL_HEAD',
      'ZONAL_HEAD',
      'CLUSTER_MANAGER',
      'SENIOR_SALES_EXECUTIVE',
      'SALES_EXECUTIVE',
      'MERCHANDISER',
      'MIS_ANALYST',
      'HR_ADMIN',
    ]);
  });
});

describe('docs/ROLE_PERMISSION_CHANNEL_MATRIX.md (P4-S6)', () => {
  it('the committed file equals the seed (run `npm run openapi` after changing the seed)', () => {
    const committed = readFileSync(path.resolve(import.meta.dirname, '..', '..', AUTHZ_MATRIX_PATH), 'utf8');
    expect(committed).toBe(buildAuthzMatrix());
    expect(committed).not.toContain('**MISSING**');
  });
});
