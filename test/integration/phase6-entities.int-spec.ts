import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const api = '/api/v1';
const MGR_MOBILE = '9876543211';

/** The PHASE6 exit-criterion entity (also used by the e2e test): fixtures/11-asset.json shape. */
export const ASSET_DEFINITION = {
  schema: {
    schemaVersion: 1,
    fields: [
      {
        key: 'assetTag',
        type: 'text',
        labels: { en: 'Asset tag' },
        required: true,
        regex: '[A-Z]{2}-[0-9]{4}',
        unique: true,
      },
      { key: 'name', type: 'text', labels: { en: 'Name' }, required: true, maxLength: 120 },
      {
        key: 'category',
        type: 'dropdown',
        labels: { en: 'Category' },
        required: true,
        options: [{ value: 'IT' }, { value: 'VEHICLE' }],
      },
      {
        key: 'registration',
        type: 'text',
        labels: { en: 'Registration' },
        required: true,
        visibleIf: { '==': [{ var: 'category' }, 'VEHICLE'] },
      },
      { key: 'amount', type: 'currency', labels: { en: 'Amount' }, required: true, min: 0 },
      { key: 'amountWithTax', type: 'calculated', expression: { '*': [{ var: 'amount' }, 1.18] }, step: 0.01 },
      { key: 'condition', type: 'dropdown', options: 'master:customer_category' },
    ],
  },
  titleTemplate: '{assetTag} – {name}',
  searchFields: ['assetTag', 'name', 'category'],
  listColumns: ['assetTag', 'name', 'category', 'amount'],
  relations: [{ key: 'location', labels: { en: 'Located at' }, target: 'customer', cardinality: 'ONE' }],
  nodeTreeKey: 'ORG_REPORTING',
  ownerMode: 'ASSIGNED',
};

describeDb('Phase 6 — entity engine, studio, records, custom fields (§2)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;

  const req = (
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    s: { headers: Record<string, string> },
    body?: object,
  ) => {
    const r = h.http()[method](`${api}${path}`).set(s.headers);
    return body ? r.send(body) : r;
  };
  const studio = (method: 'get' | 'post' | 'patch', path: string, body?: object, s: WebSession = admin) =>
    req(method, `/admin/studio/entities${path}`, s, body);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'ENA');
    B = await seedTestTenant(h, 'ENB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('studio: create draft, invalid schema → 400 with paths, publish (dry run, then real) generates permissions', async () => {
    const bad = await studio('post', '', {
      key: 'asset',
      labels: { en: 'Asset' },
      pluralLabels: { en: 'Assets' },
      definition: {
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'x', type: 'nope' },
            { key: 'y', type: 'dropdown', options: 'master:missing' },
          ],
        },
      },
      reason: 'r',
    }).expect(400);
    const codes = (bad.body.error.details as { path: string; code: string }[]).map((d) => `${d.path}:${d.code}`);
    expect(codes).toContain('definition.schema.fields.0.type:UNKNOWN_TYPE');
    const c = await studio('post', '', {
      key: 'asset',
      labels: { en: 'Asset', hi: 'संपत्ति' },
      pluralLabels: { en: 'Assets', hi: 'संपत्तियाँ' },
      icon: 'Package',
      definition: ASSET_DEFINITION,
      reason: 'track company assets',
    }).expect(201);
    expect(c.body.data).toMatchObject({ key: 'asset', status: 'DRAFT', publishedVersion: null, hasDraftChanges: true });
    // records of a draft entity do not exist yet
    await req('get', '/entities/asset/records', admin).expect(403);
    const dry = await studio('post', '/asset/publish', {
      version: c.body.data.version,
      reason: 'go live',
      dryRun: true,
    }).expect(201);
    expect(dry.body.data).toMatchObject({ dryRun: true, fromVersion: null, toVersion: 1, breaking: [] });
    expect(dry.body.data.diff.added).toEqual(expect.arrayContaining(['assetTag', 'name', 'amountWithTax']));
    const pub = await studio('post', '/asset/publish', { version: c.body.data.version, reason: 'go live' }).expect(201);
    expect(pub.body.data.entity).toMatchObject({ status: 'ACTIVE', publishedVersion: 1, hasDraftChanges: false });
    const d = (await studio('get', '/asset').expect(200)).body.data;
    expect(d.permissions.map((p: { key: string }) => p.key)).toEqual([
      'entity.asset.view',
      'entity.asset.create',
      'entity.asset.update',
      'entity.asset.delete',
      'entity.asset.export',
      'entity.asset.import',
    ]);
    expect(d.versions).toHaveLength(1);
    // permission catalogue of THIS organization shows them (group records); not in B
    const cat = (await req('get', '/admin/permissions', admin).expect(200)).body.data as {
      groups: { key: string; permissions: { key: string; channel: string }[] }[];
    };
    const rec = cat.groups.find((g) => g.key === 'records')!;
    expect(rec.permissions.find((p) => p.key === 'entity.asset.view')!.channel).toBe('BOTH');
    expect(rec.permissions.find((p) => p.key === 'entity.asset.delete')!.channel).toBe('WEB');
    const catB = (await req('get', '/admin/permissions', adminB).expect(200)).body.data as {
      groups: { key: string }[];
    };
    expect(catB.groups.some((g) => g.key === 'records')).toBe(false);
    const audit = await h.owner.auditLog.findMany({ where: { tenantId: A.tenantId, entity: 'dynamic_entity' } });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['entity.created', 'entity.published']));
    expect(audit.every((a) => !!a.reason)).toBe(true);
  });

  it('roles can hold generated keys; channel calculation counts them; records CRUD with engine validation', async () => {
    // a new role with only entity keys: BOTH keys → channel BOTH
    const role = await req('post', '/admin/roles', admin, {
      key: 'ASSET_CLERK',
      name: 'Asset clerk',
      dataScope: 'ORG',
      permissionKeys: ['portal.org.access', 'entity.asset.view', 'entity.asset.create'],
      reason: 'assets',
    });
    expect([200, 201]).toContain(role.status);
    expect(role.body.data.calculatedChannel).toBe('BOTH');
    // ORG_ADMIN does not hold entity keys automatically → grant them
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', [
      'entity.asset.view',
      'entity.asset.create',
      'entity.asset.update',
      'entity.asset.delete',
      'entity.asset.export',
      'entity.asset.import',
    ]);
    const missing = await req('post', '/entities/asset/records', admin, {
      data: { category: 'VEHICLE', amount: -1 },
    }).expect(400);
    const errs = (missing.body.error.details as { path: string; code: string }[])
      .map((e) => `${e.path}:${e.code}`)
      .sort();
    expect(errs).toEqual(['amount:MIN', 'assetTag:REQUIRED', 'name:REQUIRED', 'registration:REQUIRED']);
    const created = await req('post', '/entities/asset/records', admin, {
      data: {
        assetTag: 'IT-0001',
        name: 'Laptop',
        category: 'IT',
        amount: 1000,
        amountWithTax: 1,
        registration: 'hidden',
        junk: 1,
        condition: 'A',
      },
    }).expect(201);
    const r = created.body.data;
    expect(r.data).toEqual({
      assetTag: 'IT-0001',
      name: 'Laptop',
      category: 'IT',
      amount: 1000,
      amountWithTax: 1180,
      condition: 'A',
    });
    expect(r).toMatchObject({ title: 'IT-0001 – Laptop', entityVersion: 1, ownerUserId: A.adminId, version: 1 });
    const opt = await req('post', '/entities/asset/records', admin, {
      data: { assetTag: 'IT-0002', name: 'X', category: 'IT', amount: 1, condition: 'Z' },
    }).expect(400);
    expect(opt.body.error.details[0]).toMatchObject({ path: 'condition', code: 'OPTION' });
    const dup = await req('post', '/entities/asset/records', admin, {
      data: { assetTag: 'it-0001 ', name: 'Other', category: 'IT', amount: 5 },
    }).expect(400);
    expect(dup.body.error.details).toEqual([expect.objectContaining({ path: 'assetTag', code: 'PATTERN' })]);
    const dup2 = await req('post', '/entities/asset/records', admin, {
      data: { assetTag: 'IT-0001', name: 'Other', category: 'IT', amount: 5 },
    }).expect(400);
    expect(dup2.body.error.details).toEqual([expect.objectContaining({ path: 'assetTag', code: 'UNIQUE' })]);
    // update merges, recomputes, version check
    const up = await req('patch', `/entities/asset/records/${r.id}`, admin, {
      data: { amount: 2000 },
      version: 1,
    }).expect(200);
    expect(up.body.data.data.amountWithTax).toBe(2360);
    expect(up.body.data.version).toBe(2);
    const stale = await req('patch', `/entities/asset/records/${r.id}`, admin, {
      data: { amount: 1 },
      version: 1,
    }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    // vehicle with registration, node, assigned owner (field employee)
    const v = await req('post', '/entities/asset/records', admin, {
      data: { assetTag: 'VH-0001', name: 'Van', category: 'VEHICLE', registration: 'MH12AB1234', amount: 500000 },
      ownerUserId: A.userId,
    }).expect(201);
    expect(v.body.data.ownerUserId).toBe(A.userId);
    // list, search, filter, keyset paging
    const all = await req('get', '/entities/asset/records?limit=1', admin).expect(200);
    expect(all.body.data).toHaveLength(1);
    expect(all.body.pagination.hasMore).toBe(true);
    const next = await req(
      'get',
      `/entities/asset/records?limit=1&cursor=${all.body.pagination.nextCursor}`,
      admin,
    ).expect(200);
    expect(next.body.data[0].id).not.toBe(all.body.data[0].id);
    const s = await req('get', '/entities/asset/records?search=van', admin).expect(200);
    expect(s.body.data.map((x: { title: string }) => x.title)).toEqual(['VH-0001 – Van']);
    const f = await req('get', '/entities/asset/records?f.category=IT', admin).expect(200);
    expect(f.body.data).toHaveLength(1);
    await req('get', '/entities/asset/records?f.amount=1', admin).expect(400);
    // delete releases the unique value
    await req('delete', `/entities/asset/records/${r.id}`, admin, { version: 2, reason: 'sold' }).expect(200);
    await req('get', `/entities/asset/records/${r.id}`, admin).expect(404);
    await req('post', '/entities/asset/records', admin, {
      data: { assetTag: 'IT-0001', name: 'Laptop 2', category: 'IT', amount: 900 },
    }).expect(201);
  });

  it('scope + channel: field employee sees own records only, cannot delete on mobile, other tenant cannot see', async () => {
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', [
      'entity.asset.view',
      'entity.asset.update',
      'entity.asset.delete',
    ]);
    const field: Session = await login(h, A.code);
    const list = await req('get', '/entities/asset/records', field).expect(200);
    expect(list.body.data.map((x: { title: string }) => x.title)).toEqual(['VH-0001 – Van']); // owner = field user
    const mine = list.body.data[0];
    const others = await h.owner.entityRecord.findFirstOrThrow({
      where: { tenantId: A.tenantId, title: 'IT-0001 – Laptop 2' },
    });
    await req('get', `/entities/asset/records/${others.id}`, field).expect(404);
    const del = await req('delete', `/entities/asset/records/${mine.id}`, field, { version: mine.version }).expect(403);
    expect(del.body.error.code).toBe('CHANNEL_NOT_ALLOWED');
    await req('post', '/entities/asset/records', field, { data: {} }).expect(403);
    // published definitions for the phone (can flags)
    const defs = await req('get', '/entities', field).expect(200);
    expect(defs.body.data[0]).toMatchObject({
      key: 'asset',
      can: { view: true, create: false, update: true, delete: false },
    });
    // manager (subtree scope) sees the field employee's record once granted
    await grantToRole(h, A.tenantId, 'MANAGER', ['entity.asset.view']);
    const mgr = await webLogin(h, A.code, MGR_MOBILE, DEMO_PASSWORD);
    const ml = await req('get', '/entities/asset/records', mgr).expect(200);
    expect(ml.body.data.map((x: { id: string }) => x.id)).toContain(mine.id);
    // tenant B: no such entity, ids of A not found
    await req('get', '/entities/asset/records', adminB).expect(403);
    await grantToRole(h, B.tenantId, 'ORG_ADMIN', ['entity.asset.view']);
    const bAdmin = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    // the key is unknown in B's catalogue → never granted (403), the record is never reachable
    await req('get', `/entities/asset/records/${mine.id}`, bAdmin).expect(403);
    // navigation item per active entity
    const nav = (await req('get', '/me/navigation?surface=WEB_ORG', admin).expect(200)).body.data as {
      key: string;
      children: { key: string; route: string }[];
    }[];
    const records = nav.find((n) => n.key === 'org.records')!;
    expect(records.children).toEqual([
      expect.objectContaining({ key: 'org-records-asset', route: '/org/records/asset' }),
    ]);
  });

  it('relations, CSV export, import job (dry run, errors, write), breaking-change publish, deactivate', async () => {
    const rec = (await req('get', '/entities/asset/records?search=Laptop', admin).expect(200)).body.data[0];
    const rel = await req('post', `/entities/asset/records/${rec.id}/relations`, admin, {
      relationKey: 'location',
      toId: A.customerIds[0],
    }).expect(201);
    expect(rel.body.data.toTitle).toBeTruthy();
    const one = await req('post', `/entities/asset/records/${rec.id}/relations`, admin, {
      relationKey: 'location',
      toId: A.customerIds[1],
    }).expect(409);
    expect(one.body.error.details.reason).toBe('RELATION_EXISTS');
    await req('post', `/entities/asset/records/${rec.id}/relations`, admin, {
      relationKey: 'location',
      toId: randomUUID(),
    }).expect(400);
    expect((await req('get', `/entities/asset/records/${rec.id}/relations`, admin).expect(200)).body.data).toHaveLength(
      1,
    );

    const csv = await req('get', '/entities/asset/records/export.csv', admin).expect(200);
    expect(csv.text.split('\r\n')[0]).toContain('assetTag');
    const file = 'assetTag,name,category,amount\nIT-0100,Phone,IT,100\nIT-0101,Tablet,IT,200\n';
    const dry = await req('post', '/entities/asset/imports', admin, { csv: file });
    expect(dry.body.error ?? null).toBeNull();
    expect(dry.body.data).toMatchObject({ status: 'DONE', dryRun: true, result: { rows: 2, created: 2, errors: [] } });
    expect(await h.owner.entityRecord.count({ where: { tenantId: A.tenantId, title: { startsWith: 'IT-010' } } })).toBe(
      0,
    );
    const bad = await req('post', '/entities/asset/imports', admin, {
      csv: 'assetTag,name,category,amount\nIT-0100,Phone,IT,100\nIT-0100,Dup,IT,1\nbad,,CAR,x\n',
      dryRun: false,
    }).expect(201);
    expect(bad.body.data.dryRun).toBe(true);
    expect(
      bad.body.data.result.errors.map(
        (e: { row: number; path: string; code: string }) => `${e.row}:${e.path}:${e.code}`,
      ),
    ).toEqual(
      expect.arrayContaining(['3:assetTag:UNIQUE', '4:assetTag:PATTERN', '4:name:REQUIRED', '4:category:OPTION']),
    );
    const job = await req('get', `/entities/asset/imports/${bad.body.data.id}`, admin).expect(200);
    expect(job.body.data.result.errors.length).toBeGreaterThan(2);
    const ok = await req('post', '/entities/asset/imports', admin, { csv: file, dryRun: false }).expect(201);
    expect(ok.body.data.result.created).toBe(2);
    await req('post', '/entities/asset/imports', admin, { csv: 'nope\n1', dryRun: true }).expect(400);

    // breaking change: a new required field on an entity with records
    const e = (await studio('get', '/asset').expect(200)).body.data;
    const def = {
      ...ASSET_DEFINITION,
      schema: {
        ...ASSET_DEFINITION.schema,
        fields: [...ASSET_DEFINITION.schema.fields, { key: 'serial', type: 'text', required: true }],
      },
    };
    const saved = await studio('patch', '/asset', { definition: def, version: e.version, reason: 'serials' }).expect(
      200,
    );
    const blocked = await studio('post', '/asset/publish', { version: saved.body.data.version, reason: 'v2' }).expect(
      409,
    );
    expect(blocked.body.error.details.reason).toBe('BREAKING_CHANGES');
    expect(blocked.body.error.details.breaking).toEqual([{ key: 'serial', reason: 'NEW_REQUIRED' }]);
    const v2 = await studio('post', '/asset/publish', {
      version: saved.body.data.version,
      reason: 'v2',
      acceptBreaking: true,
    }).expect(201);
    expect(v2.body.data.toVersion).toBe(2);
    expect(v2.body.data.impact.records).toBeGreaterThan(0);
    // old records stay readable; an update must now satisfy v2
    const upd = await req('patch', `/entities/asset/records/${rec.id}`, admin, {
      data: { name: 'Laptop 3' },
      version: rec.version,
    }).expect(400);
    expect(upd.body.error.details[0]).toMatchObject({ path: 'serial', code: 'REQUIRED' });
    // deactivate: records API 404, permissions inactive
    const cur = (await studio('get', '/asset').expect(200)).body.data;
    await studio('post', '/asset/deactivate', { version: cur.version, reason: 'pause' }).expect(201);
    await req('get', '/entities/asset/records', admin).expect(403);
    const tp = await h.owner.tenantPermission.findMany({ where: { tenantId: A.tenantId, entityKey: 'asset' } });
    expect(tp.every((p) => !p.isActive)).toBe(true);
    const again = (await studio('get', '/asset').expect(200)).body.data;
    await studio('post', '/asset/activate', { version: again.version, reason: 'resume' }).expect(201);
    await req('get', '/entities/asset/records', admin).expect(200);
    // versions are append-only for the API role
    const client = new pg.Client({ connectionString: inject('appUrl') });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A.tenantId]);
      await expect(client.query(`UPDATE dynamic_entity_versions SET reason = 'x'`)).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });

  it('custom fields: customer schema published, sync push validates customData, user custom data via admin API', async () => {
    await req('put', '/admin/custom-fields/customer', admin, {
      schema: {
        schemaVersion: 1,
        fields: [
          { key: 'gst', type: 'text', regex: '[0-9A-Z]{15}' },
          { key: 'tier', type: 'dropdown', options: 'master:customer_category', required: true },
        ],
      },
      version: 0,
      reason: 'GST',
    }).expect(200);
    const stale = await req('put', '/admin/custom-fields/customer', admin, {
      schema: { schemaVersion: 1, fields: [] },
      version: 0,
      reason: 'r',
    }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const list = (await req('get', '/admin/custom-fields', admin).expect(200)).body.data as {
      target: string;
      version: number;
      wired: boolean;
    }[];
    expect(list.find((x) => x.target === 'customer')).toMatchObject({ version: 1, wired: true });
    const field = await login(h, A.code);
    const pub = await req('get', '/custom-fields/customer', field).expect(200);
    expect(pub.body.data.version).toBe(1);
    const push = (payload: object) =>
      h
        .http()
        .post(`${api}/mobile/sync/push`)
        .set(field.headers)
        .send({
          operations: [
            {
              operationId: randomUUID(),
              entity: 'customer',
              entityId: randomUUID(),
              op: 'CREATE',
              payload,
              clientTime: new Date().toISOString(),
              baseVersion: null,
            },
          ],
        });
    const bad = await push({ name: 'Shop 1', customData: { gst: 'x' } }).expect(200);
    expect(bad.body.data.results[0].status).toBe('REJECTED');
    expect(bad.body.data.results[0].error.message).toContain('customData.gst');
    const ok = await push({ name: 'Shop 2', customData: { gst: '27ABCDE1234F1Z5', tier: 'A', extra: 1 } }).expect(200);
    expect(ok.body.data.results[0].status).toBe('ACCEPTED');
    expect(ok.body.data.results[0].serverRecord.customData).toEqual({ gst: '27ABCDE1234F1Z5', tier: 'A' });
    // users
    await req('put', '/admin/custom-fields/user', admin, {
      schema: {
        schemaVersion: 1,
        fields: [{ key: 'bloodGroup', type: 'dropdown', options: [{ value: 'A+' }, { value: 'O+' }] }],
      },
      version: 0,
      reason: 'safety',
    }).expect(200);
    const u = (await req('get', `/admin/users/${A.userId}`, admin).expect(200)).body.data;
    const bu = await req('patch', `/admin/users/${A.userId}`, admin, {
      customData: { bloodGroup: 'B-' },
      version: u.version,
      reason: 'r',
    }).expect(400);
    expect(bu.body.error.details[0].path).toBe('customData.bloodGroup');
    const gu = await req('patch', `/admin/users/${A.userId}`, admin, {
      customData: { bloodGroup: 'O+' },
      version: u.version,
      reason: 'r',
    }).expect(200);
    expect(gu.body.data.customData).toEqual({ bloodGroup: 'O+' });
  });

  it('entitlement: a plan without dynamic_entities → 403; limit max_custom_entities enforced', async () => {
    const C = await seedTestTenant(h, 'ENC', { planKey: 'GROWTH' });
    const ca = await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD);
    const r = await req('get', '/admin/studio/entities', ca).expect(403);
    // the studio key belongs to module dynamic_entities: not granted on this plan
    expect(['FORBIDDEN', 'MODULE_NOT_ENABLED']).toContain(r.body.error.code);
    const D = await seedTestTenant(h, 'END', { planKey: 'PROFESSIONAL' });
    const da = await webLogin(h, D.code, D.adminEmail, DEMO_PASSWORD);
    const plan = await h.owner.subscriptionPlan.findUniqueOrThrow({ where: { key: 'PROFESSIONAL' } });
    const ent = await h.owner.planEntitlement.findFirstOrThrow({
      where: { planId: plan.id, featureKey: 'max_custom_entities' },
    });
    expect(ent.limitValue).toBe(20);
    await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: D.tenantId, featureKey: 'max_custom_entities', limitValue: 1 },
    });
    await h.owner.tenant.update({ where: { id: D.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await req('post', '/admin/studio/entities', da, {
      key: 'one',
      labels: { en: 'One' },
      pluralLabels: { en: 'Ones' },
      reason: 'r',
    }).expect(201);
    const over = await req('post', '/admin/studio/entities', da, {
      key: 'two',
      labels: { en: 'Two' },
      pluralLabels: { en: 'Twos' },
      reason: 'r',
    }).expect(409);
    expect(over.body.error.code).toBe('QUOTA_EXCEEDED');
  });
});
