import {
  crossFieldIssues,
  legacyView,
  orgLayer,
  type PolicyFieldDef,
  resolvePolicy,
  validatePolicy,
  withLegacyKeys,
} from './policy-engine.js';

const F = (p: Partial<PolicyFieldDef> & { path: string; kind: string; defaultValue: unknown }): PolicyFieldDef => ({
  section: p.path.split('.')[0]!,
  options: [],
  minValue: null,
  maxValue: null,
  isInteger: false,
  legacyKey: null,
  ...p,
});
const fields = [
  F({ path: 'attendance.offlineAllowed', kind: 'bool', defaultValue: false, legacyKey: 'allowOfflineAttendance' }),
  F({
    path: 'visit.radiusM',
    kind: 'number',
    defaultValue: 200,
    minValue: 25,
    maxValue: 2000,
    isInteger: true,
    legacyKey: 'visitRadiusMeters',
  }),
  F({ path: 'gps.mode', kind: 'select', defaultValue: 'PERIODIC', options: ['LIVE', 'PERIODIC'] }),
  F({ path: 'beat.lockTime', kind: 'time', defaultValue: '18:00' }),
  F({
    path: 'device.maxDevicesPerUser',
    kind: 'number',
    defaultValue: 1,
    minValue: 1,
    maxValue: 5,
    legacyKey: 'device.maxPerUser',
  }),
];

describe('policy engine', () => {
  it('validates kinds, bounds, options, time and unknown paths (with paths)', () => {
    expect(validatePolicy(fields, { visit: { radiusM: 300 }, gps: { mode: 'LIVE' } })).toEqual({
      ok: true,
      policy: { visit: { radiusM: 300 }, gps: { mode: 'LIVE' } },
    });
    const bad = validatePolicy(fields, {
      visit: { radiusM: 10.5 },
      gps: { mode: 'NOPE', extra: 1 },
      beat: { lockTime: '25:00' },
      attendance: { offlineAllowed: 'yes' },
      x: 1,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok)
      expect(bad.issues.map((i) => i.path).sort()).toEqual(
        [
          'policy.attendance.offlineAllowed',
          'policy.beat.lockTime',
          'policy.gps.extra',
          'policy.gps.mode',
          'policy.visit.radiusM',
          'policy.x',
        ].sort(),
      );
    expect(validatePolicy(fields, null).ok).toBe(false);
  });

  it('merge: DEFAULT ← ORG ← ROLE (priority, tie → lower key) ← USER with sources', () => {
    const r = resolvePolicy(fields, {
      org: { visit: { radiusM: 300 }, attendance: { offlineAllowed: true } },
      roles: [
        { key: 'B_ROLE', priority: 5, policy: { visit: { radiusM: 500 }, gps: { mode: 'LIVE' } } },
        { key: 'A_ROLE', priority: 5, policy: { visit: { radiusM: 400 } } },
        { key: 'LOW', priority: 1, policy: { beat: { lockTime: '17:00' }, visit: { radiusM: 900 } } },
      ],
      user: { beat: { lockTime: '16:30' } },
    });
    expect(r.effective).toEqual({
      attendance: { offlineAllowed: true },
      visit: { radiusM: 400 },
      gps: { mode: 'LIVE' },
      beat: { lockTime: '16:30' },
      device: { maxDevicesPerUser: 1 },
    });
    expect(r.sources).toEqual({
      'attendance.offlineAllowed': 'ORG',
      'visit.radiusM': 'ROLE:A_ROLE',
      'gps.mode': 'ROLE:B_ROLE',
      'beat.lockTime': 'USER',
      'device.maxDevicesPerUser': 'DEFAULT',
    });
  });

  it('invalid stored values are ignored (fall through to the next layer)', () => {
    const r = resolvePolicy(fields, {
      org: { visit: { radiusM: 'x' } },
      roles: [],
      user: { visit: { radiusM: 99999 } },
    });
    expect(r.effective.visit).toEqual({ radiusM: 200 });
    expect(r.sources['visit.radiusM']).toBe('DEFAULT');
  });

  it('organization layer reads the Phase 1–3 legacy keys and writes them back', () => {
    const legacy = { allowOfflineAttendance: true, visitRadiusMeters: 150, device: { maxPerUser: 2 }, auth: { x: 1 } };
    const org = orgLayer(fields, legacy);
    expect(org).toEqual({
      attendance: { offlineAllowed: true },
      visit: { radiusM: 150 },
      device: { maxDevicesPerUser: 2 },
    });
    const written = withLegacyKeys(
      fields,
      { auth: { x: 1 }, device: { maxPerUser: 2 } },
      { visit: { radiusM: 250 }, device: { maxDevicesPerUser: 3 } },
    );
    expect(written).toEqual({ auth: { x: 1 }, visitRadiusMeters: 250, device: { maxPerUser: 3 } });
    // unset at the organization → legacy key removed (platform default applies)
    expect(withLegacyKeys(fields, { allowOfflineAttendance: true, device: { maxPerUser: 2 } }, {})).toEqual({
      device: {},
    });
  });

  it('tie on priority → lower key by code-unit order, never locale order (review L1)', () => {
    // localeCompare puts 'A_B' before 'AB' in most ICU locales; code-unit order puts 'AB' first ('B' < '_').
    const r = resolvePolicy(fields, {
      org: {},
      roles: [
        { key: 'A_B', priority: 1, policy: { visit: { radiusM: 300 } } },
        { key: 'AB', priority: 1, policy: { visit: { radiusM: 400 } } },
      ],
      user: {},
    });
    expect(r.sources['visit.radiusM']).toBe('ROLE:AB');
    expect(r.effective.visit).toEqual({ radiusM: 400 });
  });

  it('legacyView derives the flat Phase 1–3 keys from legacy_key (dotted legacy keys are not flat)', () => {
    const { effective } = resolvePolicy(fields, { org: { visit: { radiusM: 150 } }, roles: [], user: {} });
    expect(legacyView(fields, effective)).toEqual({ allowOfflineAttendance: false, visitRadiusMeters: 150 });
  });
  it('override layers (S04-184): org-only fields refuse overrides; a switched-off layer is ignored', () => {
    const fs = [
      ...fields,
      F({ path: 'overrides.roleLayerEnabled', kind: 'bool', defaultValue: true, orgOnly: true }),
      F({ path: 'overrides.employeeLayerEnabled', kind: 'bool', defaultValue: true, orgOnly: true }),
    ];
    const bad = validatePolicy(fs, { overrides: { roleLayerEnabled: false } }, { override: true });
    expect(bad).toEqual({
      ok: false,
      issues: [{ path: 'policy.overrides.roleLayerEnabled', message: 'organization-level only' }],
    });
    expect(validatePolicy(fs, { overrides: { roleLayerEnabled: false } }).ok).toBe(true);
    const layers = {
      roles: [
        { key: 'R', priority: 0, policy: { visit: { radiusM: 300 }, overrides: { employeeLayerEnabled: false } } },
      ],
      user: { visit: { radiusM: 400 } },
    };
    const on = resolvePolicy(fs, { org: {}, ...layers });
    expect(on.sources['visit.radiusM']).toBe('USER');
    expect(on.effective.overrides!.employeeLayerEnabled).toBe(true); // a role can never switch a layer
    const noUser = resolvePolicy(fs, { org: { overrides: { employeeLayerEnabled: false } }, ...layers });
    expect(noUser.sources['visit.radiusM']).toBe('ROLE:R');
    const none = resolvePolicy(fs, {
      org: { overrides: { employeeLayerEnabled: false, roleLayerEnabled: false } },
      ...layers,
    });
    expect(none.sources['visit.radiusM']).toBe('DEFAULT');
    expect(none.effective.visit!.radiusM).toBe(200);
  });
});

describe('crossFieldIssues (§4.2d): the limit is never below the radius', () => {
  const doc = (limit: number, radius: number) => ({
    gps: { checkInDistanceLimitM: limit },
    visit: { radiusM: radius },
  });
  it('a save that changes neither of the two is not checked (an organization that was already so)', () => {
    expect(crossFieldIssues(doc(1000, 1450), doc(1000, 1450))).toEqual([]);
  });
  it('a lower limit or a wider radius is refused, naming the field that changed', () => {
    expect(crossFieldIssues(doc(1500, 1450), doc(1000, 1450))).toMatchObject([
      { path: 'policy.gps.checkInDistanceLimitM', params: { min: 1450 } },
    ]);
    expect(crossFieldIssues(doc(1000, 900), doc(1000, 1450))).toMatchObject([
      { path: 'policy.visit.radiusM', params: { max: 1000 } },
    ]);
    expect(crossFieldIssues(doc(1000, 900), doc(1400, 1450))).toMatchObject([
      { path: 'policy.gps.checkInDistanceLimitM' },
    ]);
  });
});
