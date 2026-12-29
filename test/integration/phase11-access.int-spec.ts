import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { PolicyService } from '../../src/policy/policy.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { decideProductive } from '../../src/visits/visit-execution.service.js';
import { visitPolicyOf } from '../../src/visits/visit-rules.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  syncOp,
  webLogin,
} from '../support/harness.js';

/**
 * Phase 11 module B1 (PHASE11_CONTRACT §8.1, §8.4, §8.6, §11.2 B1): permission keys, role templates, navigation, the
 * export row limit, the target shortfall policy fields, the productive rule option and the texts — on a fresh database
 * (= every migration) and on an upgraded one (migration 20270207100000_phase11_access run again on organizations made
 * to look like Phase 10 ones).
 */
const FILE = 'prisma/migrations/20270207100000_phase11_access/migration.sql';
const NOTICE_FILE = 'prisma/migrations/20270218100000_phase11_role_notice/migration.sql';
const NEW_KEYS = ['dashboard.template.manage', 'kpi.definition.manage', 'report.data.view', 'report.view.share'];
const api = '/api/v1';

/** The migration as statements (DO blocks whole), limited to the given organizations. */
function statements(orgs: string[]): string[] {
  let sql = readFileSync(FILE, 'utf8').replace(/^--.*$/gm, '');
  const all = 'CREATE TEMP TABLE "_p11_orgs" AS SELECT "id" FROM "tenants"';
  expect(sql).toContain(all);
  sql = sql.replace(all, `${all} WHERE ${orgs.length ? `"id" IN (${orgs.map((o) => `'${o}'`).join(', ')})` : 'false'}`);
  const out: string[] = [];
  for (const piece of sql.split(/(DO \$\$[\s\S]*?END \$\$;)/)) {
    if (piece.startsWith('DO $$')) out.push(piece);
    else out.push(...piece.split(/;\s*\n/));
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

type NavItem = { key: string; children?: NavItem[] };
const flat = (items: NavItem[]): string[] => items.flatMap((i) => [i.key, ...flat(i.children ?? [])]);

describeDb('Phase 11 B1 — access, limits, policy, productive rule, texts', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;

  const run = (orgs: string[]) =>
    h.owner.$transaction(
      async (tx) => {
        for (const st of statements(orgs)) await tx.$executeRawUnsafe(st);
      },
      { timeout: 120_000, maxWait: 30_000 },
    );
  const nav = async (s: { headers: Record<string, string> }, surface: string) =>
    flat(
      (await h.http().get(`${api}/me/navigation`).query({ surface }).set(s.headers).expect(200)).body.data as NavItem[],
    );

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P11A');
  });
  afterAll(async () => h?.close());

  it('fresh database: the four keys (channel, module, sensitive), role templates, Org Admin of a new organization', async () => {
    const rows = await h.owner.permissionCatalogue.findMany({
      where: { key: { in: NEW_KEYS } },
      orderBy: { key: 'asc' },
    });
    expect(rows.map((r) => [r.key, r.channel, r.moduleKey, r.sensitive, r.isActive])).toEqual([
      ['dashboard.template.manage', 'WEB', null, true, true],
      ['kpi.definition.manage', 'WEB', 'reports', true, true],
      ['report.data.view', 'WEB', 'reports', true, true],
      ['report.view.share', 'WEB', 'reports', false, true],
    ]);
    const tpl = new Map(
      (await h.owner.roleTemplate.findMany({ where: { key: { in: ['ORG_ADMIN', 'BUSINESS_HEAD', 'AUDITOR'] } } })).map(
        (t) => [t.key, t],
      ),
    );
    expect(tpl.get('ORG_ADMIN')!.permissionKeys).toEqual(expect.arrayContaining(NEW_KEYS));
    expect(NEW_KEYS.filter((k) => tpl.get('BUSINESS_HEAD')!.permissionKeys.includes(k))).toEqual(['report.view.share']);
    expect(NEW_KEYS.filter((k) => tpl.get('AUDITOR')!.permissionKeys.includes(k))).toEqual(['report.data.view']);
    // the Auditor stays on the Web channel and still cannot export (M.2 #6)
    expect(tpl.get('AUDITOR')!.calculatedChannel).toBe('WEB');
    expect(tpl.get('AUDITOR')!.permissionKeys).not.toContain('report.export.run');
    expect(tpl.get('BUSINESS_HEAD')!.calculatedChannel).toBe('BOTH');
    const adm = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'ORG_ADMIN' } });
    expect(adm.permissionKeys).toEqual(expect.arrayContaining(NEW_KEYS));
    // no other template holds a new key (Regional Manager / Manager see reports, a decision of the organization)
    const others = await h.owner.roleTemplate.findMany({
      where: { key: { notIn: ['ORG_ADMIN', 'BUSINESS_HEAD', 'AUDITOR'] } },
    });
    for (const t of others)
      expect(
        NEW_KEYS.filter((k) => t.permissionKeys.includes(k)),
        t.key,
      ).toEqual([]);
  });

  it('navigation: new items with their keys; org-reports opens with report.standard.view only', async () => {
    const items = await h.owner.navigationItem.findMany({
      where: {
        key: {
          in: [
            'org-reports',
            'org-exports',
            'org-calendar-view',
            'org-map',
            'org-dashboards',
            'org-kpis',
            'mgr-calendar',
            'mgr-map',
            'me-calendar',
            'my-figures',
            'team-figures',
            'calendar',
          ],
        },
      },
    });
    const by = new Map(items.map((i) => [`${i.surface}:${i.key}`, i]));
    expect(by.get('WEB_ORG:org-reports')!.permissionKeys).toEqual(['report.standard.view']);
    expect(by.get('WEB_ORG:org-exports')).toMatchObject({
      route: '/org/reports/exports',
      permissionKeys: ['report.export.run'],
    });
    expect(by.get('WEB_ORG:org-calendar-view')!.route).toBe('/org/calendar');
    expect(by.get('WEB_ORG:org-map')!.route).toBe('/org/map');
    expect(by.get('WEB_ORG:org-dashboards')).toMatchObject({
      route: '/org/settings/dashboards',
      permissionKeys: ['dashboard.template.manage'],
    });
    expect(by.get('WEB_ORG:org-kpis')).toMatchObject({
      route: '/org/settings/kpis',
      permissionKeys: ['kpi.definition.manage'],
    });
    expect(by.get('WEB_MANAGER:mgr-calendar')!.route).toBe('/mgr/calendar');
    expect(by.get('WEB_MANAGER:mgr-map')!.route).toBe('/mgr/map');
    expect(by.get('WEB_EMPLOYEE:me-calendar')).toMatchObject({ route: '/me/calendar', permissionKeys: [] });
    expect(by.get('MOBILE_DRAWER:my-figures')).toMatchObject({ route: 'my-figures', permissionKeys: [] });
    expect(by.get('MOBILE_DRAWER:team-figures')!.permissionKeys).toEqual(['dashboard.team.view', 'dashboard.org.view']);
    expect(by.get('MOBILE_DRAWER:calendar')).toMatchObject({ route: 'calendar', permissionKeys: [] });

    // served: the Org Admin sees the organization items; the field user's drawer has My figures + Calendar only
    const admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    expect(await nav(admin, 'WEB_ORG')).toEqual(
      expect.arrayContaining([
        'org-reports',
        'org-exports',
        'org-calendar-view',
        'org-map',
        'org-dashboards',
        'org-kpis',
      ]),
    );
    const field = await login(h, A.code);
    const drawer = await nav(field, 'MOBILE_DRAWER');
    expect(drawer).toEqual(expect.arrayContaining(['my-figures', 'calendar']));
    expect(drawer).not.toContain('team-figures');
    const mgr = await login(h, A.code, '9876543211');
    expect(await nav(mgr, 'MOBILE_DRAWER')).toContain('team-figures');
  });

  it('feature limit export_rows_per_month per plan (Enterprise unlimited)', async () => {
    const rows = await h.owner.planEntitlement.findMany({
      where: { featureKey: 'export_rows_per_month' },
      include: { plan: { select: { key: true } } },
    });
    const by = Object.fromEntries(rows.map((r) => [r.plan.key, r.limitValue]));
    expect(by).toMatchObject({ STARTER: 1_000_000, GROWTH: 10_000_000, PROFESSIONAL: 50_000_000, ENTERPRISE: null });
    expect(await h.owner.featureCatalogue.findUniqueOrThrow({ where: { key: 'export_rows_per_month' } })).toMatchObject(
      {
        kind: 'LIMIT',
        unit: 'rows',
      },
    );
  });

  it('policy: target shortfall fields; productive rule option; a new organization has OUTCOME_OR_FORM_OR_TASK', async () => {
    const f = new Map(
      (
        await h.owner.policyField.findMany({
          where: {
            path: {
              in: [
                'visit.productiveRule',
                'targets.shortfallNotify',
                'targets.shortfallPoints',
                'targets.shortfallFromElapsedPct',
              ],
            },
          },
        })
      ).map((x) => [x.path, x]),
    );
    expect(f.get('visit.productiveRule')).toMatchObject({
      options: ['OUTCOME', 'OUTCOME_OR_FORM', 'OUTCOME_OR_TASK', 'OUTCOME_OR_FORM_OR_TASK'],
      defaultValue: 'OUTCOME_OR_FORM_OR_TASK',
      orgOnly: true,
    });
    expect(f.get('targets.shortfallNotify')).toMatchObject({ kind: 'bool', defaultValue: true, orgOnly: false });
    expect(f.get('targets.shortfallPoints')).toMatchObject({
      kind: 'number',
      defaultValue: 20,
      minValue: 1,
      maxValue: 100,
    });
    expect(f.get('targets.shortfallFromElapsedPct')).toMatchObject({ kind: 'number', defaultValue: 50 });
    for (const p of ['targets.shortfallNotify', 'targets.shortfallPoints', 'targets.shortfallFromElapsedPct'])
      expect(Object.keys(f.get(p)!.labels as object).sort(), p).toEqual(['en', 'hi', 'mr']);
    const eff = await h.app
      .get(PrismaService)
      .withTenant(A.tenantId, (tx) => h.app.get(PolicyService).effectiveFor(tx, A.tenantId, A.userId));
    expect((eff.effective.visit as Record<string, unknown>).productiveRule).toBe('OUTCOME_OR_FORM_OR_TASK');
    expect(eff.effective.targets).toMatchObject({
      shortfallNotify: true,
      shortfallPoints: 20,
      shortfallFromElapsedPct: 50,
    });
  });

  it('outcome, form and task each make a visit productive under OUTCOME_OR_FORM_OR_TASK; the older options unchanged', async () => {
    const v = A.visitIds[2]!;
    const withTask = A.visitIds[3]!;
    await h.owner.task.create({
      data: {
        tenantId: A.tenantId,
        batchId: randomUUID(),
        title: 'Shelf photo',
        categoryCode: 'SURVEY',
        dueAt: new Date(),
        assigneeUserId: A.userId,
        status: 'CLOSED',
        visitId: withTask,
      },
    });
    const check = (rule: string, codes: string[], form: boolean, visitId: string) =>
      h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) =>
          decideProductive(tx, visitPolicyOf({ visit: { productiveRule: rule } }).productiveRule, codes, form, visitId),
        );
    const cases: [string, string[], boolean, string, boolean][] = [
      // rule, outcomes, form submitted, visit, expected
      ['OUTCOME_OR_FORM_OR_TASK', ['ORDER'], false, v, true],
      ['OUTCOME_OR_FORM_OR_TASK', ['NO_ORDER'], true, v, true],
      ['OUTCOME_OR_FORM_OR_TASK', ['NO_ORDER'], false, withTask, true],
      ['OUTCOME_OR_FORM_OR_TASK', ['NO_ORDER'], false, v, false],
      ['OUTCOME', ['NO_ORDER'], true, withTask, false],
      ['OUTCOME', ['COLLECTION'], false, v, true],
      ['OUTCOME_OR_FORM', ['NO_ORDER'], true, v, true],
      ['OUTCOME_OR_FORM', ['NO_ORDER'], false, withTask, false],
      ['OUTCOME_OR_TASK', ['NO_ORDER'], true, v, false],
      ['OUTCOME_OR_TASK', ['NO_ORDER'], false, withTask, true],
    ];
    for (const [rule, codes, form, visitId, want] of cases)
      expect(
        await check(rule, codes, form, visitId),
        `${rule} ${codes.join()} form=${form} task=${visitId === withTask}`,
      ).toBe(want);
    // a cancelled task does not count
    await h.owner.task.updateMany({ where: { visitId: withTask }, data: { status: 'CANCELLED' } });
    expect(await check('OUTCOME_OR_FORM_OR_TASK', ['NO_ORDER'], false, withTask)).toBe(false);

    // end to end on the phone under the new organization's default: a non-productive outcome is not productive …
    const field = await login(h, A.code);
    const push = async (ops: Record<string, unknown>[]) =>
      (
        await h
          .http()
          .post(`${api}/mobile/sync/push`)
          .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
          .send({ operations: ops })
          .expect(200)
      ).body.data.results as { status: string; serverRecord?: Record<string, unknown> }[];
    const visit = async (id: string, outcome: string) => {
      const ver = (await h.owner.visit.findUniqueOrThrow({ where: { id } })).version;
      return push([
        syncOp({
          entity: 'visit',
          entityId: id,
          op: 'ACTION',
          action: 'check_in',
          baseVersion: ver,
          payload: { lat: 19.9975, lng: 73.7898 },
        }),
        syncOp({
          entity: 'visit',
          entityId: id,
          op: 'ACTION',
          action: 'complete',
          baseVersion: ver + 1,
          payload: { outcome },
        }),
      ]);
    };
    const r = await visit(A.visitIds[0]!, 'NO_ORDER');
    expect(r.map((x) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect(r[1]!.serverRecord).toMatchObject({ status: 'COMPLETED', productive: false });
    // … and a finished task of the visit makes it productive at completion
    await h.owner.task.create({
      data: {
        tenantId: A.tenantId,
        batchId: randomUUID(),
        title: 'Display check',
        categoryCode: 'SURVEY',
        dueAt: new Date(),
        assigneeUserId: A.userId,
        status: 'CLOSED',
        visitId: A.visitIds[1]!,
      },
    });
    const r2 = await visit(A.visitIds[1]!, 'NO_ORDER');
    expect(r2[1]!.serverRecord).toMatchObject({ status: 'COMPLETED', productive: true });
  });

  it('upgraded database: unedited template roles gain the keys, edited / cloned / custom roles untouched, channels unchanged, OUTCOME kept, one notice; idempotent', async () => {
    const U = await seedTestTenant(h, 'P11U');
    const V = await seedTestTenant(h, 'P11V');
    const adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: U.tenantId, email: U.adminEmail } })).id;
    const role = (tenantId: string, key: string) =>
      h.owner.role.findFirstOrThrow({ where: { tenantId, key, deletedAt: null } });
    const strip = (keys: string[]) => keys.filter((k) => !NEW_KEYS.includes(k));
    // a Phase 10 organization: the Org Admin system role without the new keys (nobody edited it)
    const adm = await role(U.tenantId, 'ORG_ADMIN');
    await h.owner.role.update({ where: { id: adm.id }, data: { permissionKeys: strip(adm.permissionKeys) } });
    // roles made by the organization: from the Business Head / Auditor templates, one of them edited later, a clone, a
    // custom role
    const mk = async (key: string, templateKey: string | null, keys: string[], history: string[]) => {
      const r = await h.owner.role.create({
        data: {
          tenantId: U.tenantId,
          key,
          name: key,
          permissionKeys: keys,
          dataScope: 'ORG',
          status: 'ACTIVE',
          templateKey,
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
          isSystem: false,
        },
      });
      for (const [i, action] of history.entries())
        await h.owner.roleVersion.create({
          data: {
            tenantId: U.tenantId,
            roleId: r.id,
            version: i + 1,
            action,
            snapshot: {},
            actorUserId: adminId,
            reason: 'org',
          },
        });
      return r;
    };
    const tplKeys = async (key: string) =>
      strip((await h.owner.roleTemplate.findUniqueOrThrow({ where: { key } })).permissionKeys);
    const bh = await mk('BH', 'BUSINESS_HEAD', await tplKeys('BUSINESS_HEAD'), [
      'created_from_template',
      'channel_confirmed',
    ]);
    await h.owner.role.update({ where: { id: bh.id }, data: { calculatedChannel: 'BOTH', confirmedChannel: 'BOTH' } });
    const aud = await mk('AUD', 'AUDITOR', await tplKeys('AUDITOR'), ['created_from_template']);
    const audEdited = await mk('AUD_EDITED', 'AUDITOR', await tplKeys('AUDITOR'), ['created_from_template', 'updated']);
    const clone = await mk('AUD_CLONE', 'AUDITOR', await tplKeys('AUDITOR'), ['cloned']);
    const custom = await mk('CUSTOM', null, ['portal.org.access', 'report.standard.view'], ['created']);
    // U has no own productive rule (a Phase 10 organization); V chose one
    const pol = async (tenantId: string, rule: string | undefined) => {
      const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
      const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
      const { productiveRule: _drop, ...visit } = pd.visit ?? {};
      await h.owner.tenant.update({
        where: { id: tenantId },
        data: { policyDefaults: { ...pd, visit: rule ? { ...visit, productiveRule: rule } : visit } as never },
      });
    };
    await pol(U.tenantId, undefined);
    await pol(V.tenantId, 'OUTCOME_OR_TASK');
    const before = await h.owner.tenant.findUniqueOrThrow({ where: { id: U.tenantId } });
    const chanBefore = new Map(
      (await h.owner.role.findMany({ where: { tenantId: U.tenantId } })).map((r) => [r.id, r.calculatedChannel]),
    );

    await run([U.tenantId, V.tenantId]);

    const after = async (id: string) => h.owner.role.findUniqueOrThrow({ where: { id } });
    expect((await after(adm.id)).permissionKeys).toEqual(expect.arrayContaining(NEW_KEYS));
    expect((await after(adm.id)).version).toBe(adm.version + 1);
    expect((await after(bh.id)).permissionKeys).toContain('report.view.share');
    expect((await after(bh.id)).permissionKeys).not.toContain('report.data.view');
    expect((await after(aud.id)).permissionKeys).toContain('report.data.view');
    expect((await after(audEdited.id)).permissionKeys).not.toContain('report.data.view');
    expect((await after(clone.id)).permissionKeys).not.toContain('report.data.view');
    expect((await after(custom.id)).permissionKeys).toEqual(['portal.org.access', 'report.standard.view']);
    // channels did not change
    for (const r of await h.owner.role.findMany({ where: { tenantId: U.tenantId } }))
      expect(r.calculatedChannel, r.key).toBe(chanBefore.get(r.id));
    // history + audit of the Sumago release; the edited role is listed
    const hist = await h.owner.roleVersion.findMany({
      where: { roleId: { in: [adm.id, bh.id, aud.id] }, actorUserId: null, action: 'permissions_changed' },
    });
    expect(hist).toHaveLength(3);
    const audits = await h.owner.auditLog.findMany({
      where: { tenantId: U.tenantId, action: { in: ['role.permissions_repaired', 'role.repair_skipped'] } },
      orderBy: { entityId: 'asc' },
    });
    expect(
      audits
        .filter((a) => a.action === 'role.permissions_repaired')
        .map((a) => a.entityId)
        .sort(),
    ).toEqual([adm.id, bh.id, aud.id].sort());
    const skipped = audits.filter((a) => a.action === 'role.repair_skipped');
    expect(skipped.map((a) => a.entityId)).toEqual([audEdited.id]);
    expect(skipped[0]!.metadata).toMatchObject({ missingKeys: ['report.data.view'], reason: 'EDITED' });
    const tU = await h.owner.tenant.findUniqueOrThrow({ where: { id: U.tenantId } });
    expect(tU.authzVersion).toBeGreaterThan(before.authzVersion);
    // the existing organization keeps OUTCOME; the one that chose a rule keeps it
    expect(((tU.policyDefaults as Record<string, Record<string, unknown>>).visit ?? {}).productiveRule).toBe('OUTCOME');
    expect(tU.policyVersion).toBe(before.policyVersion + 1);
    const tV = await h.owner.tenant.findUniqueOrThrow({ where: { id: V.tenantId } });
    expect(((tV.policyDefaults as Record<string, Record<string, unknown>>).visit ?? {}).productiveRule).toBe(
      'OUTCOME_OR_TASK',
    );
    const eff = await h.app
      .get(PrismaService)
      .withTenant(U.tenantId, (tx) => h.app.get(PolicyService).effectiveFor(tx, U.tenantId, U.userId));
    expect((eff.effective.visit as Record<string, unknown>).productiveRule).toBe('OUTCOME');
    // a new organization (A, created before the re-run but not in it) still has the new default
    expect(
      (
        (await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } })).policyDefaults as Record<
          string,
          Record<string, unknown>
        >
      ).visit?.productiveRule,
    ).toBeUndefined();
    // one notice per organization to the policy editors, delivered in-app in their language
    const notices = await h.owner.outboxEvent.findMany({
      where: { tenantId: { in: [U.tenantId, V.tenantId] }, aggregateId: 'phase-11:productive_rule_option' },
    });
    expect(notices.map((n) => n.tenantId).sort()).toEqual([U.tenantId, V.tenantId].sort());
    expect((notices.find((n) => n.tenantId === U.tenantId)!.payload as { recipients: string[] }).recipients).toEqual([
      adminId,
    ]);
    await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: U.tenantId });
    const inbox = await h.owner.notification.findMany({
      where: { tenantId: U.tenantId, templateKey: 'policy.productive_rule_option' },
    });
    expect(inbox.map((n) => n.userId)).toEqual([adminId]);
    expect(inbox[0]!.title).toBe('New rule for productive visits');
    expect(inbox[0]!.body).not.toMatch(/\{\{/);
    // the event exists in the organization's notification preferences
    expect(
      await h.owner.masterValue.count({
        where: {
          tenantId: U.tenantId,
          list: { key: 'notification_event' },
          code: { in: ['EXPORT_READY', 'PRODUCT_NOTICE'] },
        },
      }),
    ).toBe(2);

    // safe to run twice: nothing changes, nothing is listed again, no second notice
    const snap = async () =>
      (await h.owner.role.findMany({ where: { tenantId: U.tenantId }, orderBy: { id: 'asc' } })).map((r) => [
        r.id,
        r.version,
        [...r.permissionKeys].sort().join(),
      ]);
    const s1 = await snap();
    const auditCount = await h.owner.auditLog.count({
      where: { tenantId: U.tenantId, action: { startsWith: 'role.' } },
    });
    await run([U.tenantId, V.tenantId]);
    expect(await snap()).toEqual(s1);
    expect(await h.owner.auditLog.count({ where: { tenantId: U.tenantId, action: { startsWith: 'role.' } } })).toBe(
      auditCount,
    );
    expect(
      await h.owner.outboxEvent.count({
        where: { tenantId: { in: [U.tenantId, V.tenantId] }, aggregateId: 'phase-11:productive_rule_option' },
      }),
    ).toBe(2);
    expect(
      (await h.owner.tenant.findUniqueOrThrow({ where: { id: U.tenantId } })).policyDefaults as never,
    ).toMatchObject({
      visit: { productiveRule: 'OUTCOME' },
    });
    expect((await h.owner.tenant.findUniqueOrThrow({ where: { id: U.tenantId } })).policyVersion).toBe(
      before.policyVersion + 1,
    );
  });

  it('edited roles left alone: one notice per organization with the names of the permissions and the way to the role', async () => {
    const ONCE = 'phase-11:role_permissions_not_added';
    const notice = async () => {
      const sql = readFileSync(NOTICE_FILE, 'utf8');
      const at = sql.indexOf('DO $$');
      await h.owner.$transaction(async (tx) => {
        for (const st of sql
          .slice(0, at)
          .replace(/^--.*$/gm, '')
          .split(/;\s*\n/))
          if (st.trim()) await tx.$executeRawUnsafe(st);
        await tx.$executeRawUnsafe(sql.slice(at));
      });
    };
    const adminOf = (o: { tenantId: string; adminEmail: string }) =>
      h.owner.user.findFirstOrThrow({ where: { tenantId: o.tenantId, email: o.adminEmail } });
    /** A role of the Auditor template without the new key, with or without a later change by a person. */
    const auditor = async (tenantId: string, name: string, edited: boolean) => {
      const keys = (await h.owner.roleTemplate.findUniqueOrThrow({ where: { key: 'AUDITOR' } })).permissionKeys;
      const r = await h.owner.role.create({
        data: {
          tenantId,
          key: name.toUpperCase(),
          name,
          permissionKeys: keys.filter((k) => !NEW_KEYS.includes(k)),
          dataScope: 'ORG',
          status: 'ACTIVE',
          templateKey: 'AUDITOR',
          calculatedChannel: 'WEB',
          confirmedChannel: 'WEB',
        },
      });
      const actorUserId = (await h.owner.user.findFirstOrThrow({ where: { tenantId } })).id;
      for (const [i, action] of (edited ? ['created_from_template', 'updated'] : ['created_from_template']).entries())
        await h.owner.roleVersion.create({
          data: { tenantId, roleId: r.id, version: i + 1, action, snapshot: {}, actorUserId, reason: 'org' },
        });
      return r;
    };
    const holder = async (tenantId: string, roleId: string, status: 'ACTIVE' | 'INACTIVE', n: number) => {
      const u = await h.owner.user.create({
        data: {
          tenantId,
          employeeCode: `H${n}`,
          mobile: `977700000${n}`,
          name: `Holder ${n}`,
          email: `holder${n}@role-notice.test`,
          status,
          language: 'mr',
        },
      });
      await h.owner.userRole.create({ data: { tenantId, userId: u.id, roleId } });
      return u.id;
    };
    // one edited role · two edited roles · every role received the keys · the keys were added by hand since
    const [one, two, none, added] = await Promise.all(
      ['P11N1', 'P11N2', 'P11N3', 'P11N4'].map((c) => seedTestTenant(h, c)),
    );
    const roleOne = await auditor(one!.tenantId, 'Auditor', true);
    await auditor(two!.tenantId, 'West auditor', true);
    await auditor(two!.tenantId, 'East auditor', true);
    await auditor(none!.tenantId, 'Auditor', false);
    const roleAdded = await auditor(added!.tenantId, 'Auditor', true);
    const orgAdmin = await h.owner.role.findFirstOrThrow({ where: { tenantId: one!.tenantId, key: 'ORG_ADMIN' } });
    const second = await holder(one!.tenantId, orgAdmin.id, 'ACTIVE', 1);
    await holder(one!.tenantId, orgAdmin.id, 'INACTIVE', 2);
    await holder(one!.tenantId, roleOne.id, 'ACTIVE', 3); // has the role, may not manage roles
    const orgs = [one!, two!, none!, added!].map((o) => o.tenantId);
    await run(orgs);
    await h.owner.role.update({
      where: { id: roleAdded.id },
      data: { permissionKeys: { push: 'report.data.view' } },
    });
    await notice();

    const queued = () => h.owner.outboxEvent.findMany({ where: { tenantId: { in: orgs }, aggregateId: ONCE } });
    const rows = await queued();
    expect(rows.map((r) => r.tenantId).sort()).toEqual([one!.tenantId, two!.tenantId].sort());
    for (const o of [one!, two!]) await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: o.tenantId });
    const inbox = (tenantId: string) =>
      h.owner.notification.findMany({
        where: { tenantId, templateKey: 'role.permissions_not_added' },
        orderBy: { createdAt: 'asc' },
      });
    const first = await inbox(one!.tenantId);
    expect(first.map((n) => n.userId).sort()).toEqual([(await adminOf(one!)).id, second].sort());
    for (const n of first) expect(n.link).toEqual({ route: 'roles', params: { id: roleOne.id } });
    const names = (await h.owner.permissionCatalogue.findUniqueOrThrow({ where: { key: 'report.data.view' } }))
      .labels as Record<string, string>;
    const english = first.find((n) => n.userId !== second)!;
    expect(english.body).toContain(`left as they are: Auditor. Not added: ${names.en}.`);
    const marathi = first.find((n) => n.userId === second)!;
    expect(marathi.title).toBe('नवीन परवानग्या भूमिकेत जोडल्या नाहीत');
    expect(marathi.body).toContain(`Auditor. जोडल्या नाहीत: ${names.mr}.`);
    // only in the app: no phone message, mail or SMS
    expect(
      await h.owner.notificationDelivery.count({ where: { notificationId: { in: first.map((n) => n.id) } } }),
    ).toBe(0);
    // two roles: both names, each permission once, the list of roles
    const [both] = await inbox(two!.tenantId);
    expect(both!.link).toEqual({ route: 'roles', params: {} });
    expect(both!.body).toContain(`East auditor, West auditor. Not added: ${names.en}.`);

    // once per organization and release, also after the first one was delivered and removed
    await h.owner.outboxEvent.deleteMany({ where: { tenantId: one!.tenantId, aggregateId: ONCE } });
    await notice();
    expect((await queued()).map((r) => r.tenantId)).toEqual([two!.tenantId]);
    expect(
      await h.owner.auditLog.count({ where: { tenantId: { in: orgs }, action: 'role.repair_notice_queued' } }),
    ).toBe(2);
  });

  it('an admin role edited before the upgrade: not changed and noted in the audit trail; its admin adds the keys', async () => {
    const W = await seedTestTenant(h, 'P11W');
    const admin = await webLogin(h, W.code, W.adminEmail, DEMO_PASSWORD);
    const http = (m: 'get' | 'patch', path: string, body?: object) =>
      h
        .http()
        [m](`${api}/admin${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const role = () => h.owner.role.findFirstOrThrow({ where: { tenantId: W.tenantId, key: 'ORG_ADMIN' } });
    // Phase 10: no new keys yet; then a person edits the role over the API
    const old = (await role()).permissionKeys.filter((k) => !NEW_KEYS.includes(k));
    const { id } = await h.owner.role.update({ where: { id: (await role()).id }, data: { permissionKeys: old } });
    await http('patch', `/roles/${id}`, {
      description: 'Our admins',
      version: (await role()).version,
      reason: 'text',
    }).expect(200);

    await run([W.tenantId]);
    expect((await role()).permissionKeys.filter((k) => NEW_KEYS.includes(k))).toEqual([]);
    await http('get', '/kpi-definitions/measures').expect(403);
    // the only place that says so: the audit trail, with the names of the keys
    const note = (await http('get', '/audit-logs?action=role.repair_skipped').expect(200)).body.data as {
      entityId: string;
      reason: string;
      metadata: object;
    }[];
    expect(note).toHaveLength(1);
    expect(note[0]).toMatchObject({
      entityId: id,
      reason: 'Sumago release (Phase 11): role edited by the organization — new permissions of its template not added',
      metadata: { roleKey: 'ORG_ADMIN', missingKeys: NEW_KEYS, reason: 'EDITED' },
    });

    // the admin holds none of the four and may still add them to the own role, all at once
    const saved = await http('patch', `/roles/${id}`, {
      permissionKeys: [...old, ...NEW_KEYS],
      version: (await role()).version,
      reason: 'new rights of the release',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    // … and works with them in the same session, without a confirmation of the channel
    expect(await role()).toMatchObject({ status: 'ACTIVE' });
    await http('get', '/kpi-definitions/measures').expect(200);
    expect(await nav(admin, 'WEB_ORG')).toEqual(expect.arrayContaining(['org-kpis', 'org-dashboards']));
  });

  it('STANDARD template (unedited): its Org Admin role and its event list gain what is missing; an edited one keeps its roles', async () => {
    const { STANDARD_TEMPLATE_BUNDLE } = await import('../../prisma/seed-catalogue.js');
    const prior = await h.owner.tenantTemplate.findUnique({ where: { key: 'STANDARD' } });
    type B = {
      roles: { key: string; permissionKeys: string[] }[];
      masters: { key: string; values: { code: string }[] }[];
    };
    const full = (prior?.bundle ?? STANDARD_TEMPLATE_BUNDLE) as unknown as B;
    const stale: B = {
      ...full,
      roles: full.roles.map((r) =>
        r.key === 'ORG_ADMIN' ? { ...r, permissionKeys: r.permissionKeys.filter((k) => !NEW_KEYS.includes(k)) } : r,
      ),
      masters: full.masters.map((m) =>
        m.key === 'notification_event'
          ? { ...m, values: m.values.filter((v) => !['EXPORT_READY', 'PRODUCT_NOTICE'].includes(v.code)) }
          : m,
      ),
    };
    const put = (version: number) =>
      h.owner.tenantTemplate.upsert({
        where: { key: 'STANDARD' },
        create: { key: 'STANDARD', name: 'Standard', bundle: stale as never, version },
        update: { bundle: stale as never, version },
      });
    try {
      await put(1);
      await run([]);
      const now = (await h.owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } }))
        .bundle as unknown as B;
      expect(now.roles.find((r) => r.key === 'ORG_ADMIN')!.permissionKeys).toEqual(expect.arrayContaining(NEW_KEYS));
      expect(now.roles.map((r) => r.key)).toEqual(stale.roles.map((r) => r.key));
      expect(now.roles.find((r) => r.key === 'MANAGER')!.permissionKeys).toEqual(
        stale.roles.find((r) => r.key === 'MANAGER')!.permissionKeys,
      );
      const ev = now.masters.find((m) => m.key === 'notification_event')!.values.map((v) => v.code);
      expect(ev.filter((c) => ['EXPORT_READY', 'PRODUCT_NOTICE'].includes(c))).toEqual([
        'EXPORT_READY',
        'PRODUCT_NOTICE',
      ]);
      expect(now.masters.map((m) => m.key)).toEqual(stale.masters.map((m) => m.key));
      // an edited template (version > 1) keeps its roles; the event list still gains the new events
      await put(2);
      await run([]);
      const kept = (await h.owner.tenantTemplate.findUniqueOrThrow({ where: { key: 'STANDARD' } }))
        .bundle as unknown as B;
      expect(kept.roles).toEqual(stale.roles);
    } finally {
      if (prior)
        await h.owner.tenantTemplate.update({
          where: { key: 'STANDARD' },
          data: { bundle: prior.bundle as never, version: prior.version },
        });
      else await h.owner.tenantTemplate.delete({ where: { key: 'STANDARD' } });
    }
  });
});
