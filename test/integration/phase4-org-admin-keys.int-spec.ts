/**
 * Phase 4 fix round 2 — UI review H1: the Organization Admin system role holds the view / approval keys behind every
 * organization-portal screen (seed + data migration 20261215170000 for existing organizations).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { inject } from 'vitest';
import { ROLE_TEMPLATES } from '../../prisma/seed-rbac.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

const api = '/api/v1';
type Item = { key: string; children: Item[] };
const keys = (items: Item[]): string[] => items.flatMap((i) => [i.key, ...keys(i.children)]);
// The keys migration 20261215170000 adds (audit.log.export came later, migration 20261216100000;
// org.hierarchy.backdate in Phase 5, migration 20261217100000; Phase 6 keys, migration 20261220100000).
const LATER_KEYS = new Set([
  'audit.log.export',
  'org.hierarchy.backdate',
  'masters.list.view',
  'masters.list.manage',
  'terminology.term.manage',
  'org.custom_field.manage',
  'form.submission.view',
  'form.submission.create',
  'approval.request.bulk_act',
  // Phase 7 (migration 20261227100000)
  'org.calendar.view',
  'employee.record.transfer',
  'team.record.view',
  'team.record.manage',
  'customer.record.import',
  'customer.record.reassign',
  'customer.record.deactivate',
  'customer.duplicate.review',
  'territory.boundary.manage',
  'geofence.record.view',
  'geofence.record.manage',
  'beat.record.view',
  'beat.record.manage',
  'beat.assignment.manage',
  // Phase 7 audit close-out (migration 20270102100000)
  'org.module.manage',
  'customer.note.create',
  // Phase 8 (migration 20270105100000)
  ...ROLE_TEMPLATES.find((t) => t.key === 'ORG_ADMIN')!.permissionKeys.filter((k) =>
    /^(plan|target|exception|replan|issue|period)\./.test(k),
  ),
  // Phase 9 (migration 20270116200000)
  'leave.balance.manage',
  // Phase 9 audit P9-B3 (migration 20270126100000)
  'task.record.escalate',
  // Phase 11 B1 (migration 20270207100000)
  'kpi.definition.manage',
  'dashboard.template.manage',
  'report.view.share',
  'report.data.view',
]);
const ORG_ADMIN_KEYS = ROLE_TEMPLATES.find((t) => t.key === 'ORG_ADMIN')!.permissionKeys.filter(
  (k) => !LATER_KEYS.has(k),
);
/** The Phase 4 (pre-H1) Org Admin keys, as existing organizations hold them. */
const OLD_KEYS = [
  'portal.org.access',
  'org.profile.view',
  'org.profile.manage',
  'org.policy.manage',
  'employee.record.view',
  'role.record.view',
  'role.record.manage',
  'territory.node.manage',
  'customer.record.verify',
  'audit.log.view',
];
const MIGRATION = path.resolve(
  import.meta.dirname,
  '../../prisma/migrations/20261215170000_phase4_org_admin_view_keys/migration.sql',
);

describeDb('Phase 4 fix round 2 — Org Admin view keys (UI review H1)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('new organization: Org Admin sees dashboard, field operations, customers, territories and approvals', async () => {
    const T = await seedTestTenant(h, 'OAK');
    const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const nav = keys(
      (await h.http().get(`${api}/me/navigation`).query({ surface: 'WEB_ORG' }).set(a.headers).expect(200)).body
        .data as Item[],
    );
    expect(nav).toEqual(
      expect.arrayContaining([
        'org-dash',
        'org-approvals',
        'org-beat',
        'org-attendance',
        'org-visits',
        'org-customers',
        'org-territories',
        'org-employees',
        'org-roles',
        'org-audit',
      ]),
    );
    const me = (await h.http().get(`${api}/auth/me`).set(a.headers).expect(200)).body.data;
    expect(me.permissions).toEqual(expect.arrayContaining(['dashboard.org.view', 'customer.record.view']));
    // every manage key comes with its view
    for (const [manage, view] of [
      ['territory.node.manage', 'territory.node.view'],
      ['customer.record.verify', 'customer.record.view'],
      ['approval.request.act', 'approval.inbox.view'],
      ['hierarchy.node.manage', 'hierarchy.node.view'],
    ] as const) {
      expect(ORG_ADMIN_KEYS).toContain(manage);
      expect(ORG_ADMIN_KEYS).toContain(view);
    }
  });

  it('migration: an existing ORG_ADMIN gets the keys (union), needs reconfirmation for Mobile, keeps Web', async () => {
    const T = await seedTestTenant(h, 'OAM');
    const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: T.tenantId, key: 'ORG_ADMIN' } });
    const custom = 'report.builder.use';
    await h.owner.role.update({
      where: { id: role.id },
      data: {
        permissionKeys: [...OLD_KEYS, custom],
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
        status: 'ACTIVE',
      },
    });
    const before = await h.owner.role.findUniqueOrThrow({ where: { id: role.id } });
    const tenantBefore = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
    // an untouched system role of another organization (already up to date) is not rewritten
    const U = await seedTestTenant(h, 'OAU');
    const current = await h.owner.role.findFirstOrThrow({ where: { tenantId: U.tenantId, key: 'ORG_ADMIN' } });
    // as of that migration the up-to-date role still held the Phase 4 bpl.plan.* keys (renamed in Phase 8)
    const other = await h.owner.role.update({
      where: { id: current.id },
      data: {
        permissionKeys: [
          ...current.permissionKeys,
          ...['bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign'].filter(
            (k) => !current.permissionKeys.includes(k),
          ),
        ],
      },
    });

    // the old migration also rewrites platform role templates / tenant templates; they are put back afterwards so the
    // re-run does not leak its (since renamed) keys into other specs
    const templates = await h.owner.tenantTemplate.findMany({ select: { id: true, bundle: true } });
    const roleTemplates = await h.owner.roleTemplate.findMany({ select: { key: true, permissionKeys: true } });
    const client = new pg.Client({ connectionString: inject('ownerUrl') });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(readFileSync(MIGRATION, 'utf8'));
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      await client.end();
      for (const t of templates)
        await h.owner.tenantTemplate.update({ where: { id: t.id }, data: { bundle: t.bundle as never } });
      for (const t of roleTemplates)
        await h.owner.roleTemplate.update({ where: { key: t.key }, data: { permissionKeys: t.permissionKeys } });
    }

    const after = await h.owner.role.findUniqueOrThrow({ where: { id: role.id } });
    expect(after.permissionKeys).toEqual(expect.arrayContaining([...ORG_ADMIN_KEYS, custom]));
    expect(after.permissionKeys.slice(0, OLD_KEYS.length)).toEqual(OLD_KEYS); // existing order kept
    expect(new Set(after.permissionKeys).size).toBe(after.permissionKeys.length);
    expect(after).toMatchObject({
      calculatedChannel: 'BOTH',
      confirmedChannel: 'WEB',
      status: 'RECONFIRMATION_REQUIRED',
      version: before.version + 1,
    });
    const hist = await h.owner.roleVersion.findMany({ where: { roleId: role.id, version: after.version } });
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ action: 'permissions_changed', actorUserId: null });
    const tenantAfter = await h.owner.tenant.findUniqueOrThrow({ where: { id: T.tenantId } });
    expect(tenantAfter.authzVersion).toBe(tenantBefore.authzVersion + 1);
    expect((await h.owner.role.findUniqueOrThrow({ where: { id: other.id } })).version).toBe(other.version);

    // Web works with the new keys at once; Mobile stays closed until the Org Admin reconfirms the channel.
    const a = await webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD);
    const me = (await h.http().get(`${api}/auth/me`).set(a.headers).expect(200)).body.data;
    expect(me.channels).toEqual(['WEB']);
    expect(me.permissions).toContain('dashboard.org.view');
  });
});
