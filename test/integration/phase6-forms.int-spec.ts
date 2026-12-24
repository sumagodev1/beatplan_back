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

const SURVEY = {
  schemaVersion: 1,
  fields: [
    { key: 'shelfShare', type: 'number', labels: { en: 'Shelf share %' }, required: true, min: 0, max: 100 },
    { key: 'competitor', type: 'checkbox', labels: { en: 'Competitor present' } },
    {
      key: 'competitorName',
      type: 'text',
      required: true,
      visibleIf: { '==': [{ var: 'competitor' }, true] },
    },
    { key: 'category', type: 'dropdown', options: 'master:customer_category' },
  ],
};

describeDb('Phase 6 — forms: studio, published forms, submissions (§3)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;

  const req = (
    method: 'get' | 'post' | 'patch',
    path: string,
    s: { headers: Record<string, string> },
    body?: object,
  ) => {
    const r = h.http()[method](`${api}${path}`).set(s.headers);
    return body ? r.send(body) : r;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'FMA');
    B = await seedTestTenant(h, 'FMB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', ['form.submission.create']);
    await grantToRole(h, A.tenantId, 'MANAGER', ['form.submission.view']);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', ['form.submission.create']);
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('studio: checked drafts, publish with diff, published schema for clients, deactivate', async () => {
    const bad = await req('post', '/admin/studio/forms', admin, {
      key: 'shelf_audit',
      labels: { en: 'Shelf audit' },
      schema: { schemaVersion: 1, fields: [{ key: 'x', type: 'text', visibleIf: { eval: [1] } }] },
      reason: 'r',
    }).expect(400);
    expect(bad.body.error.details[0].path).toBe('schema.fields.0.visibleIf.eval');
    await req('post', '/admin/studio/forms', admin, {
      key: 'about_asset',
      labels: { en: 'X' },
      purpose: 'entity',
      entityKey: 'nope',
      reason: 'r',
    }).expect(400);
    const c = await req('post', '/admin/studio/forms', admin, {
      key: 'shelf_audit',
      labels: { en: 'Shelf audit', hi: 'शेल्फ ऑडिट' },
      schema: SURVEY,
      reason: 'merchandising',
    }).expect(201);
    expect(c.body.data).toMatchObject({ status: 'DRAFT', purpose: 'custom', publishedVersion: null });
    await req('post', '/admin/studio/forms', admin, { key: 'shelf_audit', labels: { en: 'X' }, reason: 'r' }).expect(
      409,
    );
    await req('get', '/forms/shelf_audit/published', admin).expect(404);
    const dry = await req('post', '/admin/studio/forms/shelf_audit/publish', admin, {
      version: c.body.data.version,
      reason: 'go',
      dryRun: true,
    }).expect(201);
    expect(dry.body.data.diff.added).toEqual(['shelfShare', 'competitor', 'competitorName', 'category']);
    const pub = await req('post', '/admin/studio/forms/shelf_audit/publish', admin, {
      version: c.body.data.version,
      reason: 'go',
    }).expect(201);
    expect(pub.body.data.form).toMatchObject({ status: 'ACTIVE', publishedVersion: 1 });
    const p = await req('get', '/forms/shelf_audit/published', field).expect(200);
    expect(p.body.data).toMatchObject({ key: 'shelf_audit', version: 1, purpose: 'custom' });
    expect(p.body.data.schema.fields).toHaveLength(4);
    const list = await req('get', '/forms?purpose=custom', field).expect(200);
    expect(list.body.data.map((f: { key: string }) => f.key)).toEqual(['shelf_audit']);
    const audit = await h.owner.auditLog.findMany({ where: { tenantId: A.tenantId, entity: 'form_definition' } });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['form.created', 'form.published']));
  });

  it('submissions: engine validation, hidden values stripped, idempotent, older version kept', async () => {
    const opId = randomUUID();
    const bad = await req('post', '/forms/shelf_audit/submissions', field, {
      operationId: randomUUID(),
      values: { shelfShare: 120, competitor: true },
    }).expect(400);
    expect(bad.body.error.details.map((e: { path: string; code: string }) => `${e.path}:${e.code}`).sort()).toEqual([
      'competitorName:REQUIRED',
      'shelfShare:MAX',
    ]);
    const ok = await req('post', '/forms/shelf_audit/submissions', field, {
      operationId: opId,
      values: { shelfShare: 40, competitor: false, competitorName: 'stale', category: 'A', extra: 1 },
      customerId: A.customerIds[0],
    }).expect(201);
    expect(ok.body.data).toMatchObject({
      formKey: 'shelf_audit',
      formVersion: 1,
      data: { shelfShare: 40, competitor: false, category: 'A' },
      submittedBy: A.userId,
      customerId: A.customerIds[0],
    });
    const again = await req('post', '/forms/shelf_audit/submissions', field, {
      operationId: opId,
      values: { shelfShare: 40, competitor: false, competitorName: 'stale', category: 'A', extra: 1 },
      customerId: A.customerIds[0],
    }).expect(201);
    expect(again.body.data.id).toBe(ok.body.data.id);
    const reuse = await req('post', '/forms/shelf_audit/submissions', admin, { operationId: opId, values: {} }).expect(
      409,
    );
    expect(reuse.body.error.details.reason).toBe('OPERATION_ID_REUSED');

    // v2 adds a required field; a phone still on v1 can submit against v1
    const f = (await req('get', '/admin/studio/forms/shelf_audit', admin).expect(200)).body.data;
    const v2 = { ...SURVEY, fields: [...SURVEY.fields, { key: 'photoTaken', type: 'checkbox', required: true }] };
    const saved = await req('patch', '/admin/studio/forms/shelf_audit', admin, {
      schema: v2,
      version: f.version,
      reason: 'v2',
    }).expect(200);
    await req('post', '/admin/studio/forms/shelf_audit/publish', admin, {
      version: saved.body.data.version,
      reason: 'v2',
    }).expect(201);
    const old = await req('post', '/forms/shelf_audit/submissions', field, {
      operationId: randomUUID(),
      formVersion: 1,
      values: { shelfShare: 10 },
    }).expect(201);
    expect(old.body.data.formVersion).toBe(1);
    const cur = await req('post', '/forms/shelf_audit/submissions', field, {
      operationId: randomUUID(),
      values: { shelfShare: 10 },
    }).expect(400);
    expect(cur.body.error.details[0]).toMatchObject({ path: 'photoTaken', code: 'REQUIRED' });
    await req('post', '/forms/shelf_audit/submissions', field, {
      operationId: randomUUID(),
      formVersion: 9,
      values: {},
    }).expect(404);
  });

  it('submission lists are scoped by the submitter; channel + permission + tenant isolation', async () => {
    await req('get', '/forms/shelf_audit/submissions', field).expect(403); // no view permission
    const mgr = await webLogin(h, A.code, MGR_MOBILE, DEMO_PASSWORD);
    const ml = await req('get', '/forms/shelf_audit/submissions?limit=1', mgr).expect(200);
    expect(ml.body.data[0].submittedBy).toBe(A.userId);
    expect(ml.body.pagination.hasMore).toBe(true);
    const next = await req(
      'get',
      `/forms/shelf_audit/submissions?limit=5&cursor=${ml.body.pagination.nextCursor}`,
      mgr,
    ).expect(200);
    expect(next.body.data).toHaveLength(1);
    const one = await req('get', `/forms/submissions/${ml.body.data[0].id}`, admin).expect(200);
    expect(one.body.data.submittedByName).toBeTruthy();
    // admin's own submission is not in the manager's reporting scope
    const mine = await req('post', '/forms/shelf_audit/submissions', admin, {
      operationId: randomUUID(),
      values: { shelfShare: 1, photoTaken: true },
    }).expect(201);
    await req('get', `/forms/submissions/${mine.body.data.id}`, mgr).expect(404);
    // tenant B: form unknown, submission id unknown
    const adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    await req('get', '/admin/studio/forms/shelf_audit', adminB).expect(404);
    await grantToRole(h, B.tenantId, 'ORG_ADMIN', ['form.submission.view']);
    const adminB2 = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    await req('get', `/forms/submissions/${mine.body.data.id}`, adminB2).expect(404);
    // submissions are append-only for the API role
    const client = new pg.Client({ connectionString: inject('appUrl') });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A.tenantId]);
      await expect(client.query(`UPDATE form_submissions SET data = '{}'`)).rejects.toThrow(/permission denied/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
    // deactivated form: no published schema, no new submissions
    const f = (await req('get', '/admin/studio/forms/shelf_audit', admin).expect(200)).body.data;
    await req('post', '/admin/studio/forms/shelf_audit/deactivate', admin, {
      version: f.version,
      reason: 'pause',
    }).expect(201);
    await req('get', '/forms/shelf_audit/published', field).expect(404);
    await req('post', '/forms/shelf_audit/submissions', field, { operationId: randomUUID(), values: {} }).expect(404);
  });
});
