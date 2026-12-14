import { decideVersion, type PlatformPolicy } from './version-policy.js';

const policy = (o: Partial<PlatformPolicy> = {}): PlatformPolicy => ({
  platform: 'android',
  latestBuild: 20,
  minimumSupportedBuild: 10,
  blockedBuilds: [],
  latestVersionName: '2.0.0',
  storeUrl: 'https://play.example/app',
  maintenanceMode: false,
  configurationVersion: 1,
  ...o,
});

describe('decideVersion (integer build numbers only)', () => {
  it('blocks builds below the minimum', () => {
    expect(decideVersion(9, policy())).toEqual({ kind: 'FORCE_UPDATE', reason: 'BELOW_MINIMUM' });
  });
  it('blocks explicitly blocked builds even when >= minimum', () => {
    expect(decideVersion(15, policy({ blockedBuilds: [15] }))).toEqual({
      kind: 'FORCE_UPDATE',
      reason: 'BLOCKED_BUILD',
    });
  });
  it('recommends (does not block) builds between minimum and latest', () => {
    expect(decideVersion(10, policy())).toEqual({ kind: 'RECOMMENDED_UPDATE' });
    expect(decideVersion(19, policy())).toEqual({ kind: 'RECOMMENDED_UPDATE' });
  });
  it('is OK at or above latest', () => {
    expect(decideVersion(20, policy())).toEqual({ kind: 'OK' });
    expect(decideVersion(21, policy())).toEqual({ kind: 'OK' });
  });
  it('reports maintenance for supported builds', () => {
    expect(decideVersion(20, policy({ maintenanceMode: true }))).toEqual({ kind: 'MAINTENANCE' });
  });
  it('force update outranks maintenance', () => {
    expect(decideVersion(1, policy({ maintenanceMode: true }))).toEqual({
      kind: 'FORCE_UPDATE',
      reason: 'BELOW_MINIMUM',
    });
  });
  it('compares numerically, not lexically (build 9 < 10, "1.10.0" style strings never used)', () => {
    expect(decideVersion(100, policy({ minimumSupportedBuild: 99, latestBuild: 100 }))).toEqual({ kind: 'OK' });
    expect(decideVersion(9, policy({ minimumSupportedBuild: 10 })).kind).toBe('FORCE_UPDATE');
  });
  it('treats a non-integer build as unsupported', () => {
    expect(decideVersion(Number.NaN, policy()).kind).toBe('FORCE_UPDATE');
  });
});
