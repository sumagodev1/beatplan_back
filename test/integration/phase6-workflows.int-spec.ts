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
const L = (en: string) => ({ en });

export const ASSET_LIFE = {
  states: [
    { code: 'IN_STORE', category: 'OPEN', labels: L('In store'), initial: true, color: '#64748B' },
    { code: 'ASSIGNED', category: 'IN_PROGRESS', labels: L('Assigned') },
    { code: 'IN_REPAIR', category: 'IN_PROGRESS', labels: L('In repair') },
    { code: 'RETIRED', category: 'DONE', labels: L('Retired'), terminal: true },
  ],
  transitions: [
    {
      from: 'IN_STORE',
      to: 'ASSIGNED',
      action: 'assign',
      labels: L('Assign'),
      evidence: { signature: true },
      sideEffects: [{ type: 'notify', config: { to: 'OWNER', template: 'asset.assigned' } }],
    },
    {
      from: 'ASSIGNED',
      to: 'IN_REPAIR',
      action: 'send_repair',
      guard: { '>': [{ var: 'record.amount' }, 100] },
    },
    { from: 'IN_REPAIR', to: 'ASSIGNED', action: 'repaired' },
    { from: 'ASSIGNED', to: 'IN_STORE', action: 'return', reasonRequired: true },
    { from: 'IN_STORE', to: 'RETIRED', action: 'retire', permissions: ['masters.list.manage'] },
  ],
};

describeDb('Phase 6 — workflow engine: studio, versions, transitions (§4)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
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
  const go = (s: { headers: Record<string, string> }, id: string, body: object) =>
    req('post', `/entities/gadget/records/${id}/transitions`, s, { operationId: randomUUID(), ...body });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'WFA');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
  });
  afterAll(async () => h.close());

  it('studio: seeded defaults, publish-time checks with paths, create + publish', async () => {
    const list = (await req('get', '/admin/studio/workflows', admin).expect(200)).body.data as {
      key: string;
      publishedVersion: number;
    }[];
    expect(list.map((w) => w.key)).toEqual(
      expect.arrayContaining(['beat_plan', 'customer_verification', 'expense_claim', 'task', 'visit', 'work_order']),
    );
    const bp = (await req('get', '/admin/studio/workflows/beat_plan', admin).expect(200)).body.data;
    expect(bp.published.states.find((s: { initial?: boolean }) => s.initial).code).toBe('DRAFT');
    const bad = await req('post', '/admin/studio/workflows', admin, {
      key: 'broken',
      labels: L('Broken'),
      definition: {
        states: [
          { code: 'A', category: 'OPEN', labels: L('A') },
          { code: 'B', category: 'DONE', labels: L('B'), terminal: true },
          { code: 'C', category: 'OPEN', labels: L('C') },
        ],
        transitions: [
          { from: 'A', to: 'B', action: 'go', permissions: ['no.such.key'] },
          { from: 'B', to: 'A', action: 'back' },
          { from: 'A', to: 'Z', action: 'zed', guard: { eval: [1] } },
        ],
      },
      reason: 'r',
    }).expect(400);
    const codes = (bad.body.error.details as { path: string; code: string }[]).map((d) => `${d.path}:${d.code}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        'definition.transitions.1.from:TERMINAL_HAS_TRANSITIONS',
        'definition.transitions.2.to:UNKNOWN_STATE',
        'definition.transitions.0.permissions.0:UNKNOWN_PERMISSION',
      ]),
    );
    expect(codes.some((c) => c.startsWith('definition.transitions.2.guard'))).toBe(true);
    const c = await req('post', '/admin/studio/workflows', admin, {
      key: 'asset_life',
      labels: L('Asset life'),
      definition: ASSET_LIFE,
      reason: 'assets',
    }).expect(201);
    expect(c.body.data).toMatchObject({ publishedVersion: null, hasDraftChanges: true, version: 1, stateCount: 4 });
    const pub = await req('post', '/admin/studio/workflows/asset_life/publish', admin, {
      version: 1,
      reason: 'go',
    }).expect(201);
    expect(pub.body.data).toMatchObject({ fromVersion: null, toVersion: 1, impact: { records: 0 } });
    expect(pub.body.data.diff.statesAdded).toHaveLength(4);
    await req('post', '/admin/studio/workflows/asset_life/publish', admin, { version: 2, reason: 'again' }).expect(201);
  });

  it('records start in the initial state; transitions check permission, evidence, guard, reason; idempotent', async () => {
    await req('post', '/admin/studio/entities', admin, {
      key: 'gadget',
      labels: L('Gadget'),
      pluralLabels: L('Gadgets'),
      definition: {
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'tag', type: 'text', required: true },
            { key: 'amount', type: 'number' },
          ],
        },
        workflowKey: 'asset_life',
      },
      reason: 'r',
    }).expect(201);
    await req('post', '/admin/studio/entities/gadget/publish', admin, { version: 1, reason: 'go' }).expect(201);
    const all = ['view', 'create', 'update'].map((a) => `entity.gadget.${a}`);
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', all);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', all);
    field = await login(h, A.code);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const r = (await req('post', '/entities/gadget/records', field, { data: { tag: 'G1', amount: 50 } }).expect(201))
      .body.data;
    expect(r).toMatchObject({ workflowKey: 'asset_life', workflowVersion: 2, stateKey: 'IN_STORE' });
    const view = (await req('get', `/entities/gadget/records/${r.id}/workflow`, field).expect(200)).body.data;
    expect(view.state).toMatchObject({ code: 'IN_STORE', color: '#64748B' });
    expect(view.available.map((t: { action: string }) => t.action)).toEqual(['assign']); // retire needs masters.list.manage

    const denied = await go(field, r.id, { transition: 'retire', version: 1 }).expect(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');
    const ev = await go(field, r.id, { transition: 'assign', version: 1 }).expect(422);
    expect(ev.body.error).toMatchObject({ code: 'EVIDENCE_REQUIRED', details: { missing: ['signature'] } });
    const opId = randomUUID();
    const evidence = {
      signature: randomUUID(),
      gps: { lat: 19.99, lng: 73.78, accuracy: 12, capturedAt: new Date().toISOString() },
    };
    const ok = await req('post', `/entities/gadget/records/${r.id}/transitions`, field, {
      operationId: opId,
      transition: 'assign',
      version: 1,
      evidence,
    }).expect(201);
    // Evidence is file ids + a full GPS fix (review 2026-12-16): free text / a fix without accuracy is refused.
    const badEv = await go(field, r.id, {
      transition: 'assign',
      version: 1,
      evidence: { signature: 'file:sig-1', gps: { lat: 19.99, lng: 73.78 } },
    }).expect(400);
    expect(badEv.body.error.code).toBe('VALIDATION_FAILED');
    expect(ok.body.data).toMatchObject({
      outcome: 'APPLIED',
      replayed: false,
      record: { stateKey: 'ASSIGNED', version: 2 },
    });
    const again = await req('post', `/entities/gadget/records/${r.id}/transitions`, field, {
      operationId: opId,
      transition: 'assign',
      version: 1,
      evidence,
    }).expect(201);
    expect(again.body.data).toMatchObject({ replayed: true, log: { id: ok.body.data.log.id } });
    const notify = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, eventType: 'workflow.notify' },
    });
    expect(notify).toHaveLength(1);
    expect(notify[0]!.payload).toMatchObject({
      recordId: r.id,
      to: 'ASSIGNED',
      config: { template: 'asset.assigned' },
    });

    const stale = await go(field, r.id, { transition: 'return', version: 1, comment: 'x' }).expect(409);
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    const guard = await go(field, r.id, { transition: 'send_repair', version: 2 }).expect(409);
    expect(guard.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { reason: 'GUARD_FAILED' } });
    const noReason = await go(field, r.id, { transition: 'return', version: 2 }).expect(422);
    expect(noReason.body.error.details.missing).toEqual(['comment']);
    await go(field, r.id, { transition: 'return', version: 2, comment: 'not needed' }).expect(201);
    const done = await go(admin, r.id, { transition: 'retire', version: 3 }).expect(201);
    expect(done.body.data.record.stateKey).toBe('RETIRED');
    const fromTerminal = await go(admin, r.id, {
      transition: 'assign',
      version: 4,
      evidence: { signature: randomUUID() },
    }).expect(409);
    expect(fromTerminal.body.error.details).toMatchObject({
      reason: 'NOT_FROM_STATE',
      state: 'RETIRED',
      available: [],
    });
    const hist = (await req('get', `/entities/gadget/records/${r.id}/workflow`, admin).expect(200)).body.data.history;
    expect(hist.map((x: { action: string }) => x.action)).toEqual(['retire', 'return', 'assign']);
    expect(hist[1]).toMatchObject({
      comment: 'not needed',
      fromState: 'ASSIGNED',
      toState: 'IN_STORE',
      outcome: 'APPLIED',
    });
  });

  it('new versions: running records keep theirs; impact preview; history append-only', async () => {
    const old = (await req('post', '/entities/gadget/records', field, { data: { tag: 'G2', amount: 500 } }).expect(201))
      .body.data;
    const w = (await req('get', '/admin/studio/workflows/asset_life', admin).expect(200)).body.data;
    const v2 = {
      ...ASSET_LIFE,
      states: [...ASSET_LIFE.states, { code: 'LOST', category: 'CANCELLED', labels: L('Lost'), terminal: true }],
      transitions: [...ASSET_LIFE.transitions, { from: 'ASSIGNED', to: 'LOST', action: 'report_lost' }],
    };
    const saved = await req('patch', '/admin/studio/workflows/asset_life', admin, {
      definition: v2,
      version: w.version,
      reason: 'lost',
    }).expect(200);
    const dry = await req('post', '/admin/studio/workflows/asset_life/publish', admin, {
      version: saved.body.data.version,
      reason: 'v3',
      dryRun: true,
    }).expect(201);
    expect(dry.body.data.diff).toMatchObject({
      statesAdded: ['LOST'],
      transitionsAdded: ['ASSIGNED/report_lost→LOST'],
    });
    expect(dry.body.data.impact.byVersionState).toEqual(
      expect.arrayContaining([
        { version: 2, state: 'IN_STORE', records: 1 },
        { version: 2, state: 'RETIRED', records: 1 },
      ]),
    );
    await req('post', '/admin/studio/workflows/asset_life/publish', admin, {
      version: saved.body.data.version,
      reason: 'v3',
    }).expect(201);
    const fresh = (await req('post', '/entities/gadget/records', field, { data: { tag: 'G3' } }).expect(201)).body.data;
    expect(fresh.workflowVersion).toBe(3);
    await go(field, old.id, { transition: 'assign', version: 1, evidence: { signature: randomUUID() } }).expect(201);
    const lost = await go(field, old.id, { transition: 'report_lost', version: 2 }).expect(409); // v2 record: no such action
    expect(lost.body.error.details.reason).toBe('NOT_FROM_STATE');
    // bootstrap visit workflow of the phone is unchanged by other workflows (Phase 7 default: with exception states)
    const boot = await req('get', '/mobile/bootstrap', field).expect(200);
    expect(boot.body.data.workflows.visit.states.map((s: { code: string }) => s.code)).toEqual([
      'PLANNED',
      'UNPLANNED',
      'RESCHEDULE_REQUESTED',
      'IN_PROGRESS',
      'COMPLETED',
      'MISSED',
      'CANCELLED',
    ]);
    // §11.10.2: the organization's IANA time zone for the phone's organization day
    expect(boot.body.data.tenant.timezone).toBe('Asia/Kolkata');
    expect((await req('get', '/auth/me', field).expect(200)).body.data.tenant.timezone).toBe('Asia/Kolkata');

    // §11.10.1: record users without studio.workflow.manage get state / transition labels with the entity
    await req('get', '/admin/studio/workflows/asset_life', field).expect(403);
    const ent = (await req('get', '/entities/gadget', field).expect(200)).body.data;
    expect(ent.workflow).toMatchObject({ key: 'asset_life', version: 3 });
    expect(ent.workflow.states.find((s: { code: string }) => s.code === 'IN_STORE')).toMatchObject({
      labels: expect.any(Object),
      color: '#64748B',
      initial: true,
      retired: false,
    });
    expect(ent.workflow.states.find((s: { code: string }) => s.code === 'LOST')).toMatchObject({
      category: 'CANCELLED',
      labels: { en: 'Lost' },
      terminal: true,
    });
    expect(ent.workflow.transitions).toEqual(
      expect.arrayContaining([{ action: 'report_lost', from: 'ASSIGNED', to: 'LOST', labels: {} }]),
    );
    expect(JSON.stringify(ent.workflow)).not.toMatch(/"guard"|"permissions"|"sideEffects"/);
    const listed = (await req('get', '/entities', field).expect(200)).body.data.find(
      (e: { key: string }) => e.key === 'gadget',
    );
    expect(listed.workflow.version).toBe(3);

    const client = new pg.Client({ connectionString: inject('appUrl') });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [A.tenantId]);
      await expect(client.query(`UPDATE workflow_transitions_log SET comment = 'x'`)).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });

  it('review M12 / M13: core workflows — required actions, frozen structure, labels still editable', async () => {
    type Def = { states: { code: string; labels: Record<string, string> }[]; transitions: { action: string }[] };
    const ec = (await req('get', '/admin/studio/workflows/expense_claim', admin).expect(200)).body.data as {
      published: Def;
      draft: Def | null;
      version: number;
    };
    const ver = ec.draft ? ec.version : 0;
    const noPaid = { ...ec.published, transitions: ec.published.transitions.filter((t) => t.action !== 'mark_paid') };
    const r1 = await req('patch', '/admin/studio/workflows/expense_claim', admin, {
      version: ver,
      definition: noPaid,
      reason: 'drop paid',
    }).expect(400);
    expect(JSON.stringify(r1.body.error.details)).toContain('REQUIRED_ACTION');
    const lr = (await req('get', '/admin/studio/workflows/leave_request', admin).expect(200)).body.data as {
      published: Def;
      draft: Def | null;
      version: number;
    };
    const lver = lr.draft ? lr.version : 0;
    const extra = {
      ...lr.published,
      states: [...lr.published.states, { code: 'ON_HOLD', category: 'OPEN', labels: L('On hold') }],
    };
    const r2 = await req('patch', '/admin/studio/workflows/leave_request', admin, {
      version: lver,
      definition: extra,
      reason: 'hold',
    }).expect(400);
    expect(JSON.stringify(r2.body.error.details)).toContain('STRUCTURE_LOCKED');
    // labels may change
    const relabel = {
      ...lr.published,
      states: lr.published.states.map((st, i) => (i === 0 ? { ...st, labels: { ...st.labels, en: 'Waiting' } } : st)),
    };
    await req('patch', '/admin/studio/workflows/leave_request', admin, {
      version: lver,
      definition: relabel,
      reason: 'label',
    }).expect(200);
  });
});
