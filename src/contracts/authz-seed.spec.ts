import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AUTHZ_SEED_PATH, authzSeedJson, buildAuthzSeed } from '../../prisma/authz-seed.js';
import { PERMISSION_GATES } from '../../prisma/seed-rbac.js';

describe('docs/authz-seed.json (PHASE4_CONTRACT §11)', () => {
  it('the committed file equals the seed (run `npm run openapi` after changing the seed)', () => {
    const committed = readFileSync(path.resolve(import.meta.dirname, '..', '..', AUTHZ_SEED_PATH), 'utf8');
    expect(committed).toBe(authzSeedJson());
  });
  it('shape: every gate / nav / template key refers to the catalogue', () => {
    const s = buildAuthzSeed();
    const keys = new Set(s.catalogue.map((p) => p.key));
    for (const g of Object.values(s.gates)) for (const k of g) expect(keys.has(k), k).toBe(true);
    for (const g of [...Object.values(s.syncPushGates), ...Object.values(s.syncPullGates)])
      expect(
        PERMISSION_GATES.some((x) => x.key === g),
        g,
      ).toBe(true);
    for (const n of s.navigation) {
      for (const k of n.permissionKeys) expect(keys.has(k), `${n.key}:${k}`).toBe(true);
      if (n.gateKey) expect(s.gates[n.gateKey], n.key).toBeDefined();
    }
    for (const r of [...s.roleTemplates, ...s.systemRoles])
      for (const k of r.permissionKeys) expect(keys.has(k), `${r.key}:${k}`).toBe(true);
    expect(s.syncPushGates['customer/CREATE']).toBe('mobile.customer.create');
    expect(s.locationDisclosure.currentVersion).toBe('2026-12-v1');
  });
});
