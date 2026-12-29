import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const MGR_MOBILE = '9876543211';
type Value = { id: string; code: string; sortOrder: number; version: number; active: boolean; isSystem: boolean };

describeDb('Phase 6 — masters and terminology (§1)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;

  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}/admin${path}`).set(s.headers);
  const send = (method: 'post' | 'patch' | 'put' | 'delete', path: string, body: object, s: WebSession = admin) =>
    h.http()[method](`${api}/admin${path}`).set(s.headers).send(body);
  const values = async (key: string, s: WebSession = admin) =>
    (await get(`/masters/${key}/values`, s).expect(200)).body.data as Value[];

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'MSA');
    B = await seedTestTenant(h, 'MSB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('every D.2 list is seeded with en/hi/mr labels, system values and attributes', async () => {
    const lists = (await get('/masters').expect(200)).body.data as {
      key: string;
      valueCount: number;
      isSystem: boolean;
    }[];
    for (const k of [
      'customer_category',
      'visit_outcome',
      'missed_reason',
      'pending_visit_action',
      'task_category',
      'visit_purpose',
      'target_type',
      'visit_frequency',
      'attendance_status',
      'leave_type',
      'expense_type',
      'issue_type',
      'notification_event',
    ]) {
      const l = lists.find((x) => x.key === k);
      expect(l, k).toBeDefined();
      expect(l!.valueCount).toBeGreaterThan(2);
      expect(l!.isSystem).toBe(true);
    }
    const d = (await get('/masters/missed_reason').expect(200)).body.data as {
      values: (Value & { labels: Record<string, string>; metadata: Record<string, unknown> })[];
    };
    const other = d.values.find((v) => v.code === 'OTHER')!;
    expect(other.labels).toEqual({ en: 'Other', hi: 'अन्य', mr: 'इतर' });
    expect(other.metadata).toEqual({ remarkRequired: true });
    expect(other.isSystem).toBe(true);
    const cat = (await get('/masters/customer_category').expect(200)).body.data as {
      values: { code: string; color: string; metadata: { visitFrequency: string } }[];
    };
    expect(cat.values.find((v) => v.code === 'A')).toMatchObject({
      color: '#0F766E',
      metadata: { visitFrequency: 'WEEKLY' },
    });
  });

  it('list CRUD: create, duplicate, update with version, delete (system list refused, retired key)', async () => {
    const c = await send('post', '/masters', {
      key: 'competitor_brand',
      labels: { en: 'Competitor brand', hi: 'प्रतिस्पर्धी ब्रांड' },
      allowCustom: true,
      reason: 'market survey',
    }).expect(201);
    expect(c.body.data).toMatchObject({ key: 'competitor_brand', allowCustom: true, isSystem: false, values: [] });
    const dup = await send('post', '/masters', { key: 'competitor_brand', labels: { en: 'x' }, reason: 'r' }).expect(
      409,
    );
    expect(dup.body.error.code).toBe('DUPLICATE');
    await send('post', '/masters', { key: 'Bad-Key', labels: { en: 'x' }, reason: 'r' }).expect(400);
    await send('post', '/masters', { key: 'no_reason', labels: { en: 'x' } }).expect(400);
    const u = await send('patch', '/masters/competitor_brand', {
      labels: { en: 'Competitor brands' },
      version: 1,
      reason: 'plural',
    }).expect(200);
    expect(u.body.data.version).toBe(2);
    const stale = await send('patch', '/masters/competitor_brand', {
      labels: { en: 'x' },
      version: 1,
      reason: 'r',
    }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const sys = await send('delete', '/masters/missed_reason', { version: 1, reason: 'r' }).expect(409);
    expect(sys.body.error.details.reason).toBe('SYSTEM_LIST');
    await send('delete', '/masters/competitor_brand', { version: 2, reason: 'not needed' }).expect(200);
    await get('/masters/competitor_brand').expect(404);
    const retired = await send('post', '/masters', {
      key: 'competitor_brand',
      labels: { en: 'x' },
      reason: 'r',
    }).expect(409);
    expect(retired.body.error.details.reason).toBe('KEY_RETIRED');
    const audit = await h.owner.auditLog.findMany({
      where: { tenantId: A.tenantId, action: { startsWith: 'masters.list_' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual([
      'masters.list_created',
      'masters.list_updated',
      'masters.list_deleted',
    ]);
    expect(audit.every((a) => !!a.reason)).toBe(true);
  });

  it('values: add, update, deactivate, delete (system refused), reorder, config_version bumps, mobile pull sees it', async () => {
    const before = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const v = await send('post', '/masters/expense_type/values', {
      code: 'PARKING',
      labels: { en: 'Parking', hi: 'पार्किंग', mr: 'पार्किंग' },
      color: '#123456',
      metadata: { maxAmount: 200 },
      reason: 'new claim type',
    }).expect(201);
    expect(v.body.data).toMatchObject({ code: 'PARKING', isSystem: false, active: true, color: '#123456' });
    await send('post', '/masters/expense_type/values', { code: 'PARKING', labels: { en: 'x' }, reason: 'r' }).expect(
      409,
    );
    await send('post', '/masters/expense_type/values', {
      code: 'X',
      labels: { en: 'x' },
      color: 'red',
      reason: 'r',
    }).expect(400);
    const fuel = (await values('expense_type')).find((x) => x.code === 'FUEL')!;
    const sys = await send('delete', `/masters/expense_type/values/${fuel.id}`, {
      version: fuel.version,
      reason: 'r',
    }).expect(409);
    expect(sys.body.error.details.reason).toBe('SYSTEM_VALUE');
    const off = await send('patch', `/masters/expense_type/values/${fuel.id}`, {
      active: false,
      version: fuel.version,
      reason: 'company cars only',
    }).expect(200);
    expect(off.body.data.active).toBe(false);
    expect(
      (await get('/masters/expense_type/values?includeInactive=false').expect(200)).body.data.map((x: Value) => x.code),
    ).not.toContain('FUEL');
    const all = await values('expense_type');
    const order = [...all].reverse().map((x) => x.id);
    const r = await send('post', '/masters/expense_type/values/reorder', { ids: order, reason: 'alphabetical' }).expect(
      201,
    );
    expect((r.body.data as Value[]).map((x) => x.id)).toEqual(order);
    await send('post', '/masters/expense_type/values/reorder', { ids: [A.tenantId], reason: 'r' }).expect(400);
    const parking = (await values('expense_type')).find((x) => x.code === 'PARKING')!;
    await send('delete', `/masters/expense_type/values/${parking.id}`, {
      version: parking.version,
      reason: 'merged',
    }).expect(200);
    expect((await values('expense_type')).some((x) => x.code === 'PARKING')).toBe(false);
    // revived with the same id
    const back = await send('post', '/masters/expense_type/values', {
      code: 'PARKING',
      labels: { en: 'Parking' },
      reason: 'back',
    }).expect(201);
    expect(back.body.data.id).toBe(parking.id);
    const after = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    expect(after.configVersion).toBeGreaterThan(before.configVersion);
    // mobile pull: the inactive value comes with active=false, the new value with its labels
    const s = await login(h, A.code);
    const pulled: { record: { code: string; listKey: string; active: boolean } }[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const p = await h
        .http()
        .get(`${api}/mobile/sync/pull`)
        .query({ dataset: 'masters', ...(cursor ? { cursor } : {}) })
        .set(s.headers)
        .expect(200);
      pulled.push(...p.body.data.changes);
      cursor = p.body.data.nextCursor;
      if (!p.body.data.hasMore) break;
    }
    const fuelPulled = pulled.filter((c) => c.record.listKey === 'expense_type' && c.record.code === 'FUEL');
    expect(fuelPulled.at(-1)!.record.active).toBe(false);
    const catA = pulled.find((c) => c.record.listKey === 'customer_category' && c.record.code === 'A')!;
    expect(catA.record).toMatchObject({
      color: '#0F766E',
      metadata: { visitFrequency: 'WEEKLY' },
      parentValueId: null,
    });
  });

  it('CSV export → import round trip, dry run, row errors write nothing, dependent list via parent_code', async () => {
    const res = await get('/masters/leave_type/values/export.csv').expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const csv = res.text;
    expect(csv.split('\n')[0]).toContain(
      'code,label_en,label_hi,label_mr,color,active,sort_order,parent_code,metadata',
    );
    const same = await send('post', '/masters/leave_type/values/import', { csv, reason: 'round trip' }).expect(201);
    expect(same.body.data).toMatchObject({ created: 0, updated: 0, errors: [] });
    expect(same.body.data.unchanged).toBe(same.body.data.rows);
    const add = 'code,label_en,label_hi,active\nMATERNITY,Maternity,मातृत्व,true\nCASUAL,Casual leave,,true\n';
    const dry = await send('post', '/masters/leave_type/values/import', { csv: add, dryRun: true, reason: 'r' }).expect(
      201,
    );
    expect(dry.body.data).toMatchObject({ dryRun: true, created: 1, updated: 1 });
    expect((await values('leave_type')).some((v) => v.code === 'MATERNITY')).toBe(false);
    const bad = await send('post', '/masters/leave_type/values/import', {
      csv: `${add}bad code!,x\n,y\nMATERNITY,dup\n`,
      reason: 'r',
    }).expect(201);
    expect(bad.body.data.dryRun).toBe(true);
    expect(bad.body.data.errors.map((e: { row: number; code: string }) => `${e.row}:${e.code}`)).toEqual([
      '4:INVALID',
      '5:INVALID',
      '6:DUPLICATE',
    ]);
    expect((await values('leave_type')).some((v) => v.code === 'MATERNITY')).toBe(false);
    const ok = await send('post', '/masters/leave_type/values/import', { csv: add, reason: 'new types' }).expect(201);
    expect(ok.body.data).toMatchObject({ dryRun: false, created: 1, updated: 1 });
    expect((await values('leave_type')).find((v) => v.code === 'MATERNITY')).toMatchObject({
      active: true,
      isSystem: false,
    });
    const header = await send('post', '/masters/leave_type/values/import', { csv: 'name\nx', reason: 'r' }).expect(400);
    expect(header.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'header.code', code: 'MISSING_COLUMN' })]),
    );

    // dependent list: city → area
    await send('post', '/masters', { key: 'city', labels: { en: 'City' }, reason: 'r' }).expect(201);
    await send('post', '/masters/city/values', { code: 'PUNE', labels: { en: 'Pune' }, reason: 'r' }).expect(201);
    await send('post', '/masters', { key: 'area', labels: { en: 'Area' }, parentListKey: 'city', reason: 'r' }).expect(
      201,
    );
    const imp = await send('post', '/masters/area/values/import', {
      csv: 'code,label_en,parent_code\nKOTHRUD,Kothrud,PUNE\nX,Unknown,NAGPUR\n',
      reason: 'r',
    }).expect(201);
    expect(imp.body.data.errors).toEqual([expect.objectContaining({ row: 3, field: 'parent_code', code: 'UNKNOWN' })]);
    await send('post', '/masters/area/values/import', {
      csv: 'code,label_en,parent_code\nKOTHRUD,Kothrud,PUNE\n',
      reason: 'r',
    }).expect(201);
    const pune = (await values('city'))[0]!;
    const areas = (await get(`/masters/area/values?parentValueId=${pune.id}`).expect(200)).body.data as Value[];
    expect(areas.map((a) => a.code)).toEqual(['KOTHRUD']);
    // Mobile masters pull: dependent values carry the parent id AND code (2026-12-16).
    const phone = await login(h, A.code);
    const pulled: { record?: { listKey: string; code: string; parentValueId?: string; parentCode?: string } }[] = [];
    let cur: string | undefined;
    for (let i = 0; i < 30; i++) {
      const p = await h
        .http()
        .get(`${api}/mobile/sync/pull`)
        .query({ dataset: 'masters', ...(cur ? { cursor: cur } : {}) })
        .set(phone.headers)
        .expect(200);
      pulled.push(...p.body.data.changes);
      cur = p.body.data.nextCursor;
      if (!p.body.data.hasMore) break;
    }
    expect(pulled.find((c) => c.record?.listKey === 'area' && c.record.code === 'KOTHRUD')?.record).toMatchObject({
      parentValueId: pune.id,
      parentCode: 'PUNE',
    });
    const inUse = await send('delete', `/masters/city/values/${pune.id}`, {
      version: pune.version,
      reason: 'r',
    }).expect(409);
    expect(inUse.body.error.details.reason).toBe('VALUE_IN_USE');
    const listInUse = await send('delete', '/masters/city', { version: 1, reason: 'r' }).expect(409);
    expect(listInUse.body.error.details.reason).toBe('LIST_IN_USE');
  });

  it('visit purpose: photos and duration stay within what a phone can do; create, change and import (P11-C56)', async () => {
    const post = (metadata: Record<string, unknown>, code = 'DEEP_AUDIT') =>
      send('post', '/masters/visit_purpose/values', { code, labels: { en: 'Deep audit' }, metadata, reason: 'r' });
    for (const photoMin of [11, -1, 2.5, 'three']) {
      const r = await post({ photoMin }).expect(400);
      expect(r.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'metadata.photoMin', code: 'RANGE', params: { min: 0, max: 10, integer: true } }],
      });
    }
    // the minimum duration has the limits of the setting it overrides (policy_fields, data)
    const f = await h.owner.policyField.findUniqueOrThrow({ where: { path: 'visit.minDurationMin' } });
    const over = await post({ minDurationMin: Number(f.maxValue) + 1 }).expect(400);
    expect(over.body.error.details).toEqual([
      expect.objectContaining({
        path: 'metadata.minDurationMin',
        params: expect.objectContaining({ max: Number(f.maxValue) }),
      }),
    ]);
    expect((await values('visit_purpose')).some((v) => v.code === 'DEEP_AUDIT')).toBe(false);
    await post({ photoMin: 10, minDurationMin: Number(f.maxValue) }).expect(201);
    const made = (await values('visit_purpose')).find((v) => v.code === 'DEEP_AUDIT')!;
    const change = (body: object) =>
      send('patch', `/masters/visit_purpose/values/${made.id}`, { version: made.version, reason: 'r', ...body });
    const r = await change({ metadata: { photoMin: 12 } }).expect(400);
    expect(r.body.error.details).toEqual([expect.objectContaining({ path: 'metadata.photoMin' })]);
    // a value from before the rule: its other fields can still be changed
    await h.owner.masterValue.update({ where: { id: made.id }, data: { metadata: { photoMin: 12 } } });
    await change({ labels: { en: 'Deep audit 2' } }).expect(200);

    const file = (n: number) =>
      `code,label_en,metadata\nQUICK,Quick,"{""photoMin"":2}"\nLONG,Long,"{""photoMin"":${n}}"\n`;
    for (const dryRun of [true, false]) {
      const bad = await send('post', '/masters/visit_purpose/values/import', { csv: file(11), dryRun, reason: 'r' });
      expect(bad.status).toBe(201);
      expect(bad.body.data.errors).toEqual([
        expect.objectContaining({ row: 3, field: 'metadata.photoMin', code: 'RANGE' }),
      ]);
    }
    expect((await values('visit_purpose')).some((v) => v.code === 'QUICK')).toBe(false);
    const ok = await send('post', '/masters/visit_purpose/values/import', { csv: file(10), reason: 'r' }).expect(201);
    expect(ok.body.data).toMatchObject({ created: 2, errors: [] });
    // the same numbers in another list mean nothing to the server
    await send('post', '/masters/leave_type/values', {
      code: 'WITH_META',
      labels: { en: 'x' },
      metadata: { photoMin: 99 },
      reason: 'r',
    }).expect(201);
  });

  it('terminology: catalogue + overrides, unknown keys refused, version, reset to default, mobile dataset', async () => {
    const t = (await get('/terminology').expect(200)).body.data as {
      version: number;
      terms: { key: string; labels: Record<string, string> | null; effective: Record<string, string> }[];
    };
    expect(t.terms.find((x) => x.key === 'customer')!.effective.en).toBe('Outlet'); // seeded override
    expect(t.terms.find((x) => x.key === 'territory')!.labels).toBeNull();
    expect(t.terms.find((x) => x.key === 'territory')!.effective.en).toBe('Territory');
    const unknown = await send('put', '/terminology', {
      terms: { nope: { en: 'x' } },
      version: t.version,
      reason: 'r',
    }).expect(400);
    expect(unknown.body.error.details[0].path).toBe('terms.nope');
    const ok = await send('put', '/terminology', {
      terms: { customer: { en: 'Dealer', hi: 'डीलर' }, territory: { en: 'Zone' } },
      version: t.version,
      reason: 'industry wording',
    }).expect(200);
    expect(ok.body.data.version).toBe(t.version + 1);
    const terms = ok.body.data.terms as {
      key: string;
      labels: Record<string, string> | null;
      effective: Record<string, string>;
    }[];
    expect(terms.find((x) => x.key === 'customer')!.effective).toMatchObject({ en: 'Dealer', hi: 'डीलर' });
    expect(terms.find((x) => x.key === 'territory')!.effective.en).toBe('Zone');
    // "beat" override was not sent → back to the default
    expect(terms.find((x) => x.key === 'beat')!.labels).toBeNull();
    const stale = await send('put', '/terminology', { terms: {}, version: t.version, reason: 'r' }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const s = await login(h, A.code);
    const all: { deleted?: boolean; op?: string; record: { key: string; labels: Record<string, string> } | null }[] =
      [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const p = await h
        .http()
        .get(`${api}/mobile/sync/pull`)
        .query({ dataset: 'terminology', ...(cursor ? { cursor } : {}) })
        .set(s.headers)
        .expect(200);
      all.push(...p.body.data.changes);
      cursor = p.body.data.nextCursor;
      if (!p.body.data.hasMore) break;
    }
    expect(all.some((c) => c.record?.key === 'territory' && c.record.labels.en === 'Zone')).toBe(true);
    // tenant B unaffected
    const tb = (await get('/terminology', adminB).expect(200)).body.data as {
      terms: { key: string; effective: { en: string } }[];
    };
    expect(tb.terms.find((x) => x.key === 'customer')!.effective.en).toBe('Outlet');
  });

  it('authorization: manager without masters keys → 403; view-only key reads but cannot write; tenant isolation', async () => {
    const mgr = await webLogin(h, A.code, MGR_MOBILE, DEMO_PASSWORD);
    await get('/masters', mgr).expect(403);
    await send('put', '/terminology', { terms: {}, version: 1, reason: 'r' }, mgr).expect(403);
    const r = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'MANAGER' } });
    await h.owner.role.update({
      where: { id: r.id },
      data: { permissionKeys: [...r.permissionKeys, 'masters.list.view'] },
    });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    await get('/masters', mgr).expect(200);
    await send('post', '/masters', { key: 'zzz', labels: { en: 'x' }, reason: 'r' }, mgr).expect(403);
    // B's admin cannot see A's custom list; ids of A are not found in B
    const aVal = (await values('expense_type'))[0]!;
    await get('/masters/city', adminB).expect(404);
    await send(
      'patch',
      `/masters/expense_type/values/${aVal.id}`,
      { active: false, version: aVal.version, reason: 'r' },
      adminB,
    ).expect(404);
  });
});
