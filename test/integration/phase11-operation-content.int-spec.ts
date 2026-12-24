import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { logger } from '../../src/common/logging/logger.js';
import { act, newAsset, req, setupAsset, transition } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { grantToRole } from '../support/rbac.js';

const L = (en: string) => ({ en, hi: en, mr: en });

/**
 * P11-K43: the answer to a request got lost, the person corrects what they wrote and sends it under the same operation
 * id. It must never be answered with the first content as if the correction were saved.
 */
describeDb('Phase 11 — an operation id that comes back with other content', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  const reused = [409, 'CONFLICT', 'OPERATION_ID_REUSED', false];
  type Answer = {
    status: number;
    body: { error?: { code: string; details?: { reason?: string }; retryable: boolean } };
  };
  const refusal = (r: Answer) => [r.status, r.body.error?.code, r.body.error?.details?.reason, r.body.error?.retryable];

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'OPC');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await setupAsset(h, admin, { threshold: 5000 });
    const keys = ['view', 'create', 'update'].map((a) => `entity.asset.${a}`);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', [...keys, 'form.submission.create']);
    await grantToRole(h, A.tenantId, 'MANAGER', [...keys, 'approval.request.bulk_act']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h?.close());

  it('form submission: the corrected form is refused, the same one is the first result whatever the clock says', async () => {
    const schema = {
      schemaVersion: 1,
      fields: [
        { key: 'share', type: 'number', labels: L('Share'), required: true },
        { key: 'note', type: 'text', labels: L('Note') },
      ],
    };
    const form = { key: 'op_form', labels: L('Form'), schema, reason: 'r' };
    const { version } = (await req(h, 'post', '/admin/studio/forms', admin, form).expect(201)).body.data;
    await req(h, 'post', '/admin/studio/forms/op_form/publish', admin, { version, reason: 'go' }).expect(201);
    const operationId = randomUUID();
    const send = (body: object) => req(h, 'post', '/forms/op_form/submissions', field, { operationId, ...body });
    const first = await send({ values: { share: 10, note: 'a' }, clientTime: '2026-12-24T10:00:00Z' }).expect(201);
    const again = await send({ values: { note: 'a', share: 10 }, clientTime: '2026-12-24T10:05:00Z' }).expect(201);
    expect(again.body.data).toEqual(first.body.data);

    for (const body of [
      { values: { share: 40, note: 'a' } },
      { values: { share: 10 } },
      { values: { share: 10, note: 'a' }, customerId: A.customerIds[0] },
      { values: { share: 10, note: 'a' }, formVersion: 1 },
    ])
      expect(refusal(await send(body))).toEqual(reused);
    const rows = await h.owner.formSubmission.findMany({ where: { tenantId: A.tenantId, operationId } });
    expect(rows.map((r) => r.data)).toEqual([{ share: 10, note: 'a' }]);

    // a row from before the hash existed: nothing to compare, the id alone counts as before
    await h.owner.formSubmission.updateMany({ where: { operationId }, data: { contentHash: null } });
    expect((await send({ values: { share: 40 } }).expect(201)).body.data.id).toBe(first.body.data.id);
  });

  it('record step: another action or comment is refused; a version read again is no other content', async () => {
    const a = await newAsset(h, field, 100);
    const operationId = randomUUID();
    const send = (body: object) =>
      req(h, 'post', `/entities/asset/records/${a.id}/transitions`, field, { operationId, ...body });
    const step = { transition: 'issue', comment: 'For Asha' };
    const first = (await send({ ...step, version: a.version }).expect(201)).body.data;
    const again = (await send({ ...step, version: a.version + 1 }).expect(201)).body.data;
    expect(again).toMatchObject({ replayed: true, log: { id: first.log.id } });
    for (const body of [
      { transition: 'issue', comment: 'For Ravi' },
      { transition: 'retire', comment: 'For Asha' },
      { transition: 'issue' },
    ])
      expect(refusal(await send({ ...body, version: a.version + 1 }))).toEqual(reused);
    const now = await h.owner.entityRecord.findUniqueOrThrow({ where: { id: a.id } });
    expect([now.stateKey, now.version]).toEqual(['ISSUED', a.version + 1]);
  });

  it('approval decision: APPROVE is no answer to REJECT, alone and in a bulk call', async () => {
    const pending = async () => {
      const a = await newAsset(h, field, 9000);
      const t = await transition(h, field, a.id, 'issue', a.version).expect(201);
      return t.body.data.record.pendingApprovalRequestId as string;
    };
    const id = await pending();
    const operationId = randomUUID();
    await act(h, manager, id, 'APPROVE', 1, { operationId, comment: 'fine' }).expect(201);
    const again = await act(h, manager, id, 'APPROVE', 2, { operationId, comment: 'fine' }).expect(201);
    expect(again.body.data).toMatchObject({ status: 'APPROVED', replayed: true });
    expect(refusal(await act(h, manager, id, 'REJECT', 1, { operationId, comment: 'fine' }))).toEqual(reused);
    expect(refusal(await act(h, manager, id, 'APPROVE', 1, { operationId, comment: 'but' }))).toEqual(reused);

    const other = await pending();
    const items = [{ requestId: other, version: 1, operationId: randomUUID() }];
    const bulk = async (action: string) =>
      (await req(h, 'post', '/approvals/bulk', manager, { action, comment: 'x', items }).expect(201)).body.data
        .results as object[];
    expect(await bulk('APPROVE')).toMatchObject([{ ok: true, status: 'APPROVED' }]);
    expect(await bulk('APPROVE')).toMatchObject([{ ok: true, status: 'APPROVED' }]);
    expect(await bulk('REJECT')).toMatchObject([
      { ok: false, status: null, error: { code: 'CONFLICT', reason: 'OPERATION_ID_REUSED' } },
    ]);
  });

  it('issue and customer: created once per operationId, also after the key is forgotten', async () => {
    const forget = () => h.owner.idempotencyRecord.deleteMany({ where: { tenantId: A.tenantId } });
    const body = { title: 'Shutter broken', description: 'Front', operationId: randomUUID() };
    const raise = (b: object) => {
      const r = req(h, 'post', '/mobile/issues', field);
      return r.set('Idempotency-Key', randomUUID()).send(b);
    };
    const at = await Promise.all([raise(body), raise(body), raise(body)]);
    expect(at.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(at.map((r) => String(r.body.data.id))).size).toBe(1);
    await forget();
    expect((await raise(body).expect(200)).body.data.id).toBe(at[0].body.data.id);
    const issues = { tenantId: A.tenantId, title: { startsWith: 'Shutter' } };
    const changed = await raise({ ...body, title: 'Shutter and lock broken' });
    expect(refusal(changed)).toEqual([409, 'CONFLICT', 'CLIENT_ID_USED', false]);
    expect(await h.owner.issue.count({ where: issues })).toBe(1);
    expect(await h.owner.outboxEvent.count({ where: { tenantId: A.tenantId, eventType: 'issue.raised' } })).toBe(1);

    const shop = { name: `Opc Traders ${randomUUID()}`, operationId: 'web-form-1' };
    const create = (b: object) => req(h, 'post', '/admin/customers', admin, b);
    const first = (await create(shop).expect(200)).body.data;
    expect((await create(shop).expect(200)).body.data.id).toBe(first.id);
    expect(refusal(await create({ ...shop, city: 'Pune' }))).toEqual([409, 'CONFLICT', 'CLIENT_ID_USED', false]);
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, name: shop.name } })).toBe(1);
  });

  it('sync push: other content is a visible conflict that "keep mine" can send, a repetition is one as before', async () => {
    const warn = vi.spyOn(logger, 'warn');
    type Result = {
      status: string;
      serverVersion?: number;
      serverRecord?: Record<string, unknown>;
      error?: { code: string; details?: { reason?: string } };
    };
    const push = async (...operations: object[]) =>
      (await req(h, 'post', '/mobile/sync/push', field, { operations }).expect(200)).body.data.results as Result[];
    const payload = { name: `Sync shop ${randomUUID()}`, phone: '9811111111', lat: 19.9, lng: 73.7 };
    const op = syncOp({ entity: 'customer', op: 'CREATE', payload });
    const [first] = await push(op);
    expect(first).toMatchObject({ status: 'ACCEPTED' });

    // what the app changes in a waiting operation without a new id: the version it builds on
    const { name, ...rest } = payload;
    const [again] = await push({
      ...op,
      payload: { ...rest, name },
      baseVersion: 7,
      clientTime: '2026-12-24T10:00:00Z',
    });
    expect(again).toMatchObject({ status: 'DUPLICATE_ALREADY_PROCESSED', serverRecord: { name } });
    expect(again!.error).toBeUndefined();
    const told = () => warn.mock.calls.filter(([, text]) => String(text).includes('operation id used again'));
    expect(told()).toEqual([]);

    // the next operation of the same batch is not held back by it
    const next = syncOp({
      entity: 'customer',
      op: 'CREATE',
      payload: { name: 'Zenith Agro', phone: '9822222222', lat: 18.5, lng: 73.1 },
    });
    const [other, after] = await push({ ...op, payload: { ...payload, phone: '9833333333' } }, next);
    expect(other).toMatchObject({
      status: 'CONFLICT',
      serverVersion: first!.serverVersion,
      serverRecord: { id: op.entityId, phone: '9811111111' },
      error: { code: 'CONFLICT', details: { reason: 'OPERATION_ID_REUSED' } },
    });
    expect(after!.status).toBe('ACCEPTED');
    expect(told()).toHaveLength(1);
    expect(told()[0]![0]).toMatchObject({ operationId: op.operationId, entity: 'customer' });
    expect(JSON.stringify(told())).not.toContain('9833333333');

    // "keep mine" of the released app: a new id, UPDATE, on the server's version
    const mine = { ...op, operationId: randomUUID(), op: 'UPDATE', payload: { ...payload, phone: '9833333333' } };
    const [kept] = await push({ ...mine, baseVersion: other!.serverRecord!.version });
    expect(kept).toMatchObject({ status: 'ACCEPTED', serverRecord: { phone: '9833333333' } });
    warn.mockRestore();
  });
});
