import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * GAPS (web builder): a role with only form.submission.view reads the published forms and their schemas (to show
 * submissions with labels). Least privilege: published versions only — the current one, and an older one only when a
 * submission the viewer may read was made with it; never a draft, never a write; organization, entity and purpose
 * rules unchanged. form.submission.create keeps every published version.
 */
const api = '/api/v1';
const MGR = '9876543211';
const schema = (...keys: string[]) => ({
  schemaVersion: 1,
  fields: keys.map((key) => ({ key, type: 'text', labels: { en: key } })),
});

describeDb('Phase 10 — forms for a submissions viewer (form.submission.view alone)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let adminB: WebSession;
  let mgrId = '';

  const req = (method: 'get' | 'post' | 'patch', path: string, s: WebSession, body?: object) => {
    const r = h
      .http()
      [method](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() });
    return body ? r.send(body) : r;
  };
  /** A form published twice (v1, v2) with a newer unpublished draft; `submitV1`: one submission at v1 by the admin. */
  const twoVersions = async (key: string, submitV1: boolean) => {
    await req('post', '/admin/studio/forms', admin, {
      key,
      labels: { en: key },
      schema: schema('a'),
      reason: 'test',
    }).expect(201);
    await req('post', `/admin/studio/forms/${key}/publish`, admin, { version: 1, reason: 'v1' }).expect(201);
    if (submitV1)
      await req('post', `/forms/${key}/submissions`, admin, { operationId: randomUUID(), values: { a: 'x' } }).expect(
        201,
      );
    const f = (await req('get', `/admin/studio/forms/${key}`, admin).expect(200)).body.data;
    const s = await req('patch', `/admin/studio/forms/${key}`, admin, {
      schema: schema('a', 'b'),
      version: f.version,
      reason: 'v2',
    }).expect(200);
    await req('post', `/admin/studio/forms/${key}/publish`, admin, {
      version: s.body.data.version,
      reason: 'v2',
    }).expect(201);
    const g = (await req('get', `/admin/studio/forms/${key}`, admin).expect(200)).body.data;
    await req('patch', `/admin/studio/forms/${key}`, admin, {
      schema: schema('a', 'b', 'draft_only'),
      version: g.version,
      reason: 'draft',
    }).expect(200);
  };
  /** The manager's web session with exactly `permissionKeys` (data scope `scope`). */
  const as = async (permissionKeys: string[], scope: 'ORG' | 'OWN' = 'ORG'): Promise<WebSession> => {
    const role = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: `FV_${randomUUID().slice(0, 8).toUpperCase()}`,
        name: 'Form test role',
        permissionKeys,
        status: 'ACTIVE',
        dataScope: scope,
        calculatedChannel: 'WEB',
        confirmedChannel: 'WEB',
      },
    });
    await h.owner.userRole.deleteMany({ where: { tenantId: A.tenantId, userId: mgrId } });
    await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: mgrId, roleId: role.id } });
    await h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
    return webOtpLogin(h, A.code, MGR);
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'FVW');
    B = await seedTestTenant(h, 'FVX');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: MGR } })).id;
    await twoVersions('fv_used', true);
    await twoVersions('fv_unused', false);
  });
  afterAll(async () => h?.close());

  it('viewer: the list and the current schema (no draft); an older version only when a readable submission used it', async () => {
    const viewer = await as(['form.submission.view']);
    const list = (await req('get', '/forms', viewer).expect(200)).body.data as { key: string; version: number }[];
    expect(list.filter((f) => f.key.startsWith('fv_'))).toEqual([
      expect.objectContaining({ key: 'fv_unused', version: 2 }),
      expect.objectContaining({ key: 'fv_used', version: 2 }),
    ]);
    const cur = (await req('get', '/forms/fv_used/published', viewer).expect(200)).body.data;
    expect(cur.version).toBe(2);
    expect(cur.schema.fields.map((f: { key: string }) => f.key)).toEqual(['a', 'b']);
    expect(JSON.stringify(list)).not.toContain('draft_only');
    // v1 of the used form: a submission made with it is readable → allowed; the unused one → like a missing version
    expect((await req('get', '/forms/fv_used/published?version=1', viewer).expect(200)).body.data.version).toBe(1);
    const no = await req('get', '/forms/fv_unused/published?version=1', viewer).expect(404);
    expect(no.body.error.details).toMatchObject({ reason: 'FORM_VERSION_GONE' });
    await req('get', '/forms/fv_used/published?version=9', viewer).expect(404);
    // the submissions themselves, with their version
    const subs = (await req('get', '/forms/fv_used/submissions', viewer).expect(200)).body.data as {
      formVersion: number;
    }[];
    expect(subs.map((s) => s.formVersion)).toEqual([1]);
    // no write, no studio
    await req('post', '/forms/fv_used/submissions', viewer, { operationId: randomUUID(), values: { a: 'y' } }).expect(
      403,
    );
    await req('get', '/admin/studio/forms/fv_used', viewer).expect(403);
  });

  it('viewer with OWN scope: someone else’s v1 submission does not open v1', async () => {
    const own = await as(['form.submission.view'], 'OWN');
    await req('get', '/forms/fv_used/published', own).expect(200);
    const r = await req('get', '/forms/fv_used/published?version=1', own).expect(404);
    expect(r.body.error.details).toMatchObject({ reason: 'FORM_VERSION_GONE' });
  });

  it('creator: every published version (as before), never a draft', async () => {
    const creator = await as(['form.submission.create']);
    expect((await req('get', '/forms/fv_unused/published?version=1', creator).expect(200)).body.data.version).toBe(1);
    const cur = (await req('get', '/forms/fv_unused/published', creator).expect(200)).body.data;
    expect(cur.schema.fields.map((f: { key: string }) => f.key)).toEqual(['a', 'b']);
  });

  it('neither permission: both reads refused', async () => {
    const none = await as(['customer.record.view']);
    const l = await req('get', '/forms', none).expect(403);
    expect(l.body.error.code).toBe('FORBIDDEN');
    await req('get', '/forms/fv_used/published', none).expect(403);
  });

  it('another organization: its viewer sees none of these forms', async () => {
    const t = await h.owner.role.findFirstOrThrow({ where: { tenantId: B.tenantId, key: 'ORG_ADMIN' } });
    expect(t.permissionKeys).toContain('form.submission.view');
    const list = (await req('get', '/forms', adminB).expect(200)).body.data as { key: string }[];
    expect(list.filter((f) => f.key.startsWith('fv_'))).toEqual([]);
    await req('get', '/forms/fv_used/published', adminB).expect(404);
    await req('get', '/forms/fv_used/published?version=1', adminB).expect(404);
  });
});
