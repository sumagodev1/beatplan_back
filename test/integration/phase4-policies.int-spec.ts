import { POLICY_FIELDS } from '../../prisma/seed-policy.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
type Org = {
  policy: Record<string, Record<string, unknown>>;
  effective: Record<string, Record<string, unknown>>;
  sources: Record<string, string>;
  fields: { path: string }[];
  version: number;
};

describeDb('Phase 4 — policy engine: Organization → Role → Employee (§6)', () => {
  let h: Harness;
  let T: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const put = (path: string, body: object, s: WebSession = admin) =>
    h.http().put(`${api}/admin${path}`).set(s.headers).send(body);
  const org = async () => (await get('/policies').expect(200)).body.data as Org;
  const roleId = async (key: string) =>
    ((await get('/roles').expect(200)).body.data as { id: string; key: string }[]).find((r) => r.key === key)!.id;

  beforeAll(async () => {
    h = await createHarness();
    T = await seedTestTenant(h, 'POL', { allowOfflineAttendance: false });
    admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('GET /admin/policies: web field names, legacy keys read as organization values, field definitions', async () => {
    const o = await org();
    expect(o.fields.map((f) => f.path)).toEqual(
      expect.arrayContaining(['attendance.offlineAllowed', 'visit.radiusM', 'device.maxDevicesPerUser', 'gps.mode']),
    );
    // §11.13: announced-but-not-built flags are marked on the wire (not by their label)
    expect(
      (o.fields as unknown as { path: string; future: boolean }[])
        .filter((f) => f.future)
        .map((f) => f.path)
        .sort(),
    ).toEqual([
      'attendance.faceMatch',
      'notification.digest',
      'tasks.autoEscalate',
      'tasks.recurring',
      'tasks.subTasks',
      'tracking.routePlayback',
      'visit.customerOtp',
    ]);
    expect(o.fields).toHaveLength(POLICY_FIELDS.length); // 61 before Phase 9 (each Phase 9 module adds its fields); + planning.commitmentOverTarget; + 5 planning.* operational windows (P8-S4); + 9 planning.* (Phase 8); 37 + tracking days / hours / accuracy + override-layer switches + customer.duplicateNameThreshold (2026-12-16) + customer.weakAccuracyM / maxContacts (2026-12-17)
    expect(o.policy.attendance).toEqual({ offlineAllowed: false });
    expect(o.sources['attendance.offlineAllowed']).toBe('ORG');
    expect(o.sources['gps.mode']).toBe('DEFAULT');
    expect(o.effective.gps).toMatchObject({ mode: 'PERIODIC', periodicMinutes: 15 });
  });

  it('PUT /admin/policies: validation with paths, version conflict, legacy keys mirrored, config_version bumped', async () => {
    const o = await org();
    const bad = await put('/policies', {
      policy: { visit: { radiusM: 5 }, gps: { mode: 'NOPE' }, nope: { x: 1 } },
      reason: 'x',
      version: o.version,
    }).expect(400);
    expect((bad.body.error.details as { path: string }[]).map((d) => d.path).sort()).toEqual([
      'policy.gps.mode',
      'policy.nope.x',
      'policy.visit.radiusM',
    ]);
    const ok = await put('/policies', {
      policy: { attendance: { offlineAllowed: true }, visit: { radiusM: 350 }, gps: { mode: 'LIVE' } },
      reason: 'field pilot',
      version: o.version,
    }).expect(200);
    expect(ok.body.data.version).toBe(o.version + 1);
    expect(ok.body.data.effective.visit.radiusM).toBe(350);
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
    expect(t.policyDefaults).toMatchObject({
      allowOfflineAttendance: true,
      visitRadiusMeters: 350,
      gps: { mode: 'LIVE' },
    });
    const stale = await put('/policies', { policy: {}, reason: 'x', version: o.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: T.tenantId, action: 'policy.org_updated' } });
    expect(audit?.reason).toBe('field pilot');
  });

  it('role and employee overrides: priority, sources, bootstrap carries the effective policy; sync honours it', async () => {
    const field = await roleId('FIELD_EMPLOYEE');
    const r0 = (await get(`/roles/${field}/policy-overrides`).expect(200)).body.data;
    expect(r0).toEqual({ policy: {}, version: 0 });
    const r1 = await put(`/roles/${field}/policy-overrides`, {
      policy: { visit: { radiusM: 120 }, attendance: { offlineAllowed: false } },
      reason: 'tighter for field',
      version: 0,
    }).expect(200);
    expect(r1.body.data.version).toBe(1);
    const dup = await put(`/roles/${field}/policy-overrides`, { policy: {}, reason: 'x', version: 0 });
    expect(dup.status).toBe(409);
    const u1 = await put(`/users/${T.userId}/policy-overrides`, {
      policy: { gps: { periodicMinutes: 30 } },
      reason: 'battery',
      version: 0,
    }).expect(200);
    expect(u1.body.data.version).toBe(1);
    const eff = (await get(`/users/${T.userId}/effective-policy`).expect(200)).body.data;
    expect(eff.effective.visit.radiusM).toBe(120);
    expect(eff.sources).toMatchObject({
      'visit.radiusM': 'ROLE:FIELD_EMPLOYEE',
      'attendance.offlineAllowed': 'ROLE:FIELD_EMPLOYEE',
      'gps.periodicMinutes': 'USER',
      'gps.mode': 'ORG',
      'beat.lockTime': 'DEFAULT',
    });
    const detail = (await get(`/roles/${field}`).expect(200)).body.data;
    expect(detail.policyOverrides).toEqual({ visit: { radiusM: 120 }, attendance: { offlineAllowed: false } });

    const s = await login(h, T.code);
    const b = (await h.http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
    expect(b.policy.attendance.offlineAllowed).toBe(false);
    expect(b.policy.visit.radiusM).toBe(120);
    expect(b.policy.gps).toMatchObject({ mode: 'LIVE', periodicMinutes: 30 });
    expect(b.policies).toEqual({ allowOfflineAttendance: false, visitRadiusMeters: 120 });

    // the role override disables offline attendance for this user although the organization allows it
    const late = syncOp({
      entity: 'attendance',
      op: 'CREATE',
      clientTime: new Date(Date.now() - 6 * 3600_000).toISOString(),
      payload: { date: T.today },
    });
    const r = await h
      .http()
      .post(`${api}/mobile/sync/push`)
      .set(s.headers)
      .send({ operations: [late] })
      .expect(200);
    // §11.13 (simulator re-test): a permanent refusal — REJECTED + details.permanent, the phone stops retrying
    expect(r.body.data.results[0]).toMatchObject({
      status: 'REJECTED',
      error: { code: 'FORBIDDEN', details: { reason: 'OFFLINE_NOT_ALLOWED', permanent: true } },
    });
  });

  it('authorization and isolation: manager (no org.profile.view) → 403; other tenant ids → 404; out-of-scope user → 404', async () => {
    const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    const f = await get('/policies', mgr);
    expect(f.status).toBe(403);
    expect(f.body.error.details.permission).toBe('org.profile.view');
    const O = await seedTestTenant(h, 'POLO');
    const other = await webLogin(h, O.code, O.adminEmail, DEMO_PASSWORD);
    await get(`/users/${T.userId}/effective-policy`, other).expect(404);
    await get(`/roles/${await roleId('MANAGER')}/policy-overrides`, other).expect(404);
    const w = await put(`/users/${T.userId}/policy-overrides`, { policy: {}, reason: 'x', version: 1 }, other);
    expect(w.status).toBe(404);
    // RLS: the other tenant cannot see this tenant's override rows at all
    expect(await h.owner.userPolicyOverride.count({ where: { tenantId: T.tenantId } })).toBe(1);
  });
});
