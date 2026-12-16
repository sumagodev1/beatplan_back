import { randomUUID } from 'node:crypto';
import { req } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const L = (en: string) => ({ en, hi: en, mr: en });
const PART = ['view', 'create', 'update'].map((a) => `entity.part.${a}`);
type S = { headers: Record<string, string> };

const PART_FLOW = {
  states: [
    {
      code: 'NEW',
      category: 'OPEN',
      labels: L('New'),
      initial: true,
      onExit: [{ type: 'notify', config: { to: 'OWNER', template: 'part.left_new' } }],
    },
    {
      code: 'READY',
      category: 'IN_PROGRESS',
      labels: L('Ready'),
      onEnter: [
        { type: 'startSla', config: { hours: 24 } },
        { type: 'createTask', config: { title: 'Check the part', assignTo: 'OWNER' } },
      ],
    },
    { code: 'DONE', category: 'DONE', labels: L('Done'), terminal: true },
  ],
  transitions: [
    {
      from: 'NEW',
      to: 'READY',
      action: 'ready',
      sideEffects: [{ type: 'notify', config: { to: 'ACTOR', template: 'part.ready' } }],
    },
    { from: 'READY', to: 'DONE', action: 'finish' },
  ],
};

const PART_SCHEMA = {
  schemaVersion: 1,
  fields: [
    { key: 'partNo', type: 'text', labels: L('Part no.') },
    { key: 'name', type: 'text', labels: L('Name'), required: true },
    { key: 'category', type: 'dropdown', labels: L('Category'), options: 'master:customer_category' },
    {
      key: 'costPrice',
      type: 'currency',
      labels: L('Cost price'),
      visibleIf: { in: ['MANAGER', { var: '$ctx.roles' }] },
    },
    {
      key: 'internalNote',
      type: 'longtext',
      labels: L('Internal note'),
      visibleIf: { '==': [{ var: '$ctx.channel' }, 'WEB'] },
    },
  ],
};
const AUTO = { field: 'partNo', pattern: '{PREFIX}-{YYYY}-{SEQ:4}', prefix: 'PRT', reset: 'YEARLY' };

/**
 * Phase 6 requirements-audit additions (2026-12-16, PHASE6_CONTRACT §11.9): master values for form filling (P6-B5),
 * terminology for every signed-in user (P6-B6), auto-numbering (P6-B7), `$ctx.roles` / `$ctx.channel` (P6-B8),
 * `max_approval_levels` (P6-S2), state entry / exit actions (P6-S1).
 */
describeDb('Phase 6 — audit additions (§11.9)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  let year: string;
  const bumpEnt = () =>
    h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
  const create = (s: S, data: Record<string, unknown>) => req(h, 'post', '/entities/part/records', s, { data });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'AUD');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'part_flow',
      labels: L('Part flow'),
      definition: PART_FLOW,
      reason: 'parts',
    }).expect(201);
    await req(h, 'post', '/admin/studio/workflows/part_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'part',
      labels: L('Part'),
      pluralLabels: L('Parts'),
      definition: {
        schema: PART_SCHEMA,
        titleTemplate: '{partNo} {name}',
        searchFields: ['partNo', 'name'],
        workflowKey: 'part_flow',
        autoNumber: AUTO,
      },
      reason: 'parts',
    }).expect(201);
    await req(h, 'post', '/admin/studio/entities/part/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', PART);
    await grantToRole(h, A.tenantId, 'MANAGER', PART);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', PART);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    const [t] = await h.owner.$queryRaw<{ d: string }[]>`
      SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS d FROM tenants WHERE id = ${A.tenantId}::uuid`;
    year = t!.d.slice(0, 4);
  });
  afterAll(async () => h.close());

  // ─────────────────────────────── P6-B5 ───────────────────────────────
  it('P6-B5: a role holding only entity keys reads master values and fills a master dropdown on create', async () => {
    const B = await seedTestTenant(h, 'AUB');
    const badmin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    await req(h, 'post', '/admin/studio/entities', badmin, {
      key: 'part',
      labels: L('Part'),
      pluralLabels: L('Parts'),
      definition: { schema: PART_SCHEMA },
      reason: 'parts',
    }).expect(201);
    await req(h, 'post', '/admin/studio/entities/part/publish', badmin, { version: 1, reason: 'go' }).expect(201);
    // The manager now holds ONE role with only entity.part.view + create (no masters.*, no other key).
    const clerk = await h.owner.role.create({
      data: {
        id: randomUUID(),
        tenantId: B.tenantId,
        key: 'PART_CLERK',
        name: 'Part clerk',
        permissionKeys: ['entity.part.view', 'entity.part.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.userRole.deleteMany({ where: { tenantId: B.tenantId, userId: B.managerId } });
    await h.owner.userRole.create({ data: { tenantId: B.tenantId, userId: B.managerId, roleId: clerk.id } });
    await h.owner.user.update({ where: { id: B.managerId }, data: { version: { increment: 1 } } });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { authzVersion: { increment: 1 } } });
    const c = await webOtpLogin(h, B.code, '9876543211');

    // the admin editor stays closed to them…
    await req(h, 'get', '/admin/masters/customer_category/values', c).expect(403);
    // …the form-filling read is open: active values only, ordered, with labels / colour
    const opts = (await req(h, 'get', '/masters/customer_category/values', c).expect(200)).body.data;
    expect(opts).toMatchObject({ listKey: 'customer_category', parentListKey: null });
    expect(opts.values.map((v: { code: string }) => v.code)).toEqual(['A', 'B', 'C']);
    expect(opts.values[0]).toMatchObject({ labels: { en: expect.any(String) }, parentValueId: null });
    // an inactive value disappears from the form-filling list
    const all = (await req(h, 'get', '/admin/masters/customer_category/values', badmin).expect(200)).body.data;
    const vc = all.find((v: { code: string }) => v.code === 'C');
    await req(h, 'patch', `/admin/masters/customer_category/values/${vc.id}`, badmin, {
      active: false,
      version: vc.version,
      reason: 'retired',
    }).expect(200);
    const after = (await req(h, 'get', '/masters/customer_category/values', c).expect(200)).body.data;
    expect(after.values.map((v: { code: string }) => v.code)).toEqual(['A', 'B']);
    // unknown list → 404; parent filter on a list without parent → 400
    await req(h, 'get', '/masters/no_such_list/values', c).expect(404);
    const bad = await req(h, 'get', '/masters/customer_category/values?parentCode=X', c).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({ path: 'parentCode', code: 'NOT_ALLOWED' });
    // fill the dropdown with a value from the list → 201; an inactive / unknown code → 400 OPTION
    const r = await req(h, 'post', '/entities/part/records', c, { data: { name: 'Gasket', category: 'B' } }).expect(
      201,
    );
    expect(r.body.data.data).toMatchObject({ category: 'B' });
    const off = await req(h, 'post', '/entities/part/records', c, { data: { name: 'Seal', category: 'C' } }).expect(
      400,
    );
    expect(off.body.error.details[0]).toMatchObject({ path: 'category', code: 'OPTION' });
    // tenant isolation: the other organization's list is never read (RLS) — same key, own values
    const mine = (await req(h, 'get', '/masters/customer_category/values', manager).expect(200)).body.data;
    expect(mine.values.map((v: { code: string }) => v.code)).toEqual(['A', 'B', 'C']);
    // unauthenticated → 401
    await h.http().get('/api/v1/masters/customer_category/values').set({ 'X-App-Platform': 'web' }).expect(401);
  });

  // ─────────────────────────────── P6-B6 ───────────────────────────────
  it('P6-B6: effective terminology for the manager (web) and the field user (phone); versions move', async () => {
    const before = (await req(h, 'get', '/me/terminology', manager).expect(200)).body.data;
    expect(before).toMatchObject({ language: 'en', fallbackLanguage: 'en' });
    expect(typeof before.terms.customer).toBe('string');
    const t = (await req(h, 'get', '/admin/terminology', admin).expect(200)).body.data;
    await h
      .http()
      .put('/api/v1/admin/terminology')
      .set(admin.headers)
      .send({
        terms: { customer: { en: 'Doctor' }, customers: { en: 'Doctors', hi: 'डॉक्टर' } },
        version: t.version,
        reason: 'pharma',
      })
      .expect(200);
    const m = (await req(h, 'get', '/me/terminology', manager).expect(200)).body.data;
    expect(m.terms).toMatchObject({ customer: 'Doctor', customers: 'Doctors' });
    expect(m.version).toBe(before.version + 1);
    expect(m.configVersion).toBeGreaterThan(before.configVersion);
    expect(m.labels.customer).toMatchObject({ en: 'Doctor' });
    // the phone user (mobile session, device headers) reads the same terms in Hindi: override hi, else default hi
    const f = (await req(h, 'get', '/me/terminology?lang=hi', field).expect(200)).body.data;
    expect(f.language).toBe('hi');
    expect(f.terms.customers).toBe('डॉक्टर');
    // `customer` has an English override only (PUT = the complete set): Hindi shows the Sumago default
    const def = (t.terms as { key: string; defaultLabels: { hi?: string } }[]).find((x) => x.key === 'customer');
    expect(f.terms.customer).toBe(def!.defaultLabels.hi);
    await req(h, 'get', '/me/terminology?lang=fr', field).expect(400);
  });

  // ─────────────────────────────── P6-B7 ───────────────────────────────
  it('P6-B7: definitions are validated at save; numbers are assigned, read-only and never duplicated (parallel)', async () => {
    const bad = await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'bad_numbers',
      labels: L('Bad'),
      pluralLabels: L('Bad'),
      definition: { schema: PART_SCHEMA, autoNumber: { field: 'name', pattern: 'X-{YYYY}', reset: 'MONTHLY' } },
      reason: 'x',
    }).expect(400);
    const codes = bad.body.error.details.map((d: { path: string; code: string }) => `${d.path}:${d.code}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        'definition.autoNumber.pattern:INVALID_AUTO_NUMBER_PATTERN',
        'definition.autoNumber.reset:RESET_NEEDS_PERIOD',
        'definition.autoNumber.field:NOT_AUTO_NUMBERABLE',
      ]),
    );

    const first = (await create(admin, { name: 'First' }).expect(201)).body.data;
    expect(first.data.partNo).toBe(`PRT-${year}-0001`);
    expect(first.title).toBe(`PRT-${year}-0001 First`);
    // parallel creates queue on the counter row: 20 distinct, consecutive numbers
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => create(admin, { name: `P${i}` })));
    for (const r of many) expect(r.status).toBe(201);
    const nos = many.map((r) => r.body.data.data.partNo as string).sort();
    expect(new Set(nos).size).toBe(20);
    expect(nos).toEqual(Array.from({ length: 20 }, (_, i) => `PRT-${year}-${String(i + 2).padStart(4, '0')}`));
    // the field is read-only for clients: create and update → 400 READ_ONLY reason AUTO_NUMBER
    const ro = await create(admin, { name: 'Mine', partNo: 'PRT-0000-9999' }).expect(400);
    expect(ro.body.error.details[0]).toMatchObject({
      path: 'partNo',
      code: 'READ_ONLY',
      params: { reason: 'AUTO_NUMBER' },
    });
    const up = await req(h, 'patch', `/entities/part/records/${first.id}`, admin, {
      data: { partNo: 'HACK' },
      version: first.version,
    }).expect(400);
    expect(up.body.error.details[0]).toMatchObject({ path: 'partNo', code: 'READ_ONLY' });
    const same = await req(h, 'patch', `/entities/part/records/${first.id}`, admin, {
      data: { name: 'First (renamed)' },
      version: first.version,
    }).expect(200);
    expect(same.body.data.data.partNo).toBe(`PRT-${year}-0001`);
    // a failed create gives its number back (same transaction)
    await create(admin, {}).expect(400);
    expect((await create(admin, { name: 'After failure' }).expect(201)).body.data.data.partNo).toBe(`PRT-${year}-0022`);
  });

  it('P6-B7: reset boundaries — each period has its own counter; a number already held is skipped', async () => {
    const rows = await h.owner.entityNumberCounter.findMany({ where: { tenantId: A.tenantId, entityKey: 'part' } });
    expect(rows.map((r) => r.periodKey)).toEqual([`Y${year}`]);
    // last year's counter (much higher) never leaks into this year
    await h.owner.entityNumberCounter.create({
      data: { tenantId: A.tenantId, entityKey: 'part', periodKey: `Y${Number(year) - 1}`, lastValue: 900n },
    });
    expect((await create(admin, { name: 'Y' }).expect(201)).body.data.data.partNo).toBe(`PRT-${year}-0023`);
    // the counter moved back (e.g. a restore): numbers held by live records are skipped, never duplicated
    await h.owner.entityNumberCounter.updateMany({
      where: { tenantId: A.tenantId, entityKey: 'part', periodKey: `Y${year}` },
      data: { lastValue: 20n },
    });
    expect((await create(admin, { name: 'Z' }).expect(201)).body.data.data.partNo).toBe(`PRT-${year}-0024`);
    // monthly reset: switching the definition starts a new period row (pattern must carry the month)
    const e = (await req(h, 'get', '/admin/studio/entities/part', admin).expect(200)).body.data;
    await req(h, 'patch', '/admin/studio/entities/part', admin, {
      version: e.version,
      definition: { ...e.draft, autoNumber: { field: 'partNo', pattern: 'M{YYYY}{MM}-{SEQ:3}', reset: 'MONTHLY' } },
      reason: 'monthly',
    }).expect(200);
    const e2 = (await req(h, 'get', '/admin/studio/entities/part', admin).expect(200)).body.data;
    await req(h, 'post', '/admin/studio/entities/part/publish', admin, { version: e2.version, reason: 'go' }).expect(
      201,
    );
    const m = (await create(admin, { name: 'Monthly' }).expect(201)).body.data.data.partNo as string;
    expect(m).toMatch(new RegExp(`^M${year}\\d{2}-001$`));
    const periods = await h.owner.entityNumberCounter.findMany({ where: { tenantId: A.tenantId, entityKey: 'part' } });
    expect(periods.some((p) => p.periodKey.startsWith(`M${year}-`))).toBe(true);
    // FORCE RLS on the counter table (policy + isolation: rls-catalogue.int-spec.ts)
    const [forced] = await h.owner.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_class WHERE relname = 'entity_number_counters' AND relforcerowsecurity`;
    expect(Number(forced?.n)).toBe(1);
  });

  it('P6-B7: import — the column is refused (READ_ONLY); rows without it are numbered in file order', async () => {
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', ['entity.part.import']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const refused = await req(h, 'post', '/entities/part/imports', admin, {
      csv: 'name,partNo\nA,X-1\n',
      dryRun: false,
    }).expect(201);
    expect(refused.body.data.result.errors[0]).toMatchObject({ row: 2, path: 'partNo', code: 'READ_ONLY' });
    expect(refused.body.data.result.created).toBe(0);
    const ok = await req(h, 'post', '/entities/part/imports', admin, {
      csv: 'name\nImp 1\nImp 2\nImp 3\n',
      dryRun: false,
    }).expect(201);
    expect(ok.body.data).toMatchObject({ status: 'DONE', result: { created: 3, errors: [] } });
    const list = (await req(h, 'get', '/entities/part/records?limit=200', admin).expect(200)).body.data as {
      data: { name: string; partNo: string };
    }[];
    const byName = Object.fromEntries(list.map((r) => [r.data.name, r.data.partNo]));
    const n = (s: string) => Number(s.split('-')[1]);
    expect(n(byName['Imp 2']!)).toBe(n(byName['Imp 1']!) + 1);
    expect(n(byName['Imp 3']!)).toBe(n(byName['Imp 2']!) + 1);
  });

  // ─────────────────────────────── P6-B8 ───────────────────────────────
  it('P6-B8: $ctx.roles / $ctx.channel — hidden fields are ignored on write and kept for those who see them', async () => {
    // field user on the phone: costPrice (MANAGER only) and internalNote (WEB only) are hidden → ignored
    const r = (await create(field, { name: 'Valve', costPrice: 99, internalNote: 'phone note' }).expect(201)).body.data;
    expect(r.data).not.toHaveProperty('costPrice');
    expect(r.data).not.toHaveProperty('internalNote');
    // the manager on the web sees both and fills them
    const m = (
      await req(h, 'patch', `/entities/part/records/${r.id}`, manager, {
        data: { costPrice: 1250, internalNote: 'check the seal' },
        version: r.version,
      }).expect(200)
    ).body.data;
    expect(m.data).toMatchObject({ costPrice: 1250, internalNote: 'check the seal' });
    // the field user edits the name and even sends hidden values: theirs are ignored, the stored ones stay
    const f = (
      await req(h, 'patch', `/entities/part/records/${r.id}`, field, {
        data: { name: 'Valve 2', costPrice: 1, internalNote: null },
        version: m.version,
      }).expect(200)
    ).body.data;
    expect(f.data).toMatchObject({ name: 'Valve 2', costPrice: 1250, internalNote: 'check the seal' });
    // the admin (web, not MANAGER): internalNote visible, costPrice hidden → kept
    const a = (
      await req(h, 'patch', `/entities/part/records/${r.id}`, admin, {
        data: { internalNote: 'admin note' },
        version: f.version,
      }).expect(200)
    ).body.data;
    expect(a.data).toMatchObject({ costPrice: 1250, internalNote: 'admin note' });
  });

  // ─────────────────────────────── P6-S1 ───────────────────────────────
  it('P6-S1: state entry / exit actions are queued with the transition (exit → transition → entry); webhook refused', async () => {
    const r = (await create(admin, { name: 'Flow' }).expect(201)).body.data;
    await req(h, 'post', `/entities/part/records/${r.id}/transitions`, admin, {
      transition: 'ready',
      operationId: randomUUID(),
      version: r.version,
    }).expect(201);
    const events = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, aggregateId: r.id, eventType: { startsWith: 'workflow.' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const seen = events.map((e) => {
      const p = e.payload as { trigger: string; state: string | null };
      return `${p.trigger}:${e.eventType}:${p.state ?? '-'}`;
    });
    expect(seen.sort()).toEqual(
      [
        'EXIT:workflow.notify:NEW',
        'TRANSITION:workflow.notify:-',
        'ENTER:workflow.startSla:READY',
        'ENTER:workflow.createTask:READY',
      ].sort(),
    );
    const bad = await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'hooked',
      labels: L('Hooked'),
      definition: {
        states: [
          {
            code: 'A',
            category: 'OPEN',
            labels: L('A'),
            initial: true,
            onEnter: [{ type: 'webhook', config: { endpointId: randomUUID() } }],
          },
          { code: 'B', category: 'DONE', labels: L('B'), terminal: true },
        ],
        transitions: [{ from: 'A', to: 'B', action: 'go' }],
      },
      reason: 'x',
    }).expect(400);
    expect(bad.body.error.details[0]).toMatchObject({
      path: 'definition.states.0.onEnter.0',
      code: 'WEBHOOK_NOT_AVAILABLE',
    });
  });

  // ─────────────────────────────── P6-S2 ───────────────────────────────
  it('P6-S2: approval levels are limited by max_approval_levels (default 5, override per organization, ceiling 15)', async () => {
    const steps = (n: number) => Array.from({ length: n }, () => ({ route: { type: 'LEVELS_UP', levels: 1 } }));
    const rule = (key: string, n: number) =>
      req(h, 'post', '/admin/studio/approval-rules', admin, {
        key,
        labels: L(key),
        entityKey: 'part',
        definition: { triggerActions: ['ready'], steps: steps(n) },
        reason: 'levels',
      });
    await rule('five_levels', 5).expect(201);
    const six = await rule('six_levels', 6).expect(409);
    expect(six.body.error).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      details: { key: 'max_approval_levels', limit: 5, used: 6 },
    });
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey: 'max_approval_levels', limitValue: 7 },
    });
    await bumpEnt();
    await rule('six_levels', 6).expect(201);
    await rule('eight_levels', 8).expect(409);
    // publish re-checks the limit (a draft saved under a higher limit cannot be published after a downgrade)
    await h.owner.tenantEntitlementOverride.updateMany({
      where: { tenantId: A.tenantId, featureKey: 'max_approval_levels' },
      data: { limitValue: 5 },
    });
    await bumpEnt();
    const pub = await req(h, 'post', '/admin/studio/approval-rules/six_levels/publish', admin, {
      version: 1,
      reason: 'go',
    }).expect(409);
    expect(pub.body.error.details).toMatchObject({ key: 'max_approval_levels', limit: 5, used: 6 });
    // unlimited → the absolute ceiling (15); more is a contract error
    await h.owner.tenantEntitlementOverride.updateMany({
      where: { tenantId: A.tenantId, featureKey: 'max_approval_levels' },
      data: { unlimited: true, limitValue: null },
    });
    await bumpEnt();
    await rule('fifteen_levels', 15).expect(201);
    await rule('sixteen_levels', 16).expect(400);
  });
});
