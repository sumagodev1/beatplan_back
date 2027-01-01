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

const api = '/api/v1';
type S = { headers: Record<string, string> };
type Value = { id: string; code: string; sortOrder: number; version: number; active: boolean };
type Detail = { path: string; code: string; params?: Record<string, unknown> };

/**
 * Configuration API edge cases (PHASE6_CONTRACT §1, §11.2, §11.3 custom fields, §11.8.5 error shape, §11.9.1–2):
 * value-level optimistic locking, value input checks, reorder with repeated ids, the form-filling master endpoint
 * (inactive values hidden, order, query checks, tenant isolation), terminology error paths and language fallback,
 * custom-field targets, schema checks, permissions and tenant isolation.
 */
describeDb('Phase 6 — masters, terminology and custom-field API edge cases', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let manager: WebSession;
  let field: Session;
  const get = (path: string, s: S = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const send = (method: 'post' | 'patch' | 'put' | 'delete', path: string, body: object, s: S = admin) =>
    h.http()[method](`${api}${path}`).set(s.headers).send(body);
  const codes = (body: { error: { details: Detail[] } }) => body.error.details.map((d) => `${d.path}:${d.code}`);

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'CFA');
    B = await seedTestTenant(h, 'CFB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
    await send('post', '/admin/masters', { key: 'shelf_type', labels: { en: 'Shelf type' }, reason: 'audit' }).expect(
      201,
    );
    for (const [code, sortOrder] of [
      ['WALL', 30],
      ['GONDOLA', 10],
      ['COUNTER', 20],
    ] as const)
      await send('post', '/admin/masters/shelf_type/values', {
        code,
        labels: { en: code },
        sortOrder,
        reason: 'r',
      }).expect(201);
  });
  afterAll(async () => h.close());

  it('values: stale version → 409 with the current version; invalid code / color / metadata / unknown parent → 400', async () => {
    const vals = (await get('/admin/masters/shelf_type/values').expect(200)).body.data as Value[];
    const wall = vals.find((v) => v.code === 'WALL')!;
    await send('patch', `/admin/masters/shelf_type/values/${wall.id}`, {
      labels: { en: 'Wall bay' },
      version: wall.version,
      reason: 'r',
    }).expect(200);
    const stale = await send('patch', `/admin/masters/shelf_type/values/${wall.id}`, {
      labels: { en: 'Wall' },
      version: wall.version,
      reason: 'r',
    }).expect(409);
    expect(stale.body.error.details).toMatchObject({ reason: 'VERSION_CONFLICT', currentVersion: wall.version + 1 });
    const staleDelete = await send('delete', `/admin/masters/shelf_type/values/${wall.id}`, {
      version: wall.version,
      reason: 'r',
    }).expect(409);
    expect(staleDelete.body.error.details.reason).toBe('VERSION_CONFLICT');

    const add = (body: object) => send('post', '/admin/masters/shelf_type/values', { reason: 'r', ...body });
    const badCode = await add({ code: '-bad', labels: { en: 'x' } }).expect(400);
    expect(badCode.body.error.code).toBe('VALIDATION_FAILED');
    await add({ code: 'X'.repeat(65), labels: { en: 'x' } }).expect(400);
    await add({ code: 'RED', labels: { en: 'x' }, color: 'red' }).expect(400);
    await add({ code: 'RED', labels: { en: 'x' }, color: '#FF000' }).expect(400);
    await add({ code: 'BIG', labels: { en: 'x' }, metadata: { blob: 'x'.repeat(5000) } }).expect(400);
    await add({ code: 'ARR', labels: { en: 'x' }, metadata: [1, 2] }).expect(400);
    const parent = await add({ code: 'KID', labels: { en: 'x' }, parentValueId: wall.id }).expect(400);
    expect(codes(parent.body)).toEqual(['parentValueId:NOT_ALLOWED']);
    const ok = await add({
      code: 'END_CAP',
      labels: { en: 'End cap' },
      color: '#22AA44',
      metadata: { depth: 2 },
    }).expect(201);
    expect(ok.body.data).toMatchObject({ code: 'END_CAP', color: '#22AA44', metadata: { depth: 2 }, active: true });
    // default sort order: after the last value (+10)
    expect(ok.body.data.sortOrder).toBe(40);
  });

  it('reorder: repeated or foreign ids → 400; ids not sent keep their relative order after the sent ones', async () => {
    const vals = (await get('/admin/masters/shelf_type/values').expect(200)).body.data as Value[];
    const byCode = Object.fromEntries(vals.map((v) => [v.code, v.id]));
    await send('post', '/admin/masters/shelf_type/values/reorder', {
      ids: [byCode.WALL, byCode.WALL],
      reason: 'r',
    }).expect(400);
    const foreign = (await get('/admin/masters/customer_category/values').expect(200)).body.data as Value[];
    await send('post', '/admin/masters/shelf_type/values/reorder', { ids: [foreign[0]!.id], reason: 'r' }).expect(400);
    const r = await send('post', '/admin/masters/shelf_type/values/reorder', {
      ids: [byCode.END_CAP, byCode.WALL],
      reason: 'end caps first',
    }).expect(201);
    expect((r.body.data as Value[]).map((v) => `${v.code}:${v.sortOrder}`)).toEqual([
      'END_CAP:10',
      'WALL:20',
      'GONDOLA:30',
      'COUNTER:40',
    ]);
  });

  it('form-filling endpoint: active values only, in sort order; key / query checks; other organizations never see the list', async () => {
    const vals = (await get('/admin/masters/shelf_type/values').expect(200)).body.data as Value[];
    const counter = vals.find((v) => v.code === 'COUNTER')!;
    await send('patch', `/admin/masters/shelf_type/values/${counter.id}`, {
      active: false,
      version: counter.version,
      reason: 'not used',
    }).expect(200);
    for (const s of [admin, manager, field] as S[]) {
      const opts = (await get('/masters/shelf_type/values', s).expect(200)).body.data;
      expect(opts).toMatchObject({ listKey: 'shelf_type', parentListKey: null });
      expect(opts.values.map((v: { code: string }) => v.code)).toEqual(['END_CAP', 'WALL', 'GONDOLA']);
    }
    // the editor still lists the inactive value (includeInactive defaults to the full list)
    const all = (await get('/admin/masters/shelf_type/values?includeInactive=true').expect(200)).body.data as Value[];
    expect(all.map((v) => v.code)).toContain('COUNTER');
    const inactiveHidden = (await get('/admin/masters/shelf_type/values?includeInactive=false').expect(200)).body
      .data as Value[];
    expect(inactiveHidden.map((v) => v.code)).not.toContain('COUNTER');

    await get('/masters/Shelf-Type/values', field).expect(404);
    await get('/masters/x/values', field).expect(404);
    await get('/masters/shelf_type/values?foo=1', field).expect(400);
    const noParent = await get(
      '/masters/shelf_type/values?parentValueId=00000000-0000-4000-8000-000000000000',
      field,
    ).expect(400);
    expect(codes(noParent.body)).toEqual(['parentValueId:NOT_ALLOWED']);
    await get('/masters/shelf_type/values', adminB).expect(404);
    await get('/admin/masters/shelf_type', adminB).expect(404);
  });

  it('terminology: unknown term path + code, all-empty labels reset, stale version, per-language fallback', async () => {
    const t0 = (await get('/admin/terminology').expect(200)).body.data as { version: number };
    const unknown = await send('put', '/admin/terminology', {
      terms: { not_a_term: { en: 'x' } },
      version: t0.version,
      reason: 'r',
    }).expect(400);
    expect(codes(unknown.body)).toEqual(['terms.not_a_term:UNKNOWN_TERM']);
    const set = await send('put', '/admin/terminology', {
      terms: { beat: { en: 'Run' }, route: { en: '', hi: '', mr: '' } },
      version: t0.version,
      reason: 'wording',
    }).expect(200);
    const terms = set.body.data.terms as {
      key: string;
      labels: Record<string, string> | null;
      effective: Record<string, string>;
    }[];
    expect(terms.find((x) => x.key === 'route')!.labels).toBeNull();
    expect(terms.find((x) => x.key === 'beat')!.labels).toMatchObject({ en: 'Run' });
    const stale = await send('put', '/admin/terminology', { terms: {}, version: t0.version, reason: 'r' }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');

    // hi: no Hindi override for `beat` → the English override, not the Sumago Hindi default (P11-B225)
    const en = (await get('/me/terminology?lang=en', field).expect(200)).body.data;
    const hi = (await get('/me/terminology?lang=hi', field).expect(200)).body.data;
    expect(en.terms.beat).toBe('Run');
    expect(en.version).toBe(set.body.data.version);
    expect(hi.labels.beat.en).toBe('Run');
    expect(hi.terms.beat).toBe('Run');
    expect(terms.find((x) => x.key === 'beat')).toMatchObject({ labels: { en: 'Run' }, effective: { hi: 'Run' } });
    expect(terms.find((x) => x.key === 'beat')!.labels!.hi).toBeUndefined();
    // B's organization is untouched
    const b = (await get('/me/terminology?lang=en', adminB).expect(200)).body.data;
    expect(b.terms.beat).not.toBe('Run');
  });

  it('custom fields: unknown target, schema issues with paths, first version 0, permissions, other organization', async () => {
    const schema = {
      schemaVersion: 1,
      fields: [{ key: 'gstNo', type: 'text', labels: { en: 'GST no.' }, regex: '[0-9A-Z]{15}' }],
    };
    await send('put', '/admin/custom-fields/spaceship', { schema, version: 0, reason: 'r' }).expect(404);
    await get('/custom-fields/spaceship', field).expect(404);
    const bad = await send('put', '/admin/custom-fields/customer', {
      schema: {
        schemaVersion: 1,
        fields: [
          { key: 'x', type: 'magic' },
          { key: 'y', type: 'dropdown', options: [] },
        ],
      },
      version: 0,
      reason: 'r',
    }).expect(400);
    expect(codes(bad.body)).toEqual(
      expect.arrayContaining(['schema.fields.0.type:UNKNOWN_TYPE', 'schema.fields.1.options:INVALID_OPTIONS']),
    );
    const notFirst = await send('put', '/admin/custom-fields/customer', { schema, version: 3, reason: 'r' }).expect(
      409,
    );
    expect(notFirst.body.error.details.reason).toBe('VERSION_CONFLICT');
    const v1 = await send('put', '/admin/custom-fields/customer', { schema, version: 0, reason: 'gst' }).expect(200);
    expect(v1.body.data).toMatchObject({ target: 'customer', version: 1, wired: true });
    const v2 = await send('put', '/admin/custom-fields/customer', { schema, version: 1, reason: 'same again' }).expect(
      200,
    );
    expect(v2.body.data.version).toBe(2);
    // manager: no org.custom_field.manage
    await send('put', '/admin/custom-fields/customer', { schema, version: 2, reason: 'r' }, manager).expect(403);
    await get('/admin/custom-fields', manager).expect(403);
    await get('/admin/custom-fields', field).expect(403);
    // the phone reads the published schema (portal.mobile.access)
    const phone = (await get('/custom-fields/customer', field).expect(200)).body.data;
    expect(phone).toMatchObject({ target: 'customer', version: 2 });
    expect(phone.schema.fields[0].key).toBe('gstNo');
    // another organization has its own (none)
    const other = (await get('/custom-fields/customer', adminB).expect(200)).body.data;
    expect(other.version).toBe(0);
    const list = (await get('/admin/custom-fields', adminB).expect(200)).body.data as {
      target: string;
      version: number;
    }[];
    expect(list.find((x) => x.target === 'customer')!.version).toBe(0);
  });
});
