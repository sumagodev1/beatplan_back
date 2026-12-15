/**
 * Phase 3 test-engineer — configuration rollback round trip against real PostgreSQL.
 * Every captured configuration table (branding, policies, terminology, master lists, master values, workflow
 * publication, roles) is changed in every way (edit, soft-delete, add); then v2 → rollback to v1 → forward to v2 →
 * back to v1 again. After each step the live configuration equals the snapshot, and business / commercial data
 * (users, role assignments, customers, subscription, overrides, quotas, add-ons, payments, grants, domains,
 * entitlement version) is byte-for-byte untouched.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';
import { type ConfigSnapshotData } from '../../src/tenants/tenant-config.service.js';
import {
  createHarness,
  describeDb,
  type Harness,
  platformLogin,
  webOtpLogin,
  wizardPayload,
} from '../support/harness.js';

const api = '/api/v1';
type SA = Awaited<ReturnType<typeof platformLogin>>;

/** Live view of a configuration (soft-deleted rows and unpublished workflow versions are not "live"). */
function normalize(d: ConfigSnapshotData) {
  const sortObj = <T>(entries: [string, T][]) => Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
  return {
    branding: d.tenant.branding,
    policies: d.tenant.policies,
    terminology: sortObj(d.terminology.filter((t) => !t.deletedAt).map((t) => [t.key, t.labels])),
    masterLists: sortObj(d.masterLists.filter((l) => !l.deletedAt).map((l) => [l.key, l.labels])),
    masterValues: sortObj(
      d.masterValues
        .filter((v) => !v.deletedAt)
        .map((v) => [`${v.listId}:${v.code}`, { labels: v.labels, sortOrder: v.sortOrder, active: v.active }]),
    ),
    workflows: d.workflows
      .filter((w) => w.isPublished)
      .map((w) => `${w.key}@${w.version}`)
      .sort(),
    // Review fix (F9 / C-L3): roles are soft-deleted by a rollback → only LIVE roles are part of the configuration.
    roles: sortObj(
      d.roles
        .filter((r) => !r.deletedAt)
        .map((r) => [
          r.key,
          {
            name: r.name,
            dataScope: r.dataScope,
            status: r.status,
            confirmedChannel: r.confirmedChannel,
            permissionKeys: [...r.permissionKeys].sort(),
          },
        ]),
    ),
  };
}

describeDb('Phase 3 edges — configuration rollback round trip', () => {
  let h: Harness;
  let sa: SA;
  let app: PrismaClient;

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
    app = createPrismaClient(h.appUrl);
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  const post = (path: string, body: object) => h.http().post(`${api}/platform${path}`).set(sa.headers).send(body);
  const snapshotData = async (tenantId: string, v: number) =>
    (await h.owner.tenantConfigSnapshot.findFirstOrThrow({ where: { tenantId, configVersion: v } }))
      .snapshotData as unknown as ConfigSnapshotData;
  /** Current configuration, read the same way the snapshot is captured. */
  const live = async (tenantId: string): Promise<ConfigSnapshotData> => {
    const w = { where: { tenantId } };
    const [tenant, terminology, lists, values, workflows, roles] = await Promise.all([
      h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } }),
      h.owner.tenantTerminology.findMany(w),
      h.owner.masterList.findMany(w),
      h.owner.masterValue.findMany(w),
      h.owner.workflowDefinition.findMany(w),
      h.owner.role.findMany(w),
    ]);
    const iso = (x: Date | null) => (x ? x.toISOString() : null);
    return {
      schema: 1,
      tenant: { branding: tenant.branding, policies: tenant.policyDefaults },
      terminology: terminology.map((t) => ({ id: t.id, key: t.key, labels: t.labels, deletedAt: iso(t.deletedAt) })),
      masterLists: lists.map((l) => ({
        id: l.id,
        key: l.key,
        labels: l.labels,
        isSystem: l.isSystem,
        deletedAt: iso(l.deletedAt),
      })),
      masterValues: values.map((v) => ({
        id: v.id,
        listId: v.listId,
        code: v.code,
        labels: v.labels,
        sortOrder: v.sortOrder,
        active: v.active,
        deletedAt: iso(v.deletedAt),
      })),
      workflows: workflows.map((x) => ({
        id: x.id,
        key: x.key,
        version: x.version,
        isPublished: x.isPublished,
        definition: x.definition,
      })),
      roles: roles.map((r) => ({
        id: r.id,
        key: r.key,
        name: r.name,
        permissionKeys: r.permissionKeys,
        dataScope: r.dataScope,
        status: r.status,
        confirmedChannel: r.confirmedChannel,
        isSystem: r.isSystem,
        deletedAt: iso(r.deletedAt),
      })),
    };
  };
  /** Business + commercial data that a rollback must never touch. */
  const business = async (tenantId: string) => {
    const w = { where: { tenantId } };
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const ord = { orderBy: { id: 'asc' as const } };
    return JSON.stringify({
      tenant: {
        status: t.status,
        entitlementVersion: t.entitlementVersion,
        maxHierarchyLevels: t.maxHierarchyLevels,
        code: t.code,
        name: t.name,
      },
      users: await h.owner.user.findMany({ ...w, ...ord }),
      userRoles: await h.owner.userRole.findMany({ ...w, ...ord }),
      levels: await h.owner.interimUserLevel.findMany({ ...w, ...ord }),
      customers: await h.owner.customer.findMany({ ...w, ...ord }),
      subscriptions: await h.owner.tenantSubscription.findMany({ ...w, ...ord }),
      overrides: await h.owner.tenantEntitlementOverride.findMany({ ...w, ...ord }),
      quotas: await h.owner.tenantHierarchyQuota.findMany({ ...w, ...ord }),
      addons: await h.owner.tenantSubscriptionAddon.findMany({ ...w, ...ord }),
      payments: await h.owner.subscriptionPayment.findMany({ ...w, ...ord }),
      grants: await h.owner.supportAccessGrant.findMany({ ...w, ...ord }),
      domains: await h.owner.tenantDomain.findMany({ ...w, ...ord }),
      sessions: await h.owner.session.count({ where: { tenantId, revokedAt: null } }),
    });
  };

  it('v1 → change everything → v2 → rollback v1 → forward v2 → rollback v1: every table matches, business data untouched', async () => {
    const body = wizardPayload({ subscription: { planKey: 'ENTERPRISE' } });
    const created = await post('/tenants', body).expect(200);
    const id = created.body.data.tenant.id as string;
    const code = body.company.code;

    // Business / commercial data.
    // (written directly: /admin/users on an unlimited ENTERPRISE plan hits the `?? 0` bug, see billing edges)
    await webOtpLogin(h, code, '9000000001'); // a live session that must survive the rollback
    const holder = await h.owner.user.create({
      data: { tenantId: id, employeeCode: 'RB-1', name: 'Rollback user', mobile: '9111111111' },
    });
    const fe = await h.owner.role.findFirstOrThrow({ where: { tenantId: id, key: 'FIELD_EMPLOYEE' } });
    await h.owner.userRole.create({ data: { tenantId: id, userId: holder.id, roleId: fe.id } });
    await h.owner.customer.create({
      data: { id: randomUUID(), tenantId: id, name: 'Kept customer', category: 'A', assignedUserId: holder.id },
    });
    await post(`/tenants/${id}/subscription/addons`, { addonKey: 'GPS_TRACKING', reason: 'Add-on' }).expect(200);
    await post(`/tenants/${id}/payments`, { amount: '5', paidOn: '2026-12-01', method: 'CASH', reason: 'Paid' }).expect(
      200,
    );
    await post(`/tenants/${id}/domains`, {
      domain: `rb-${randomUUID().slice(0, 6)}.example.com`,
      reason: 'Domain',
    }).expect(200);
    await post(`/tenants/${id}/support-access`, { reason: 'Rollback test grant' }).expect(200);

    const v1Data = await snapshotData(id, 1);
    expect(normalize(await live(id))).toEqual(normalize(v1Data));

    // ── change every captured table ──
    await h.owner.tenant.update({
      where: { id },
      data: { policyDefaults: { ...(v1Data.tenant.policies as object), visitRadiusMeters: 999, edge: { x: 1 } } },
    });
    const terms = await h.owner.tenantTerminology.findMany({
      where: { tenantId: id, deletedAt: null },
      orderBy: { key: 'asc' },
    });
    expect(terms.length).toBeGreaterThanOrEqual(2);
    await h.owner.tenantTerminology.update({ where: { id: terms[0]!.id }, data: { labels: { en: 'Edited term' } } });
    await h.owner.tenantTerminology.update({ where: { id: terms[1]!.id }, data: { deletedAt: new Date() } });
    await h.owner.tenantTerminology.create({
      data: { tenantId: id, key: 'edge_new_term', labels: { en: 'New term' } },
    });

    const lists = await h.owner.masterList.findMany({
      where: { tenantId: id, deletedAt: null },
      orderBy: { key: 'asc' },
    });
    expect(lists.length).toBeGreaterThanOrEqual(1);
    await h.owner.masterList.update({ where: { id: lists[0]!.id }, data: { labels: { en: 'Edited list' } } });
    const newList = await h.owner.masterList.create({
      data: { tenantId: id, key: 'edge_new_list', labels: { en: 'New list' } },
    });
    await h.owner.masterValue.create({
      data: { tenantId: id, listId: newList.id, code: 'IN_NEW_LIST', labels: { en: 'x' } },
    });

    const values = await h.owner.masterValue.findMany({
      where: { tenantId: id, deletedAt: null },
      orderBy: { code: 'asc' },
    });
    expect(values.length).toBeGreaterThanOrEqual(4);
    await h.owner.masterValue.update({
      where: { id: values[0]!.id },
      data: { labels: { en: 'Edited value' }, sortOrder: 77 },
    });
    await h.owner.masterValue.update({ where: { id: values[1]!.id }, data: { active: false } });
    await h.owner.masterValue.update({ where: { id: values[2]!.id }, data: { deletedAt: new Date(), active: false } });
    await h.owner.masterValue.create({
      data: { tenantId: id, listId: values[3]!.listId, code: 'EDGE_ADDED', labels: { en: 'Added' } },
    });

    const wf = await h.owner.workflowDefinition.findFirst({ where: { tenantId: id, isPublished: true } });
    if (wf) {
      await h.owner.workflowDefinition.update({ where: { id: wf.id }, data: { isPublished: false } });
      await h.owner.workflowDefinition.create({
        data: {
          tenantId: id,
          key: wf.key,
          version: wf.version + 1,
          isPublished: true,
          definition: wf.definition as object,
        },
      });
    }
    await h.owner.workflowDefinition.create({
      data: {
        tenantId: id,
        key: 'edge_flow',
        version: 1,
        isPublished: true,
        definition: { states: [], transitions: [] },
      },
    });

    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: id, key: 'FIELD_EMPLOYEE' } });
    await h.owner.role.update({
      where: { id: role.id },
      data: { name: 'Renamed role', dataScope: 'ORG', permissionKeys: [...role.permissionKeys, 'edge.extra'] },
    });
    await h.owner.role.create({
      data: { tenantId: id, key: 'EDGE_NO_HOLDERS', name: 'Unused', permissionKeys: ['a.b'] },
    });
    const held = await h.owner.role.create({
      data: { tenantId: id, key: 'EDGE_HELD', name: 'Held', permissionKeys: ['c.d'] },
    });
    await h.owner.userRole.create({ data: { tenantId: id, userId: holder.id, roleId: held.id } });

    // v2 = everything above + branding (the API bump captures the new state).
    await h
      .http()
      .put(`${api}/platform/tenants/${id}/branding`)
      .set(sa.headers)
      .send({ primaryColor: '#202020', secondaryColor: '#404040', appName: 'Edge App', reason: 'Rebrand' })
      .expect(200);
    const v2Data = await snapshotData(id, 2);
    expect(normalize(v2Data)).toEqual(normalize(await live(id)));
    expect(normalize(v2Data)).not.toEqual(normalize(v1Data));

    const biz = await business(id);
    const term0Before = await h.owner.tenantTerminology.findUniqueOrThrow({ where: { id: terms[0]!.id } });

    // ── rollback to v1 ──
    // D6: this rollback changes role permissions / channel → it must be confirmed explicitly.
    const unconfirmed = await post(`/tenants/${id}/config-versions/1/rollback`, { reason: 'Undo everything' }).expect(
      409,
    );
    expect(unconfirmed.body.error.details.reason).toBe('SECURITY_CHANGES_REQUIRE_CONFIRMATION');
    const rb = await post(`/tenants/${id}/config-versions/1/rollback`, {
      reason: 'Undo everything',
      confirmSecurityChanges: true,
    }).expect(200);
    expect(rb.body.data).toMatchObject({ restoredFromVersion: 1, configVersion: 3 });
    expect(rb.body.data.warnings).toEqual([expect.stringContaining('EDGE_HELD')]);
    const afterRb = normalize(await live(id));
    const expectedV1 = normalize(v1Data);
    // The held role is kept (warning); everything else equals v1 exactly.
    expect(Object.keys(afterRb.roles).sort()).toEqual([...Object.keys(expectedV1.roles), 'EDGE_HELD'].sort());
    expect({ ...afterRb, roles: { ...afterRb.roles, EDGE_HELD: undefined } }).toEqual({
      ...expectedV1,
      roles: { ...expectedV1.roles, EDGE_HELD: undefined },
    });
    expect(await business(id)).toBe(biz);
    // Rows created after v1 are soft-deleted / unpublished (never hard-deleted), except the unused role.
    expect((await h.owner.masterList.findUniqueOrThrow({ where: { id: newList.id } })).deletedAt).not.toBeNull();
    // Review fix: the unused role is soft-deleted (no LIVE row), never hard-deleted.
    expect(
      await h.owner.role.findFirst({ where: { tenantId: id, key: 'EDGE_NO_HOLDERS', deletedAt: null } }),
    ).toBeNull();
    // Mobile delta sync: changed rows have a new version and updated_at.
    const term0After = await h.owner.tenantTerminology.findUniqueOrThrow({ where: { id: terms[0]!.id } });
    expect(term0After.version).toBe(term0Before.version + 1);
    expect(term0After.updatedAt.getTime()).toBeGreaterThan(term0Before.updatedAt.getTime());
    // The rollback itself is a new snapshot equal to the restored state.
    expect(normalize(await snapshotData(id, 3))).toEqual(afterRb);

    // ── roll forward to v2 ──
    const fwd = await post(`/tenants/${id}/config-versions/2/rollback`, {
      reason: 'Redo everything',
      confirmSecurityChanges: true,
    }).expect(200);
    expect(fwd.body.data).toMatchObject({ restoredFromVersion: 2, configVersion: 4, warnings: [] });
    expect(normalize(await live(id))).toEqual(normalize(v2Data));
    expect(await business(id)).toBe(biz);
    const recreated = await h.owner.role.findFirstOrThrow({ where: { tenantId: id, key: 'EDGE_NO_HOLDERS' } });
    expect(v2Data.roles.find((r) => r.key === 'EDGE_NO_HOLDERS')?.id).toBe(recreated.id); // same id → references stay valid

    // ── and back to v1 once more (round trip is repeatable) ──
    const rb2 = await post(`/tenants/${id}/config-versions/1/rollback`, {
      reason: 'Undo again',
      confirmSecurityChanges: true,
    }).expect(200);
    expect(rb2.body.data.configVersion).toBe(5);
    expect(normalize(await live(id))).toEqual(afterRb);
    expect(await business(id)).toBe(biz);

    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id } });
    expect(t.configVersion).toBe(5);
    const history = await h.owner.tenantConfigSnapshot.findMany({
      where: { tenantId: id },
      orderBy: { configVersion: 'asc' },
    });
    expect(history.map((x) => x.changeType)).toEqual(
      ['onboarding', 'branding', 'rollback', 'rollback', 'rollback'].slice(0, history.length),
    );
  });

  /**
   * BUG: rollback hard-deletes roles created after the target version (when nobody holds them). If an Org Admin later
   * re-creates a role with the same key (new id) and assigns it, rolling forward to the version that had the old role
   * tries to INSERT the old id with the same key → unique (tenant_id, key) violation → 409 DUPLICATE and the whole
   * rollback is impossible. Expected: the rollback succeeds, keeps the held role and reports a warning.
   */
  it('roll forward when a role key was re-created (new id, held by a user) succeeds with a warning', async () => {
    const id = (await post('/tenants', wizardPayload()).expect(200)).body.data.tenant.id as string;
    const brand = (c: string) =>
      h
        .http()
        .put(`${api}/platform/tenants/${id}/branding`)
        .set(sa.headers)
        .send({ primaryColor: c, reason: 'Bump' })
        .expect(200);
    await h.owner.role.create({ data: { tenantId: id, key: 'EDGE_K', name: 'K v1', permissionKeys: ['a.b'] } });
    await brand('#111111'); // v2 has EDGE_K (old id)
    await post(`/tenants/${id}/config-versions/1/rollback`, {
      reason: 'Remove K',
      confirmSecurityChanges: true,
    }).expect(200); // v3: K deleted
    const again = await h.owner.role.create({
      data: { tenantId: id, key: 'EDGE_K', name: 'K again', permissionKeys: ['x.y'] },
    });
    const user = await h.owner.user.create({
      data: { tenantId: id, employeeCode: 'K-1', name: 'K holder', mobile: '9122222222' },
    });
    await h.owner.userRole.create({ data: { tenantId: id, userId: user.id, roleId: again.id } });
    await brand('#222222'); // v4
    const r = await post(`/tenants/${id}/config-versions/2/rollback`, {
      reason: 'Back to v2',
      confirmSecurityChanges: true,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.warnings.join(' ')).toContain('EDGE_K');
    expect(await h.owner.userRole.count({ where: { tenantId: id, roleId: again.id } })).toBe(1);
  });
});
