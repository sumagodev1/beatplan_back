import { randomUUID } from 'node:crypto';
import { ASSET_SCHEMA, ASSET_WORKFLOW, act, createRule } from '../support/approvals.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  seedTestTenant,
  syncOp,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { settled } from '../support/settled.js';

/**
 * Phase 10 step N.3 (PHASE10_CONTRACT §7.3, module B3): custom records and standalone forms offline on the phone —
 * sync entities `entity_record` / `form_submission`, pull dataset `entity_records`, the `mobileOffline` definition
 * flag, bootstrap `forms`, records sort (§7.2) and the M.2-#23 acceptance block.
 */
const api = '/api/v1';
const L = (en: string) => ({ en, hi: en, mr: en });
type S = { headers: Record<string, string> };
type Res = {
  operationId: string;
  status: string;
  serverVersion?: number;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Change = { entity: string; id: string; version: number; deleted: boolean; record?: Record<string, unknown> };

describeDb('Phase 10 — offline custom records + forms (§7.3)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;
  let fieldB: Session;
  let mgr: WebSession;

  const req = (method: 'get' | 'post' | 'patch', path: string, s: S, body?: object) => {
    const r = h.http()[method](`${api}${path}`).set(s.headers);
    return body ? r.send(body) : r;
  };
  const push = async (s: S, ops: object[]) =>
    (await req('post', '/mobile/sync/push', s, { operations: ops }).expect(200)).body.data.results as Res[];
  const pullAll = async (s: S, cursor?: string) => {
    await settled(h);
    const out: Change[] = [];
    let c = cursor;
    let last = '';
    let resetRequired = false;
    for (let i = 0; i < 20; i++) {
      const d = (
        await req(
          'get',
          `/mobile/sync/pull?dataset=entity_records${c ? `&cursor=${encodeURIComponent(c)}` : ''}`,
          s,
        ).expect(200)
      ).body.data as { changes: Change[]; nextCursor: string; hasMore: boolean; resetRequired: boolean };
      if (d.resetRequired) {
        resetRequired = true;
        break;
      }
      out.push(...d.changes);
      last = d.nextCursor;
      if (!d.hasMore) break;
      c = d.nextCursor;
    }
    return { changes: out, cursor: last, resetRequired };
  };
  let tagSeq = 0;
  const assetOp = (amount: number, over: Record<string, unknown> = {}) =>
    syncOp({
      entity: 'entity_record',
      op: 'CREATE',
      payload: {
        entityKey: 'asset',
        data: { assetTag: `AT-${++tagSeq}-${randomUUID().slice(0, 4)}`, name: `Laptop ${tagSeq}`, amount },
      },
      ...over,
    });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10S');
    B = await seedTestTenant(h, 'P10T');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    // Studio, API only: workflow + entity `asset` (mobileOffline) + amount rule; entity `gadget` (online only)
    await req('post', '/admin/studio/workflows', admin, {
      key: 'asset_flow',
      labels: L('Asset flow'),
      definition: ASSET_WORKFLOW,
      reason: 'assets',
    }).expect(201);
    await req('post', '/admin/studio/workflows/asset_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
    for (const [key, mobileOffline] of [
      ['asset', true],
      ['gadget', false],
    ] as const) {
      await req('post', '/admin/studio/entities', admin, {
        key,
        labels: L(key),
        pluralLabels: L(`${key}s`),
        definition: {
          schema: ASSET_SCHEMA,
          titleTemplate: '{assetTag} – {name}',
          searchFields: ['assetTag', 'name'],
          ...(key === 'asset' ? { workflowKey: 'asset_flow' } : {}),
          ownerMode: 'CREATOR',
          mobileOffline,
        },
        reason: 'r',
      }).expect(201);
      await req('post', `/admin/studio/entities/${key}/publish`, admin, { version: 1, reason: 'go' }).expect(201);
    }
    await createRule(h, admin, 'asset_high', 50_000);
    const roles = (await req('get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    for (const [key, extra] of [
      [
        'FIELD_EMPLOYEE',
        [
          'entity.asset.view',
          'entity.asset.create',
          'entity.asset.update',
          'entity.gadget.view',
          'form.submission.create',
        ],
      ],
      ['MANAGER', ['entity.asset.view', 'entity.asset.create', 'entity.asset.update']],
    ] as const) {
      const id = roles.find((r) => r.key === key)!.id;
      const role = (await req('get', `/admin/roles/${id}`, admin).expect(200)).body.data;
      await req('patch', `/admin/roles/${id}`, admin, {
        permissionKeys: [...role.permissionKeys, ...extra],
        reason: 'records',
        version: role.version,
      }).expect(200);
    }
    // a standalone custom form
    await req('post', '/admin/studio/forms', admin, {
      key: 'shelf_check',
      labels: L('Shelf check'),
      schema: {
        schemaVersion: 1,
        fields: [
          { key: 'facings', type: 'number', required: true, min: 0, max: 50 },
          { key: 'photo', type: 'photo', maxFiles: 1 },
          { key: 'where', type: 'geo' },
        ],
      },
      reason: 'merchandising',
    }).expect(201);
    await req('post', '/admin/studio/forms/shelf_check/publish', admin, { version: 1, reason: 'go' }).expect(201);
    field = await login(h, A.code);
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
  });
  afterAll(async () => h.close());

  it('bootstrap: records + forms in the menu, published forms for offline prefetch; studio stores mobileOffline', async () => {
    const boot = (await req('get', '/mobile/bootstrap', field).expect(200)).body.data;
    const keys = [...boot.navigation.tabs, ...boot.navigation.drawer].map((n: { key: string }) => n.key);
    expect(keys).toEqual(expect.arrayContaining(['records', 'forms']));
    expect(boot.forms).toEqual(
      expect.arrayContaining([
        { key: 'shelf_check', version: 1, purpose: 'custom', updatedAt: expect.any(String) as string },
      ]),
    );
    const ent = (await req('get', '/entities/asset', field).expect(200)).body.data;
    expect(ent.definition.mobileOffline).toBe(true);
    // tenant B: nothing granted → no records menu, gate refuses the dataset
    const bootB = (await req('get', '/mobile/bootstrap', fieldB).expect(200)).body.data;
    expect([...bootB.navigation.tabs, ...bootB.navigation.drawer].map((n: { key: string }) => n.key)).not.toContain(
      'records',
    );
    const denied = await req('get', '/mobile/sync/pull?dataset=entity_records', fieldB).expect(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');
  });

  it('entity_record CREATE / UPDATE / transition offline; approval → ACCEPTED waiting; manager approves', async () => {
    const cheap = assetOp(1200);
    const dear = assetOp(240_000);
    const [r1, r2] = await push(field, [cheap, dear]);
    expect(r1).toMatchObject({ status: 'ACCEPTED', serverVersion: 1 });
    expect(r1!.serverRecord).toMatchObject({ id: cheap.entityId, entityKey: 'asset', stateKey: 'REQUESTED' });
    expect(r2!.serverRecord).toMatchObject({ id: dear.entityId, ownerUserId: A.userId });
    // edit offline
    const [u] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'UPDATE',
        entityId: cheap.entityId,
        baseVersion: 1,
        payload: { data: { name: 'Laptop (spare)' } },
      }),
    ]);
    expect(u).toMatchObject({ status: 'ACCEPTED', serverVersion: 2 });
    expect((u!.serverRecord!.data as Record<string, unknown>).name).toBe('Laptop (spare)');
    // validation by the shared engine: path + code back to the phone
    const [bad] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'CREATE',
        payload: { entityKey: 'asset', data: { name: 'x', amount: -1 } },
      }),
    ]);
    expect(bad).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    expect(JSON.stringify(bad!.error!.details)).toMatch(/assetTag/);
    // transition: below the threshold moves, above waits for the manager
    const [t1, t2] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'ACTION',
        action: 'transition',
        entityId: cheap.entityId,
        baseVersion: 2,
        payload: { transitionKey: 'issue' },
      }),
      syncOp({
        entity: 'entity_record',
        op: 'ACTION',
        action: 'transition',
        entityId: dear.entityId,
        baseVersion: 1,
        payload: { transitionKey: 'issue', comment: 'New laptop' },
      }),
    ]);
    expect(t1).toMatchObject({
      status: 'ACCEPTED',
      serverRecord: { stateKey: 'ISSUED', pendingApprovalRequestId: null },
    });
    expect(t2).toMatchObject({ status: 'ACCEPTED', serverRecord: { stateKey: 'REQUESTED' } });
    const requestId = t2!.serverRecord!.pendingApprovalRequestId as string;
    expect(requestId).toEqual(expect.any(String));
    // while pending: an offline edit is a visible CONFLICT with the server copy (never silently applied)
    const [p] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'UPDATE',
        entityId: dear.entityId,
        baseVersion: t2!.serverVersion,
        payload: { data: { amount: 1 } },
      }),
    ]);
    expect(p).toMatchObject({ status: 'CONFLICT', serverRecord: { pendingApprovalRequestId: requestId } });
    // not from this state → permanent refusal
    const [nf] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'ACTION',
        action: 'transition',
        entityId: cheap.entityId,
        baseVersion: t1!.serverVersion,
        payload: { transitionKey: 'issue' },
      }),
    ]);
    expect(nf).toMatchObject({ status: 'REJECTED', error: { details: { reason: 'NOT_FROM_STATE', permanent: true } } });
    // the manager approves from the inbox → APPROVED target state, pulled by the phone
    const inbox = (await req('get', '/approvals/inbox', mgr).expect(200)).body.data as { id: string }[];
    expect(inbox.map((x) => x.id)).toContain(requestId);
    const d = (await req('get', `/approvals/requests/${requestId}`, mgr).expect(200)).body.data;
    await act(h, mgr, requestId, 'APPROVE', d.version, { comment: 'ok' }).expect(201);
    const { changes } = await pullAll(field);
    expect(changes.find((c) => c.id === dear.entityId)).toMatchObject({
      deleted: false,
      record: { stateKey: 'ISSUED', pendingApprovalRequestId: null },
    });
    // audit + outbox like the web
    const audit = await h.owner.auditLog.findMany({ where: { tenantId: A.tenantId, entityId: cheap.entityId } });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['entity_record.created', 'entity_record.updated', 'entity.record.transitioned']),
    );
  });

  it('permissions: entity key missing → BLOCKED_BY_POLICY (liftable); delete refused; other tenant sees nothing', async () => {
    const [g] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'CREATE',
        payload: { entityKey: 'gadget', data: { assetTag: 'G-1', name: 'g', amount: 1 } },
      }),
    ]);
    expect(g).toMatchObject({
      status: 'BLOCKED_BY_POLICY',
      error: { code: 'FORBIDDEN', details: { permission: 'entity.gadget.create' } },
    });
    expect(g!.error!.details!.permanent).toBeUndefined();
    // tenant B holds no entity key: the gate blocks before the handler
    const [gb] = await push(fieldB, [assetOp(1)]);
    expect(gb).toMatchObject({ status: 'BLOCKED_BY_POLICY', error: { details: { permission: 'entity.*.view' } } });
    const mine = assetOp(10);
    await push(field, [mine]);
    const [del] = await push(field, [
      syncOp({ entity: 'entity_record', op: 'DELETE', entityId: mine.entityId, baseVersion: 1 }),
    ]);
    expect(del).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    // a client cannot name another tenant's record (RLS): NOT_FOUND / DUPLICATE without a leak
    const [x] = await push(field, [
      syncOp({
        entity: 'entity_record',
        op: 'UPDATE',
        entityId: randomUUID(),
        baseVersion: 1,
        payload: { data: { name: 'x' } },
      }),
    ]);
    expect(x).toMatchObject({ status: 'REJECTED', error: { code: 'NOT_FOUND' } });
    // the server owner / creator come from the token, never the payload
    const forged = assetOp(5);
    (forged.payload as Record<string, unknown>).ownerUserId = A.managerId;
    const [fr] = await push(field, [forged]);
    expect(fr!.status).not.toBe('ACCEPTED');
  });

  it('pull entity_records: only mine, only mobileOffline entities; the offline flag and view permission reset the cursor (review H4)', async () => {
    // the manager's own record is not on the field phone
    const m = await req('post', '/entities/asset/records', mgr, {
      data: { assetTag: `MG-${randomUUID().slice(0, 4)}`, name: 'Mgr', amount: 1 },
    }).expect(201);
    const first = await pullAll(field);
    const ids = first.changes.filter((c) => !c.deleted).map((c) => c.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids).not.toContain(m.body.data.id);
    expect(new Set(first.changes.map((c) => c.record?.entityKey).filter(Boolean))).toEqual(new Set(['asset']));
    const setOffline = async (on: boolean) => {
      const e = (await req('get', '/admin/studio/entities/asset', admin).expect(200)).body.data;
      const saved = await req('patch', '/admin/studio/entities/asset', admin, {
        definition: { ...e.draft, mobileOffline: on },
        version: e.version,
        reason: on ? 'offline again' : 'online only',
      });
      if (saved.status !== 200) throw new Error(JSON.stringify(saved.body));
      await req('post', '/admin/studio/entities/asset/publish', admin, {
        version: saved.body.data.version,
        reason: 'toggle',
      }).expect(201);
    };
    // off → the phone's cursor is no longer valid: resetRequired; a fresh pull holds no live asset record
    await setOffline(false);
    expect((await pullAll(field, first.cursor)).resetRequired).toBe(true);
    const off = await pullAll(field);
    expect(off.changes.filter((c) => !c.deleted)).toEqual([]);
    // on again → resetRequired, and every record written before (untouched since) comes back
    await setOffline(true);
    expect((await pullAll(field, off.cursor)).resetRequired).toBe(true);
    const on = await pullAll(field);
    expect(on.changes.filter((c) => !c.deleted).map((c) => c.id)).toEqual(expect.arrayContaining(ids));
    // view permission revoked → reset, nothing live; granted back → reset, records back
    const roles = (await req('get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    const fe = roles.find((r) => r.key === 'FIELD_EMPLOYEE')!.id;
    const setView = async (on: boolean) => {
      const role = (await req('get', `/admin/roles/${fe}`, admin).expect(200)).body.data;
      const keys = (role.permissionKeys as string[]).filter((k) => k !== 'entity.asset.view');
      await req('patch', `/admin/roles/${fe}`, admin, {
        permissionKeys: on ? [...keys, 'entity.asset.view'] : keys,
        reason: 'view',
        version: role.version,
      }).expect(200);
    };
    await setView(false);
    expect((await pullAll(field, on.cursor)).resetRequired).toBe(true);
    const revoked = await pullAll(field);
    expect(revoked.changes.filter((c) => !c.deleted)).toEqual([]);
    await setView(true);
    expect((await pullAll(field, revoked.cursor)).resetRequired).toBe(true);
    const back = await pullAll(field);
    expect(back.changes.filter((c) => !c.deleted).map((c) => c.id)).toEqual(expect.arrayContaining(ids));
  });

  it('form_submission CREATE: engine validation, replay, older version kept, withdrawn form → STALE_VERSION', async () => {
    const op = syncOp({
      entity: 'form_submission',
      op: 'CREATE',
      payload: {
        formKey: 'shelf_check',
        formVersion: 1,
        values: { facings: 12, where: { lat: 19.99, lng: 73.78, accuracy: 9, capturedAt: new Date().toISOString() } },
        context: { customerId: A.customerIds[0] },
      },
    });
    const [ok] = await push(field, [op]);
    expect(ok).toMatchObject({
      status: 'ACCEPTED',
      serverRecord: { id: op.entityId, formKey: 'shelf_check', formVersion: 1, customerId: A.customerIds[0] },
    });
    const [again] = await push(field, [op]);
    expect(again!.status).toBe('DUPLICATE_ALREADY_PROCESSED');
    expect(await h.owner.formSubmission.count({ where: { id: op.entityId } })).toBe(1);
    const [bad] = await push(field, [
      syncOp({ entity: 'form_submission', op: 'CREATE', payload: { formKey: 'shelf_check', values: { facings: 99 } } }),
    ]);
    expect(bad).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    expect(JSON.stringify(bad!.error!.details)).toContain('facings');
    // the form is withdrawn while the phone is offline → permanent refusal, the phone stops retrying
    const f = (await req('get', '/admin/studio/forms/shelf_check', admin).expect(200)).body.data;
    await req('post', '/admin/studio/forms/shelf_check/deactivate', admin, {
      version: f.version,
      reason: 'retired',
    }).expect(201);
    const [stale] = await push(field, [
      syncOp({
        entity: 'form_submission',
        op: 'CREATE',
        payload: { formKey: 'shelf_check', formVersion: 1, values: { facings: 1 } },
      }),
    ]);
    expect(stale).toMatchObject({
      status: 'REJECTED',
      error: { code: 'CONFLICT', details: { reason: 'STALE_VERSION', permanent: true } },
    });
    const boot = (await req('get', '/mobile/bootstrap', field).expect(200)).body.data;
    expect((boot.forms as { key: string }[]).map((x) => x.key)).not.toContain('shelf_check');
  });

  it('review M6: a form whose entity the person cannot view right now stays queued (BLOCKED), then goes through', async () => {
    await req('post', '/admin/studio/forms', admin, {
      key: 'asset_note',
      labels: L('Asset note'),
      purpose: 'entity',
      entityKey: 'asset',
      schema: { schemaVersion: 1, fields: [{ key: 'note', type: 'text', required: true }] },
      reason: 'notes',
    }).expect(201);
    await req('post', '/admin/studio/forms/asset_note/publish', admin, { version: 1, reason: 'go' }).expect(201);
    const rec = assetOp(7);
    expect((await push(field, [rec]))[0]!.status).toBe('ACCEPTED');
    const op = syncOp({
      entity: 'form_submission',
      op: 'CREATE',
      payload: {
        formKey: 'asset_note',
        formVersion: 1,
        values: { note: 'scratched' },
        context: { recordId: rec.entityId },
      },
    });
    const roles = (await req('get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    const fe = roles.find((r) => r.key === 'FIELD_EMPLOYEE')!.id;
    const setView = async (on: boolean) => {
      const role = (await req('get', `/admin/roles/${fe}`, admin).expect(200)).body.data;
      const keys = (role.permissionKeys as string[]).filter((k) => k !== 'entity.asset.view');
      await req('patch', `/admin/roles/${fe}`, admin, {
        permissionKeys: on ? [...keys, 'entity.asset.view'] : keys,
        reason: 'view',
        version: role.version,
      }).expect(200);
    };
    await setView(false);
    try {
      const [held] = await push(field, [op]);
      expect(held).toMatchObject({ status: 'BLOCKED_BY_POLICY', error: { details: { reason: 'FORM_NOT_VISIBLE' } } });
      // on the web the hidden form answers exactly like an unknown one (no existence signal)
      const hidden = await req('get', '/forms/asset_note/published', field).expect(404);
      const unknown = await req('get', '/forms/no_such_form/published', field).expect(404);
      expect(hidden.body.error).toEqual({ ...unknown.body.error, requestId: hidden.body.error.requestId });
    } finally {
      await setView(true);
    }
    expect((await push(field, [op]))[0]!.status).toBe('ACCEPTED');
  });

  it('records sort (§7.2): by field asc / desc with keyset pages, empty values last, NOT_SORTABLE', async () => {
    for (const amount of [300, 100, 200]) await push(field, [assetOp(amount)]);
    const page = async (q: string) =>
      (await req('get', `/entities/asset/records?${q}`, field).expect(200)).body as {
        data: { data: Record<string, unknown> }[];
        pagination: { nextCursor: string | null; hasMore: boolean };
      };
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const b = await page(`sort=amount&order=asc&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...b.data.map((r) => r.data.amount as number));
      cursor = b.pagination.nextCursor;
      if (!b.pagination.hasMore) break;
    }
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    const desc = (await page('sort=amount&order=desc&limit=200')).data.map((r) => r.data.amount as number);
    expect(desc).toEqual([...seen].sort((a, b) => b - a));
    const byName = (await page('sort=name&order=asc&limit=200')).data.map((r) => r.data.name as string);
    expect(byName).toEqual([...byName].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    const bad = await req('get', '/entities/asset/records?sort=nope', field).expect(400);
    expect(bad.body.error.details).toEqual([{ path: 'sort', code: 'NOT_SORTABLE' }]);
    // a cursor of another sort is refused
    const c1 = (await page('sort=amount&order=asc&limit=1')).pagination.nextCursor!;
    await req('get', `/entities/asset/records?sort=amount&order=desc&cursor=${encodeURIComponent(c1)}`, field).expect(
      400,
    );
    // review L2: a hand-edited cursor value that does not cast is a 400 (never a 500)
    const [, , , , id] = JSON.parse(Buffer.from(c1.slice(2), 'base64url').toString('utf8')) as unknown[];
    const forged = 's.' + Buffer.from(JSON.stringify(['amount', 'asc', false, 'abc', id])).toString('base64url');
    const f400 = await req(
      'get',
      `/entities/asset/records?sort=amount&order=asc&cursor=${encodeURIComponent(forged)}`,
      field,
    );
    expect(f400.status).toBe(400);
    expect(f400.body.error.details).toEqual([{ path: 'cursor', code: 'INVALID' }]);
    // the server's own timestamptz cursor text (e.g. "2027-01-10 09:00:00.123+05:30") is accepted on the next page
    const t1 = (await page('sort=updatedAt&order=asc&limit=1')).pagination.nextCursor!;
    await req(
      'get',
      `/entities/asset/records?sort=updatedAt&order=asc&limit=1&cursor=${encodeURIComponent(t1)}`,
      field,
    ).expect(200);
  });

  it('web ask: export.csv takes the list query (search / state / f. / sort) with the list validation, scope and order', async () => {
    const roles = (await req('get', '/admin/roles', admin).expect(200)).body.data as { id: string; key: string }[];
    const mid = roles.find((r) => r.key === 'MANAGER')!.id;
    const role = (await req('get', `/admin/roles/${mid}`, admin).expect(200)).body.data;
    await req('patch', `/admin/roles/${mid}`, admin, {
      permissionKeys: [...new Set([...(role.permissionKeys as string[]), 'entity.asset.export'])],
      reason: 'export',
      version: role.version,
    }).expect(200);
    const m = await webLogin(h, A.code, '9876543211');
    const tag = `EXP-${randomUUID().slice(0, 6)}`;
    for (const [i, amount] of [30, 10, 20].entries())
      expect(
        (
          await push(field, [
            assetOp(amount, {
              payload: {
                entityKey: 'asset',
                data: { assetTag: `${tag}-${i}`, name: i === 1 ? '=HYPERLINK("x")' : `Export ${i}`, amount },
              },
            }),
          ])
        )[0]!.status,
      ).toBe('ACCEPTED');
    const csv = (q: string, s: { headers: Record<string, string> } = m) =>
      req('get', `/entities/asset/records/export.csv?${q}`, s);
    const col = (text: string, name: string) => {
      const lines = text.trim().split(/\r?\n/);
      const i = lines[0]!.split(',').indexOf(name);
      return lines.slice(1).map((l) => l.split(',')[i]);
    };
    // the list's search + sort → the file has exactly those rows in that order
    const list = (
      await req('get', `/entities/asset/records?search=${tag}&sort=amount&order=asc&limit=200`, m).expect(200)
    ).body.data as { data: { amount: number } }[];
    const file = (await csv(`search=${tag}&sort=amount&order=asc`).expect(200)).text;
    expect(col(file, 'amount').map(Number)).toEqual(list.map((r) => r.data.amount));
    expect(col(file, 'amount').map(Number)).toEqual([10, 20, 30]);
    expect(col((await csv(`search=${tag}&sort=amount&order=desc`).expect(200)).text, 'amount').map(Number)).toEqual([
      30, 20, 10,
    ]);
    // a field filter (search field) and a state filter
    expect(col((await csv(`f.assetTag=${tag}-2`).expect(200)).text, 'assetTag')).toEqual([`${tag}-2`]);
    expect(col((await csv(`search=${tag}&state=NO_SUCH_STATE`).expect(200)).text, 'amount')).toEqual([]);
    // formula-injection protection kept
    expect(file).toContain(`'=HYPERLINK`);
    // same validation as the list
    expect((await csv('sort=nope').expect(400)).body.error.details).toEqual([{ path: 'sort', code: 'NOT_SORTABLE' }]);
    expect((await csv('f.amount=1').expect(400)).body.error.details).toEqual([
      { path: 'f.amount', code: 'NOT_FILTERABLE' },
    ]);
    // permission unchanged: the field user holds no entity.asset.export
    await csv(`search=${tag}`, field).expect(403);
  });

  describe('M.2-#23 Offline sync never duplicates or silently loses data', () => {
    it('the same operation twice (also concurrently) creates one record; every operation of a batch gets an answer', async () => {
      const op = assetOp(77);
      const [a, b] = await Promise.all([push(field, [op]), push(field, [op])]);
      const statuses = [a[0]!.status, b[0]!.status].sort();
      expect(statuses).toEqual(['ACCEPTED', 'DUPLICATE_ALREADY_PROCESSED']);
      expect(await h.owner.entityRecord.count({ where: { id: op.entityId } })).toBe(1);
      // a batch with a bad operation in the middle: the others apply, the bad one is answered, none disappears
      const ops = [
        assetOp(1),
        syncOp({ entity: 'entity_record', op: 'CREATE', payload: { entityKey: 'asset', data: {} } }),
        assetOp(2),
      ];
      const res = await push(field, ops);
      expect(res.map((r) => r.operationId)).toEqual(ops.map((o) => o.operationId));
      expect(res.map((r) => r.status)).toEqual(['ACCEPTED', 'REJECTED', 'ACCEPTED']);
      expect(await h.owner.entityRecord.count({ where: { id: { in: ops.map((o) => o.entityId) } } })).toBe(2);
    });

    it('dependent operations in one batch apply in order; a replay after an app restart (new session) is DUPLICATE', async () => {
      const c = assetOp(40);
      const ops = [
        c,
        syncOp({
          entity: 'entity_record',
          op: 'UPDATE',
          entityId: c.entityId,
          baseVersion: 1,
          payload: { data: { name: 'Renamed offline' } },
        }),
        syncOp({
          entity: 'entity_record',
          op: 'ACTION',
          action: 'transition',
          entityId: c.entityId,
          baseVersion: 2,
          payload: { transitionKey: 'issue' },
        }),
      ];
      const first = await push(field, ops);
      expect(first.map((r) => [r.status, r.serverVersion])).toEqual([
        ['ACCEPTED', 1],
        ['ACCEPTED', 2],
        ['ACCEPTED', 3],
      ]);
      // the app was killed before it stored the answers: a new login replays the whole outbox
      const again = await login(h, A.code);
      const replay = await push(again, ops);
      expect(replay.map((r) => r.status)).toEqual(Array(3).fill('DUPLICATE_ALREADY_PROCESSED'));
      expect(replay[2]).toMatchObject({ serverVersion: 3, serverRecord: { stateKey: 'ISSUED' } });
      expect(await h.owner.entityRecord.count({ where: { id: c.entityId } })).toBe(1);
      const log = await h.owner.workflowTransitionLog.count({ where: { recordId: c.entityId } });
      expect(log).toBe(1);
    });

    it('a stale offline edit never overwrites the server: CONFLICT with the server copy, then a rebased edit applies', async () => {
      const op = assetOp(50);
      await push(field, [op]);
      const cur = (await req('get', `/entities/asset/records/${op.entityId}`, field).expect(200)).body.data;
      await req('patch', `/entities/asset/records/${op.entityId}`, field, {
        data: { name: 'Web edit' },
        version: cur.version,
      }).expect(200);
      const [c] = await push(field, [
        syncOp({
          entity: 'entity_record',
          op: 'UPDATE',
          entityId: op.entityId,
          baseVersion: 1,
          payload: { data: { name: 'Phone edit' } },
        }),
      ]);
      expect(c).toMatchObject({ status: 'CONFLICT', serverVersion: 2, serverRecord: { data: { name: 'Web edit' } } });
      const [ok] = await push(field, [
        syncOp({
          entity: 'entity_record',
          op: 'UPDATE',
          entityId: op.entityId,
          baseVersion: 2,
          payload: { data: { name: 'Phone edit' } },
        }),
      ]);
      expect(ok).toMatchObject({ status: 'ACCEPTED', serverVersion: 3 });
      // pulled back exactly once with the latest version
      const { changes } = await pullAll(field);
      const mine = changes.filter((x) => x.id === op.entityId);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ version: 3, record: { data: expect.objectContaining({ name: 'Phone edit' }) } });
    });
  });
});
