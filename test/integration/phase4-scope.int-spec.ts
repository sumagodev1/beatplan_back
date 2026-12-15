import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { randomUUID } from 'node:crypto';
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
import { grantToRole } from '../support/rbac.js';

import { nodeOf, placeUnder } from '../support/hierarchy.js';

const api = '/api/v1';
type Detail = {
  id: string;
  version: number;
  reportsToUserId: string | null;
  reportsTo: { id: string; name: string } | null;
  status: string;
};

describeDb('Phase 4 — data scope engine (interim reports_to): users, devices, sessions, sync pull, export (§5)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  /** Tenant with admin (ORG), manager (REPORTING_SUBTREE) → field, plus an extra user outside the manager's team. */
  async function setup(prefix: string) {
    const T = await seedTestTenant(h, prefix);
    const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const created = await h
      .http()
      .post(`${api}/admin/users`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ employeeCode: 'OUT-1', name: 'Outsider', mobile: '9822222222', roleKeys: ['FIELD_EMPLOYEE'] })
      .expect(200);
    await h.owner.user.update({
      where: { id: created.body.data.id as string },
      data: {
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    // The manager template has no device.record.* / report.export.run: grant them for the scope checks.
    await grantToRole(h, T.tenantId, 'MANAGER', ['device.record.view', 'device.record.revoke', 'report.export.run']);
    const mgr = await webLogin(h, T.code, '9876543211', DEMO_PASSWORD);
    return { T, admin, mgr, outsiderId: created.body.data.id as string };
  }
  const get = (s: WebSession, path: string) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const detail = async (s: WebSession, id: string) => (await get(s, `/users/${id}`).expect(200)).body.data as Detail;
  const patch = (s: WebSession, id: string, body: object) =>
    h.http().patch(`${api}/admin/users/${id}`).set(s.headers).send(body);

  it('users list / detail / export: manager sees self + reports; others → 404; admin sees all', async () => {
    const { T, admin, mgr, outsiderId } = await setup('SCU');
    const all = (await get(admin, '/users').expect(200)).body.data as { id: string }[];
    expect(all.map((u) => u.id)).toEqual(expect.arrayContaining([T.userId, T.managerId, T.adminId, outsiderId]));
    const mine = (await get(mgr, '/users').expect(200)).body.data as { id: string }[];
    expect(mine.map((u) => u.id).sort()).toEqual([T.managerId, T.userId].sort());
    await get(mgr, `/users/${outsiderId}`).expect(404);
    await get(mgr, `/users/${T.adminId}`).expect(404);
    await get(mgr, `/users/${T.userId}`).expect(200);
    await get(mgr, `/users/${outsiderId}/login-history`).expect(404);
    // export needs report.export.run (granted above); scoped the same way
    const csv = await get(mgr, '/users/export.csv').expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain(T.userId);
    expect(csv.text).not.toContain(outsiderId);
    const audit = await h.owner.auditLog.findFirst({ where: { tenantId: T.tenantId, action: 'user.exported' } });
    expect(audit?.reason).toBeTruthy();
  });

  it('devices and sessions are scoped; revoking an out-of-scope device → 404', async () => {
    const { T, admin, mgr } = await setup('SCD');
    const outsider = await login(h, T.code, '9822222222'); // mobile session + device of the outsider
    await login(h, T.code); // field (in the manager's team)
    const devs = (await get(admin, '/devices').expect(200)).body.data as { id: string; user: { id: string } }[];
    const outsiderDevice = devs.find((d) => d.user.id !== T.userId)!;
    const mgrDevs = (await get(mgr, '/devices').expect(200)).body.data as { user: { id: string } }[];
    expect(mgrDevs.length).toBeGreaterThan(0);
    for (const d of mgrDevs) expect([T.userId, T.managerId]).toContain(d.user.id);
    const sess = (await get(mgr, '/sessions').expect(200)).body.data as { userId: string }[];
    for (const s of sess) expect([T.userId, T.managerId]).toContain(s.userId);
    expect(outsider.accessToken).toBeTruthy();
    // revoke permission held, but the device belongs to a user outside the manager's scope → 404 (no leak)
    const r = await h
      .http()
      .post(`${api}/admin/devices/${outsiderDevice.id}/revoke`)
      .set(mgr.headers)
      .send({ reason: 'x', wipe: false });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('NOT_FOUND');
  });

  it('reportsToUserId is derived (PATCH → 400 READ_ONLY_FIELD); tree moves: cycle → 400 CYCLE; a move changes scope', async () => {
    const { T, admin, mgr, outsiderId } = await setup('SCP');
    const m = await detail(admin, T.managerId);
    const ro = await patch(admin, T.managerId, { reportsToUserId: T.userId, reason: 'x', version: m.version });
    expect(ro.status).toBe(400);
    // Standard issues list with path (review L2) and a pointer to the tree endpoints.
    expect(ro.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ path: 'reportsToUserId', reason: 'READ_ONLY_FIELD' }],
    });
    expect(ro.body.error.details[0].message).toContain('/admin/hierarchy/');
    // cycle on the tree: the manager's node cannot move below the field user's node
    const mgrNode = (await nodeOf(h, T.managerId))!;
    const node = (await h.http().get(`${api}/admin/hierarchy/nodes/${mgrNode}`).set(admin.headers).expect(200)).body
      .data as { version: number };
    const cyc = await h
      .http()
      .post(`${api}/admin/hierarchy/nodes/${mgrNode}/move`)
      .set(admin.headers)
      .send({ newParentId: (await nodeOf(h, T.userId))!, reason: 'x', version: node.version });
    expect(cyc.status).toBe(400);
    expect(cyc.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ path: 'newParentId', message: 'CYCLE', reason: 'CYCLE' }],
    });
    // a node of another organization is unknown
    const O = await seedTestTenant(h, 'SCPO');
    const cross = await h
      .http()
      .post(`${api}/admin/hierarchy/assignments`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send({ nodeId: O.nodeIds.ORG_REPORTING!.mgr, userId: outsiderId, reason: 'x' });
    expect(cross.status).toBe(404);
    // move the outsider under the manager → visible to the manager, reportsTo derived from the tree
    await get(mgr, `/users/${outsiderId}`).expect(404);
    await placeUnder(h, admin.headers, outsiderId, T.managerId, { reason: 'joins team' });
    const moved = await detail(admin, outsiderId);
    expect(moved.reportsToUserId).toBe(T.managerId);
    expect(moved.reportsTo).toEqual({ id: T.managerId, name: 'Sneha Kulkarni' });
    await get(mgr, `/users/${outsiderId}`).expect(200);
    // back to the top of the tree (below the admin) → out of the manager's scope again
    await placeUnder(h, admin.headers, outsiderId, T.adminId, { reason: 'back to top' });
    const top = await detail(admin, outsiderId);
    expect(top.reportsTo).toEqual({ id: T.adminId, name: 'Org Admin' });
    await get(mgr, `/users/${outsiderId}`).expect(404);
    await patch(admin, outsiderId, { name: 'Renamed', reason: 'x', version: top.version }).expect(200);
    const stale = await patch(admin, outsiderId, { name: 'x', reason: 'x', version: top.version });
    expect(stale.status).toBe(409);
    // the manager may not edit users (no employee.record.edit) → 403
    const denied = await patch(mgr, T.userId, { name: 'x', reason: 'x', version: 1 });
    expect(denied.status).toBe(403);
    expect(denied.body.error.details.permission).toBe('employee.record.edit');
  });

  it('deactivate revokes sessions (needs employee.record.deactivate); self-deactivation refused; reactivate', async () => {
    const { T, admin } = await setup('SCX');
    const field = await login(h, T.code);
    const d = await detail(admin, T.userId);
    const off = await patch(admin, T.userId, { status: 'INACTIVE', reason: 'left', version: d.version }).expect(200);
    expect(off.body.data.status).toBe('INACTIVE');
    expect((await h.http().get(`${api}/mobile/bootstrap`).set(field.headers)).status).toBe(401);
    const on = await patch(admin, T.userId, { status: 'ACTIVE', reason: 'back', version: off.body.data.version });
    expect(on.status).toBe(200);
    const a = await detail(admin, T.adminId);
    const selfOff = await patch(admin, T.adminId, { status: 'INACTIVE', reason: 'x', version: a.version });
    expect(selfOff.status).toBe(409);
    expect(selfOff.body.error.details.reason).toBe('SELF_LOCKOUT');
  });

  it('sync pull: a manager (BOTH, REPORTING_SUBTREE) pulls the team; field user only own; scope change resets the cursor', async () => {
    const { T, admin, outsiderId } = await setup('SCS');
    const field = await login(h, T.code);
    const out = await login(h, T.code, '9822222222');
    const att = (date: string) => syncOp({ entity: 'attendance', op: 'CREATE', payload: { date } });
    const pushOk = async (s: { headers: Record<string, string> }, op: object) => {
      const r = await h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(s.headers)
        .send({ operations: [op] })
        .expect(200);
      return r.body.data.results[0] as { status: string; error?: unknown };
    };
    const fieldRes = await pushOk(field, att(T.today));
    const outRes = await pushOk(out, att(T.today));
    expect([fieldRes.status, outRes.status]).toEqual(['ACCEPTED', 'ACCEPTED']);
    const pull = async (s: { headers: Record<string, string> }, cursor?: string) =>
      (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset: 'attendance', ...(cursor ? { cursor } : {}) })
          .set(s.headers)
          .expect(200)
      ).body.data as {
        changes: { record?: { userId: string } }[];
        nextCursor: string;
        resetRequired: boolean;
      };
    const own = await pull(field);
    expect(own.changes.map((c) => c.record?.userId)).toEqual([T.userId]);
    const mgrMobile = await login(h, T.code, '9876543211');
    const team = await pull(mgrMobile);
    expect(team.changes.map((c) => c.record?.userId).sort()).toEqual([T.userId]);
    // the outsider joins the manager's team → the manager's cursor is reset (newly visible history is re-pulled)
    await placeUnder(h, admin.headers, outsiderId, T.managerId, { reason: 'team' });
    const again = await pull(mgrMobile, team.nextCursor);
    expect(again.resetRequired).toBe(true);
    const full = await pull(mgrMobile);
    expect(full.changes.map((c) => c.record?.userId).sort()).toEqual([T.userId, outsiderId].sort());
  });
});
