import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { randomUUID } from 'node:crypto';
import {
  ANDROID,
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  platformLogin,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 4 end-of-phase test pass (test-engineer): behaviour the earlier Phase 4 suites did not reach —
 * role state machine edges, channel recalculation round trip on a module change, multi-role policy merge through
 * the API, data scope on every scoped sync dataset + cursor resets, sync push release after a role change.
 */
const api = '/api/v1';
type S = { headers: Record<string, string> };
type Role = {
  id: string;
  key: string;
  status: string;
  calculatedChannel: string;
  confirmedChannel: string | null;
  version: number;
  userCount: number;
  dataScope: string;
};

describeDb('Phase 4 gaps — state machine edges, module recalculation, policy merge, scoped sync', () => {
  let h: Harness;
  const http = () => h.http();
  let n = 0;
  const key = () => `G_${++n}_${Date.now().toString(36).toUpperCase()}`;
  const post = (s: S, path: string, body: object) => http().post(`${api}/admin${path}`).set(s.headers).send(body);
  const patch = (s: S, path: string, body: object) => http().patch(`${api}/admin${path}`).set(s.headers).send(body);
  const put = (s: S, path: string, body: object) => http().put(`${api}/admin${path}`).set(s.headers).send(body);
  const get = (s: S, path: string) => http().get(`${api}/admin${path}`).set(s.headers);
  const del = (s: S, id: string, body: object) => http().delete(`${api}/admin/roles/${id}`).set(s.headers).send(body);
  const role = async (s: S, id: string) => (await get(s, `/roles/${id}`).expect(200)).body.data as Role;
  const create = async (s: S, permissionKeys: string[], dataScope = 'OWN', extra: object = {}) =>
    (
      await post(s, '/roles', { key: key(), name: 'Gap', dataScope, permissionKeys, reason: 'gap', ...extra }).expect(
        200,
      )
    ).body.data as Role;
  const confirm = async (s: S, r: Role) =>
    (
      await post(s, `/roles/${r.id}/confirm-channel`, {
        channel: r.calculatedChannel,
        reason: 'gap',
        version: r.version,
      }).expect(200)
    ).body.data as Role;
  const userVersion = async (s: S, id: string) =>
    ((await get(s, `/users/${id}`).expect(200)).body.data as { version: number }).version;
  const setRoles = async (s: S, userId: string, roleIds: string[]) =>
    put(s, `/users/${userId}/roles`, { roleIds, reason: 'gap', version: await userVersion(s, userId) });

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  describe('role state machine edges (§3, role_status_transitions)', () => {
    let T: Awaited<ReturnType<typeof seedTestTenant>>;
    let admin: WebSession;
    beforeAll(async () => {
      T = await seedTestTenant(h, 'GSM');
      admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    });

    it('DRAFT: confirm → 409 INVALID_TRANSITION; deactivate → INACTIVE; activate → DRAFT again; delete allowed', async () => {
      const d = await create(admin, []);
      const c = await post(admin, `/roles/${d.id}/confirm-channel`, {
        channel: 'WEB',
        reason: 'x',
        version: d.version,
      });
      expect(c.status).toBe(409);
      expect(c.body.error.code).toBe('INVALID_TRANSITION');
      const off = (await post(admin, `/roles/${d.id}/deactivate`, { reason: 'x', version: d.version }).expect(200)).body
        .data as Role;
      expect(off.status).toBe('INACTIVE');
      const on = (await post(admin, `/roles/${d.id}/activate`, { reason: 'x', version: off.version }).expect(200)).body
        .data as Role;
      expect(on).toMatchObject({ status: 'DRAFT', calculatedChannel: 'NONE', confirmedChannel: null });
      await del(admin, d.id, { reason: 'x', version: on.version }).expect(200);
    });

    it('PENDING: edit to no permission → DRAFT; back → PENDING; deactivated then activated → PENDING (never confirmed)', async () => {
      const p = await create(admin, ['employee.record.view']);
      const d = (
        await patch(admin, `/roles/${p.id}`, { permissionKeys: [], reason: 'x', version: p.version }).expect(200)
      ).body.data as Role;
      expect(d).toMatchObject({ status: 'DRAFT', calculatedChannel: 'NONE' });
      const p2 = (
        await patch(admin, `/roles/${p.id}`, {
          permissionKeys: ['att.record.mark'],
          reason: 'x',
          version: d.version,
        }).expect(200)
      ).body.data as Role;
      expect(p2).toMatchObject({ status: 'PENDING_CHANNEL_CONFIRMATION', calculatedChannel: 'MOBILE' });
      const off = (await post(admin, `/roles/${p.id}/deactivate`, { reason: 'x', version: p2.version }).expect(200))
        .body.data as Role;
      const on = (await post(admin, `/roles/${p.id}/activate`, { reason: 'x', version: off.version }).expect(200)).body
        .data as Role;
      expect(on).toMatchObject({ status: 'PENDING_CHANNEL_CONFIRMATION', confirmedChannel: null });
      // a pending role cannot be given to a user (grants nothing until confirmed, M.2 #10)
      const give = await setRoles(admin, T.userId, [on.id]);
      expect(give.status).toBe(400);
    });

    it('INACTIVE (was ACTIVE): edit stays INACTIVE; activate with a changed channel → PENDING; confirm → ACTIVE', async () => {
      const a = await confirm(admin, await create(admin, ['employee.record.view']));
      expect(a).toMatchObject({ status: 'ACTIVE', confirmedChannel: 'WEB' });
      const off = (await post(admin, `/roles/${a.id}/deactivate`, { reason: 'x', version: a.version }).expect(200)).body
        .data as Role;
      // invalid moves out of INACTIVE
      const again = await post(admin, `/roles/${a.id}/deactivate`, { reason: 'x', version: off.version });
      expect([again.status, again.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
      const conf = await post(admin, `/roles/${a.id}/confirm-channel`, {
        channel: 'WEB',
        reason: 'x',
        version: off.version,
      });
      expect([conf.status, conf.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
      const wasActive = await del(admin, a.id, { reason: 'x', version: off.version });
      expect([wasActive.status, wasActive.body.error.details.reason]).toEqual([409, 'WAS_ACTIVE']);
      const edited = (
        await patch(admin, `/roles/${a.id}`, {
          permissionKeys: ['employee.record.view', 'att.record.mark'],
          reason: 'x',
          version: off.version,
        }).expect(200)
      ).body.data as Role;
      expect(edited).toMatchObject({ status: 'INACTIVE', calculatedChannel: 'BOTH', confirmedChannel: 'WEB' });
      const on = (await post(admin, `/roles/${a.id}/activate`, { reason: 'x', version: edited.version }).expect(200))
        .body.data as Role;
      expect(on).toMatchObject({ status: 'PENDING_CHANNEL_CONFIRMATION', confirmedChannel: 'WEB' });
      const active = await confirm(admin, on);
      expect(active).toMatchObject({ status: 'ACTIVE', confirmedChannel: 'BOTH' });
      const twice = await post(admin, `/roles/${a.id}/activate`, { reason: 'x', version: active.version });
      expect([twice.status, twice.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
      const hist = (await get(admin, `/roles/${a.id}/history`).expect(200)).body.data as { action: string }[];
      expect(hist.map((x) => x.action)).toEqual(
        expect.arrayContaining(['created', 'channel_confirmed', 'deactivated', 'updated', 'activated']),
      );
    });

    it('RECONFIRMATION_REQUIRED (no holder) can be deactivated; activate keeps the confirmed channel pending', async () => {
      const a = await confirm(admin, await create(admin, ['employee.record.view']));
      const r = (
        await patch(admin, `/roles/${a.id}`, {
          permissionKeys: ['employee.record.view', 'att.record.mark'],
          reason: 'x',
          version: a.version,
        }).expect(200)
      ).body.data as Role;
      expect(r.status).toBe('RECONFIRMATION_REQUIRED');
      const off = (await post(admin, `/roles/${a.id}/deactivate`, { reason: 'x', version: r.version }).expect(200)).body
        .data as Role;
      expect(off.status).toBe('INACTIVE');
    });

    it('reassignToRoleId must be another granting role of this organization (self / pending / unknown / foreign → 400)', async () => {
      const held = await confirm(admin, await create(admin, ['att.record.mark']));
      await h.owner.userRole.create({ data: { tenantId: T.tenantId, userId: T.userId, roleId: held.id } });
      const pending = await create(admin, ['att.record.mark']);
      const other = await seedTestTenant(h, 'GSX');
      const foreign = await h.owner.role.findFirstOrThrow({
        where: { tenantId: other.tenantId, key: 'FIELD_EMPLOYEE' },
      });
      for (const target of [held.id, pending.id, randomUUID(), foreign.id]) {
        const r = await post(admin, `/roles/${held.id}/deactivate`, {
          reason: 'x',
          version: held.version,
          reassignToRoleId: target,
        });
        expect([target, r.status, r.body.error?.code]).toEqual([target, 400, 'VALIDATION_FAILED']);
      }
      expect((await role(admin, held.id)).status).toBe('ACTIVE');
    });

    it('every write needs a reason and the current version (400 / 409 VERSION_CONFLICT on all write routes)', async () => {
      const r = await create(admin, ['employee.record.view']);
      for (const [path, body] of [
        [`/roles/${r.id}/confirm-channel`, { channel: 'WEB', version: r.version }],
        [`/roles/${r.id}/deactivate`, { version: r.version }],
        [`/roles/${r.id}/activate`, { version: r.version }],
      ] as const) {
        expect((await post(admin, path, body)).status).toBe(400);
      }
      expect((await patch(admin, `/roles/${r.id}`, { name: 'x', version: r.version })).status).toBe(400);
      for (const [path, body] of [
        [`/roles/${r.id}/confirm-channel`, { channel: 'WEB', reason: 'x', version: r.version + 5 }],
        [`/roles/${r.id}/deactivate`, { reason: 'x', version: r.version + 5 }],
      ] as const) {
        const res = await post(admin, path, body);
        expect([path, res.status, res.body.error.details?.reason]).toEqual([path, 409, 'VERSION_CONFLICT']);
      }
      const stale = await del(admin, r.id, { reason: 'x', version: r.version + 5 });
      expect([stale.status, stale.body.error.details.reason]).toEqual([409, 'VERSION_CONFLICT']);
    });

    it('system roles cannot be deleted (409 SYSTEM_ROLE)', async () => {
      const sys = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'MANAGER' } });
      const r = await del(admin, sys.id, { reason: 'x', version: sys.version });
      expect([r.status, r.body.error.details.reason]).toEqual([409, 'SYSTEM_ROLE']);
    });

    it('every role write bumps authz_version + config_version and audits with the reason', async () => {
      const before = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
      const r = await create(admin, ['employee.record.view']);
      await confirm(admin, r);
      const after = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
      expect(after.authzVersion).toBe(before.authzVersion + 2);
      expect(after.configVersion).toBeGreaterThanOrEqual(before.configVersion + 2);
      const audits = await h.owner.auditLog.findMany({ where: { tenantId: T.tenantId, entityId: r.id } });
      expect(audits.map((a) => a.action).sort()).toEqual(['role.channel_confirmed', 'role.created']);
      expect(audits.every((a) => a.reason === 'gap')).toBe(true);
    });
  });

  describe('channel recalculation on a module change (review M8) — round trip', () => {
    it('off → RECONFIRMATION_REQUIRED (mobile closed); back on → ACTIVE (mobile open again); pending role → DRAFT and back', async () => {
      const T = await seedTestTenant(h, 'GMC');
      const sa = await platformLogin(h);
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const vis = await confirm(admin, await create(admin, ['employee.record.view', 'visit.record.create']));
      const tasksOnly = await create(admin, ['task.record.execute']);
      expect(tasksOnly.status).toBe('PENDING_CHANNEL_CONFIRMATION');
      // the field user holds the BOTH role only
      expect((await setRoles(admin, T.userId, [vis.id])).status).toBe(200);
      const overrides = (featureKey: string, o: object) =>
        http()
          .put(`${api}/platform/tenants/${T.tenantId}/entitlements/overrides`)
          .set(sa.headers)
          .send({ overrides: [{ featureKey, ...o }], force: true, remediationPlan: 'Pause the module', reason: 'gap' })
          .expect(200);
      const otp = async () => {
        await http().post(`${api}/auth/otp/request`).set(ANDROID()).send({ orgCode: T.code, mobile: '9876543210' });
        return http()
          .post(`${api}/auth/otp/verify`)
          .set(ANDROID())
          .send({ orgCode: T.code, mobile: '9876543210', otp: '123456' });
      };

      await overrides('visits', { enabled: false });
      await overrides('tasks', { enabled: false });
      expect(await role(admin, vis.id)).toMatchObject({ status: 'RECONFIRMATION_REQUIRED', calculatedChannel: 'WEB' });
      expect(await role(admin, tasksOnly.id)).toMatchObject({ status: 'DRAFT', calculatedChannel: 'NONE' });
      expect((await otp()).status).toBe(403);

      await overrides('visits', { remove: true });
      await overrides('tasks', { remove: true });
      expect(await role(admin, vis.id)).toMatchObject({
        status: 'ACTIVE',
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      });
      expect(await role(admin, tasksOnly.id)).toMatchObject({
        status: 'PENDING_CHANNEL_CONFIRMATION',
        calculatedChannel: 'MOBILE',
      });
      expect((await otp()).status).toBe(200);
      const hist = (await get(admin, `/roles/${vis.id}/history`).expect(200)).body.data as {
        action: string;
        actorUserId: string | null;
      }[];
      const recalcs = hist.filter((x) => x.action === 'channel_recalculated');
      expect(recalcs.length).toBe(2);
      expect(recalcs.every((x) => x.actorUserId === null)).toBe(true);
    });

    it('a limit-only entitlement change does not touch role channels', async () => {
      const T = await seedTestTenant(h, 'GML');
      const sa = await platformLogin(h);
      const before = await h.owner.roleVersion.count({ where: { tenantId: T.tenantId } });
      await http()
        .put(`${api}/platform/tenants/${T.tenantId}/entitlements/overrides`)
        .set(sa.headers)
        .send({ overrides: [{ featureKey: 'max_users', limitValue: 500 }], reason: 'gap' })
        .expect(200);
      expect(await h.owner.roleVersion.count({ where: { tenantId: T.tenantId } })).toBe(before);
    });
  });

  describe('multi-role policy merge through the API (§6)', () => {
    it('highest policy_priority wins per path; a tie goes to the lower role key; sources name the role', async () => {
      const T = await seedTestTenant(h, 'GPM');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const a = await confirm(
        admin,
        await create(admin, ['portal.mobile.access', 'att.record.mark'], 'OWN', { key: 'A_LOW_KEY' }),
      );
      const b = await confirm(admin, await create(admin, ['visit.record.create'], 'OWN', { key: 'B_HIGH_KEY' }));
      expect((await setRoles(admin, T.userId, [a.id, b.id])).status).toBe(200);
      const override = (id: string, policy: object) =>
        put(admin, `/roles/${id}/policy-overrides`, { policy, reason: 'gap', version: 0 }).expect(200);
      await override(a.id, { visit: { radiusM: 111 }, gps: { periodicMinutes: 11 } });
      await override(b.id, { visit: { radiusM: 222 } });
      const eff = async () =>
        (await get(admin, `/users/${T.userId}/effective-policy`).expect(200)).body.data as {
          effective: { visit: { radiusM: number }; gps: { periodicMinutes: number } };
          sources: Record<string, string>;
        };
      // equal priority (0) → lower key A wins
      let e = await eff();
      expect([e.effective.visit.radiusM, e.sources['visit.radiusM']]).toEqual([111, 'ROLE:A_LOW_KEY']);
      // B gets a higher priority → B wins visit.radiusM; A still supplies the path B does not set
      const bNow = await role(admin, b.id);
      await patch(admin, `/roles/${b.id}`, { policyPriority: 10, reason: 'x', version: bNow.version }).expect(200);
      e = await eff();
      expect([e.effective.visit.radiusM, e.sources['visit.radiusM']]).toEqual([222, 'ROLE:B_HIGH_KEY']);
      expect([e.effective.gps.periodicMinutes, e.sources['gps.periodicMinutes']]).toEqual([11, 'ROLE:A_LOW_KEY']);
      // the employee override wins over every role
      await put(admin, `/users/${T.userId}/policy-overrides`, {
        policy: { visit: { radiusM: 333 } },
        reason: 'gap',
        version: 0,
      }).expect(200);
      e = await eff();
      expect([e.effective.visit.radiusM, e.sources['visit.radiusM']]).toEqual([333, 'USER']);
      // the mobile bootstrap carries the same effective policy (and the derived flat key)
      await h.owner.user.update({
        where: { id: T.userId },
        data: {
          locationDisclosureAcceptedAt: new Date(),
          locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
        },
      });
      const s = await login(h, T.code);
      const boot = (await http().get(`${api}/mobile/bootstrap`).set(s.headers).expect(200)).body.data;
      expect(boot.policy.visit.radiusM).toBe(333);
      expect(boot.policies.visitRadiusMeters).toBe(333);
    });

    it('an INACTIVE role no longer contributes its override', async () => {
      const T = await seedTestTenant(h, 'GPI');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const a = await confirm(admin, await create(admin, ['att.record.mark']));
      const field = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'FIELD_EMPLOYEE' } });
      expect((await setRoles(admin, T.userId, [a.id, field.id])).status).toBe(200);
      await put(admin, `/roles/${a.id}/policy-overrides`, {
        policy: { visit: { radiusM: 77 } },
        reason: 'gap',
        version: 0,
      }).expect(200);
      const src = async () =>
        (
          (await get(admin, `/users/${T.userId}/effective-policy`).expect(200)).body.data as {
            sources: Record<string, string>;
          }
        ).sources['visit.radiusM'];
      expect(await src()).toBe(`ROLE:${a.key}`);
      const cur = await role(admin, a.id);
      await post(admin, `/roles/${a.id}/deactivate`, {
        reason: 'x',
        version: cur.version,
        reassignToRoleId: field.id,
      }).expect(200);
      expect(await src()).not.toBe(`ROLE:${a.key}`);
    });
  });

  describe('data scope on every scoped sync dataset (§5, §11)', () => {
    /** admin (ORG), manager (REPORTING_SUBTREE) → field; an outsider WITH a customer + visit outside the team. */
    async function setup(prefix: string) {
      const T = await seedTestTenant(h, prefix);
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const created = await http()
        .post(`${api}/admin/users`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ employeeCode: 'OUT-9', name: 'Outsider', mobile: '9822222299', roleKeys: ['FIELD_EMPLOYEE'] })
        .expect(200);
      const outsiderId = created.body.data.id as string;
      await h.owner.user.update({
        where: { id: outsiderId },
        data: {
          locationDisclosureAcceptedAt: new Date(),
          locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
        },
      });
      // move one seeded customer + its visit to the outsider
      const custId = T.customerIds[T.customerIds.length - 1]!;
      await h.owner.customer.update({ where: { id: custId }, data: { assignedUserId: outsiderId } });
      const visitId = T.visitIds[0]!;
      await h.owner.visit.update({ where: { id: visitId }, data: { userId: outsiderId } });
      return { T, admin, outsiderId, custId, visitId };
    }
    type Pull = {
      changes: { id: string; record?: { userId?: string } }[];
      nextCursor: string;
      resetRequired: boolean;
      hasMore: boolean;
    };
    const pullAll = async (s: S, dataset: string, cursor?: string) => {
      const ids: string[] = [];
      let c = cursor;
      let first: Pull | null = null;
      for (let i = 0; i < 20; i++) {
        const r = (
          await http()
            .get(`${api}/mobile/sync/pull`)
            .query({ dataset, ...(c ? { cursor: c } : {}) })
            .set(s.headers)
            .expect(200)
        ).body.data as Pull;
        first ??= r;
        if (r.resetRequired) return { ids, reset: true, cursor: r.nextCursor };
        ids.push(...r.changes.map((x) => x.id));
        c = r.nextCursor;
        if (!r.hasMore) break;
      }
      return { ids, reset: false, cursor: c! };
    };

    it('customers and visits: field user = own, manager = team (never the outsider), outsider = own', async () => {
      const { T, custId, visitId } = await setup('GSC');
      const field = await login(h, T.code);
      const mgr = await login(h, T.code, '9876543211');
      const out = await login(h, T.code, '9822222299');
      const own = T.customerIds.filter((c) => c !== custId).sort();
      expect((await pullAll(field, 'customers')).ids.sort()).toEqual(own);
      expect((await pullAll(mgr, 'customers')).ids.sort()).toEqual(own);
      expect((await pullAll(out, 'customers')).ids).toEqual([custId]);
      const ownVisits = T.visitIds.filter((v) => v !== visitId).sort();
      expect((await pullAll(field, 'visits')).ids.sort()).toEqual(ownVisits);
      expect((await pullAll(mgr, 'visits')).ids.sort()).toEqual(ownVisits);
      expect((await pullAll(out, 'visits')).ids).toEqual([visitId]);
    });

    it('a role data-scope change answers resetRequired once; the new scope then pulls the whole organization', async () => {
      const { T, admin, custId } = await setup('GSR');
      const mgr = await login(h, T.code, '9876543211');
      const first = await pullAll(mgr, 'customers');
      expect(first.ids).not.toContain(custId);
      const m = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'MANAGER' } });
      await patch(admin, `/roles/${m.id}`, { dataScope: 'ORG', reason: 'regional', version: m.version }).expect(200);
      const again = await pullAll(mgr, 'customers', first.cursor);
      expect(again.reset).toBe(true);
      expect((await pullAll(mgr, 'customers')).ids.sort()).toEqual([...T.customerIds].sort());
    });

    it('moving a user WITHOUT records does not reset the manager cursor; moving one WITH records does', async () => {
      const { T, admin, outsiderId } = await setup('GSV');
      const created = await http()
        .post(`${api}/admin/users`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ employeeCode: 'NEW-1', name: 'New hire', mobile: '9822222298', roleKeys: ['FIELD_EMPLOYEE'] })
        .expect(200);
      const mgr = await login(h, T.code, '9876543211');
      const first = await pullAll(mgr, 'customers');
      const v1 = await userVersion(admin, created.body.data.id as string);
      await patch(admin, `/users/${created.body.data.id as string}`, {
        reportsToUserId: T.managerId,
        reason: 'joined',
        version: v1,
      }).expect(200);
      const same = await pullAll(mgr, 'customers', first.cursor);
      expect(same.reset).toBe(false);
      const v2 = await userVersion(admin, outsiderId);
      await patch(admin, `/users/${outsiderId}`, {
        reportsToUserId: T.managerId,
        reason: 'joined',
        version: v2,
      }).expect(200);
      expect((await pullAll(mgr, 'customers', same.cursor)).reset).toBe(true);
    });
  });

  describe('sync permissions end to end (§11)', () => {
    it('pull: each business dataset needs its any-of set; field keys (MOBILE only) open all three', async () => {
      const T = await seedTestTenant(h, 'GSP');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const field = await login(h, T.code);
      for (const ds of ['customers', 'visits', 'attendance', 'masters', 'terminology']) {
        await http().get(`${api}/mobile/sync/pull`).query({ dataset: ds }).set(field.headers).expect(200);
      }
      const att = await confirm(admin, await create(admin, ['portal.mobile.access', 'att.record.mark']));
      expect((await setRoles(admin, T.userId, [att.id])).status).toBe(200);
      for (const [ds, perm] of [
        ['customers', 'customer.record.view'],
        ['visits', 'visit.record.view'],
      ] as const) {
        const r = await http().get(`${api}/mobile/sync/pull`).query({ dataset: ds }).set(field.headers);
        expect([ds, r.status, r.body.error?.code, r.body.error?.details?.permission]).toEqual([
          ds,
          403,
          'FORBIDDEN',
          perm,
        ]);
      }
      // a role without portal.mobile.access cannot use any /mobile/sync route (masters included)
      const noPortal = await confirm(admin, await create(admin, ['att.record.mark']));
      expect((await setRoles(admin, T.userId, [noPortal.id])).status).toBe(200);
      const m = await http().get(`${api}/mobile/sync/pull`).query({ dataset: 'masters' }).set(field.headers);
      expect([m.status, m.body.error.details.permission]).toEqual([403, 'portal.mobile.access']);
    });

    it('push: blocked op is released unchanged after the Org Admin gives the permission back (authz cache bumped)', async () => {
      const T = await seedTestTenant(h, 'GSB');
      const admin = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
      const att = await confirm(admin, await create(admin, ['portal.mobile.access', 'att.record.mark']));
      expect((await setRoles(admin, T.userId, [att.id])).status).toBe(200);
      const s = await login(h, T.code);
      const op = syncOp({ entity: 'customer', op: 'CREATE', payload: { name: 'Held shop', category: 'A' } });
      const push = async () =>
        (
          await http()
            .post(`${api}/mobile/sync/push`)
            .set(s.headers)
            .send({ operations: [op] })
            .expect(200)
        ).body.data.results[0] as { status: string; error?: { details?: { permission?: string } } };
      const blocked = await push();
      expect(blocked).toMatchObject({
        status: 'BLOCKED_BY_POLICY',
        error: { details: { permission: 'customer.field.create' } },
      });
      expect(await h.owner.customer.count({ where: { id: op.entityId } })).toBe(0);
      const cur = await role(admin, att.id);
      await patch(admin, `/roles/${att.id}`, {
        permissionKeys: ['portal.mobile.access', 'att.record.mark', 'customer.field.create'],
        reason: 'field adds outlets',
        version: cur.version,
      }).expect(200);
      expect((await push()).status).toBe('ACCEPTED');
      expect((await push()).status).toBe('DUPLICATE_ALREADY_PROCESSED');
      expect(await h.owner.customer.count({ where: { id: op.entityId } })).toBe(1);
    });
  });
});
