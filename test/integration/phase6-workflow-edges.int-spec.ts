import { randomUUID } from 'node:crypto';
import { act, req } from '../support/approvals.js';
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

const L = (en: string) => ({ en, hi: en, mr: en });
const KIT = ['view', 'create', 'update'].map((a) => `entity.kit.${a}`);
type S = { headers: Record<string, string> };
type Rec = { id: string; version: number; stateKey: string; data: Record<string, unknown> };
/** Outbox events of workflow side effects / state actions (§11.5, §11.9.6). */
const SIDE_EFFECT_EVENTS = ['workflow.notify', 'workflow.createTask', 'workflow.startSla', 'workflow.webhook'];
const note = (template: string, to = 'OWNER') => ({ type: 'notify', config: { to, template } });

/**
 * Workflow runtime edge cases (PHASE6_CONTRACT §4, §11.5, §11.8.3, §11.9.6): state entry / exit actions when an
 * approval is approved or rejected (to `rejectTo`), none on creation or on a self-transition, nothing queued while a
 * request is pending; guards reading `$ctx.roles`; evidence shapes (file ids, gps accuracy + offset) and form
 * evidence; auto-numbering edges (§11.9.3): no backfill, PATCH repeating the stored value, growth past the padding,
 * import with an empty column.
 */
const KIT_FLOW = {
  states: [
    { code: 'DRAFT', category: 'OPEN', labels: L('Draft'), initial: true, onEnter: [note('kit.draft_entered')] },
    {
      code: 'REVIEW',
      category: 'IN_PROGRESS',
      labels: L('Review'),
      onEnter: [{ type: 'startSla', config: { hours: 4 } }],
      onExit: [note('kit.left_review')],
    },
    {
      code: 'OK',
      category: 'IN_PROGRESS',
      labels: L('OK'),
      onEnter: [{ type: 'createTask', config: { title: 'Ship the kit', assignTo: 'OWNER' } }],
      onExit: [note('kit.left_ok')],
    },
    { code: 'REJECTED', category: 'CANCELLED', labels: L('Rejected'), terminal: true, onEnter: [note('kit.rejected')] },
    { code: 'DONE', category: 'DONE', labels: L('Done'), terminal: true },
  ],
  transitions: [
    { from: 'DRAFT', to: 'DRAFT', action: 'touch', sideEffects: [note('kit.touched', 'ACTOR')] },
    { from: 'DRAFT', to: 'REVIEW', action: 'submit', sideEffects: [note('kit.submitted', 'ACTOR')] },
    { from: 'DRAFT', to: 'REVIEW', action: 'submit_site', evidence: { photo: true, gps: true } },
    {
      from: 'REVIEW',
      to: 'OK',
      action: 'approve',
      rejectTo: 'REJECTED',
      sideEffects: [note('kit.approved', 'ACTOR')],
    },
    { from: 'OK', to: 'OK', action: 'inspect', evidence: { form: 'kit_check' } },
    { from: 'OK', to: 'DONE', action: 'close', guard: { in: ['MANAGER', { var: '$ctx.roles' }] } },
  ],
};
const KIT_SCHEMA = {
  schemaVersion: 1,
  fields: [
    { key: 'kitNo', type: 'text', labels: L('Kit no.') },
    { key: 'name', type: 'text', labels: L('Name'), required: true },
  ],
};

describeDb('Phase 6 — workflow runtime and auto-number edge cases', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let manager: WebSession;
  let field: Session;
  const create = (s: S, data: Record<string, unknown>) => req(h, 'post', '/entities/kit/records', s, { data });
  const go = (s: S, id: string, body: Record<string, unknown>) =>
    req(h, 'post', `/entities/kit/records/${id}/transitions`, s, { operationId: randomUUID(), ...body });
  /** `TRIGGER:event:state[:template]` of the side-effect outbox events of a record, except the ids in `seen`. */
  const effects = async (recordId: string, seen: Set<string> = new Set()) => {
    const events = await h.owner.outboxEvent.findMany({
      where: { tenantId: A.tenantId, aggregateId: recordId, eventType: { in: SIDE_EFFECT_EVENTS } },
    });
    return events
      .filter((e) => !seen.has(e.id))
      .map((e) => {
        const p = e.payload as { trigger: string; state: string | null; config: { template?: string } };
        return `${p.trigger}:${e.eventType}:${p.state ?? '-'}${p.config?.template ? `:${p.config.template}` : ''}`;
      })
      .sort();
  };
  /** Ids of the record's side-effect events so far (to look at what an action adds). */
  const mark = async (recordId: string) =>
    new Set(
      (
        await h.owner.outboxEvent.findMany({
          where: { tenantId: A.tenantId, aggregateId: recordId, eventType: { in: SIDE_EFFECT_EVENTS } },
          select: { id: true },
        })
      ).map((e) => e.id),
    );
  const toReview = async (name: string) => {
    const r = (await create(field, { name }).expect(201)).body.data as Rec;
    const t = await go(field, r.id, { transition: 'submit', version: r.version }).expect(201);
    return t.body.data.record as Rec;
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'WFE');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await req(h, 'post', '/admin/studio/forms', admin, {
      key: 'kit_check',
      labels: L('Kit check'),
      purpose: 'custom',
      schema: {
        schemaVersion: 1,
        fields: [
          {
            key: 'result',
            type: 'dropdown',
            labels: L('Result'),
            required: true,
            options: [{ value: 'PASS' }, { value: 'FAIL' }],
          },
          { key: 'remark', type: 'text', labels: L('Remark'), requiredIf: { '==': [{ var: 'result' }, 'FAIL'] } },
        ],
      },
      reason: 'checks',
    }).expect(201);
    await req(h, 'post', '/admin/studio/forms/kit_check/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/workflows', admin, {
      key: 'kit_flow',
      labels: L('Kit flow'),
      definition: KIT_FLOW,
      reason: 'kits',
    }).expect(201);
    await req(h, 'post', '/admin/studio/workflows/kit_flow/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/entities', admin, {
      key: 'kit',
      labels: L('Kit'),
      pluralLabels: L('Kits'),
      definition: { schema: KIT_SCHEMA, titleTemplate: '{name}', searchFields: ['name'], workflowKey: 'kit_flow' },
      reason: 'kits',
    }).expect(201);
    await req(h, 'post', '/admin/studio/entities/kit/publish', admin, { version: 1, reason: 'go' }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules', admin, {
      key: 'kit_rule',
      labels: L('Kit approval'),
      entityKey: 'kit',
      definition: { triggerActions: ['approve'], steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }] },
      reason: 'kits need a manager',
    }).expect(201);
    await req(h, 'post', '/admin/studio/approval-rules/kit_rule/publish', admin, { version: 1, reason: 'go' }).expect(
      201,
    );
    await grantToRole(h, A.tenantId, 'FIELD_EMPLOYEE', [...KIT, 'form.submission.create']);
    await grantToRole(h, A.tenantId, 'MANAGER', KIT);
    await grantToRole(h, A.tenantId, 'ORG_ADMIN', [...KIT, 'entity.kit.import']);
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    manager = await webLogin(h, A.code, '9876543211');
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  it('no entry action on creation (initial state); a self-transition queues only its own side effects', async () => {
    const r = (await create(field, { name: 'Kit A' }).expect(201)).body.data as Rec;
    expect(r.stateKey).toBe('DRAFT');
    expect(await effects(r.id)).toEqual([]);
    const t = await go(field, r.id, { transition: 'touch', version: r.version }).expect(201);
    expect(t.body.data).toMatchObject({ outcome: 'APPLIED', record: { stateKey: 'DRAFT' } });
    expect(await effects(r.id)).toEqual(['TRANSITION:workflow.notify:-:kit.touched']);
  });

  it('approval: nothing queued while pending; on APPROVE exit → transition → entry run once', async () => {
    const r = await toReview('Kit B');
    const before = await mark(r.id);
    const p = await go(field, r.id, { transition: 'approve', version: r.version }).expect(201);
    expect(p.body.data.outcome).toBe('PENDING_APPROVAL');
    expect(await effects(r.id, before)).toEqual([]);
    const requestId = p.body.data.record.pendingApprovalRequestId as string;
    await act(h, manager, requestId, 'APPROVE', 1).expect(201);
    const rec = (await req(h, 'get', `/entities/kit/records/${r.id}`, field).expect(200)).body.data as Rec;
    expect(rec.stateKey).toBe('OK');
    expect(await effects(r.id, before)).toEqual(
      [
        'EXIT:workflow.notify:REVIEW:kit.left_review',
        'TRANSITION:workflow.notify:-:kit.approved',
        'ENTER:workflow.createTask:OK',
      ].sort(),
    );
  });

  it('approval rejected: the record goes to rejectTo with exit + entry actions, never the transition effects', async () => {
    const r = await toReview('Kit C');
    const before = await mark(r.id);
    const p = await go(field, r.id, { transition: 'approve', version: r.version }).expect(201);
    await act(h, manager, p.body.data.record.pendingApprovalRequestId as string, 'REJECT', 1, {
      comment: 'Incomplete',
    }).expect(201);
    const rec = (await req(h, 'get', `/entities/kit/records/${r.id}`, field).expect(200)).body.data as Rec;
    expect(rec.stateKey).toBe('REJECTED');
    expect(await effects(r.id, before)).toEqual(
      ['EXIT:workflow.notify:REVIEW:kit.left_review', 'ENTER:workflow.notify:REJECTED:kit.rejected'].sort(),
    );
    const wf = (await req(h, 'get', `/entities/kit/records/${r.id}/workflow`, field).expect(200)).body.data;
    expect(wf.history[0]).toMatchObject({ outcome: 'REJECTED', fromState: 'REVIEW', toState: 'REJECTED' });
    expect(wf.available).toEqual([]);
  });

  it('evidence: required parts listed, file ids and gps shape enforced, valid evidence stored in the log', async () => {
    const r = (await create(field, { name: 'Kit D' }).expect(201)).body.data as Rec;
    const missing = await go(field, r.id, { transition: 'submit_site', version: r.version }).expect(422);
    expect(missing.body.error).toMatchObject({ code: 'EVIDENCE_REQUIRED' });
    expect([...(missing.body.error.details.missing as string[])].sort()).toEqual(['gps', 'photo']);
    const gps = { lat: 18.52, lng: 73.85, accuracy: 9, capturedAt: '2026-12-16T10:00:00+05:30' };
    const bad: [string, Record<string, unknown>][] = [
      ['photo is not a file id', { photos: ['photo-1'], gps }],
      ['more than 10 photos', { photos: Array.from({ length: 11 }, () => randomUUID()), gps }],
      ['gps without accuracy', { photos: [randomUUID()], gps: { lat: 18.52, lng: 73.85, capturedAt: gps.capturedAt } }],
      ['capturedAt without offset', { photos: [randomUUID()], gps: { ...gps, capturedAt: '2026-12-16T10:00:00' } }],
      ['latitude out of range', { photos: [randomUUID()], gps: { ...gps, lat: 123 } }],
    ];
    for (const [why, evidence] of bad) {
      const res = await go(field, r.id, { transition: 'submit_site', version: r.version, evidence });
      expect(res.status, why).toBe(400);
      expect(res.body.error.code, why).toBe('VALIDATION_FAILED');
    }
    const photos = [randomUUID(), randomUUID()];
    const ok = await go(field, r.id, {
      transition: 'submit_site',
      version: r.version,
      evidence: { photos, gps },
    }).expect(201);
    expect(ok.body.data.log.evidence).toMatchObject({ photos, gps: { accuracy: 9 } });
    expect(ok.body.data.record.stateKey).toBe('REVIEW');
    expect(await effects(r.id)).toEqual(['ENTER:workflow.startSla:REVIEW']);
  });

  it('form evidence: missing → 422 form, invalid values → 400 engine codes (nothing stored), valid → submission linked', async () => {
    const r = await toReview('Kit E');
    const p = await go(field, r.id, { transition: 'approve', version: r.version }).expect(201);
    await act(h, manager, p.body.data.record.pendingApprovalRequestId as string, 'APPROVE', 1).expect(201);
    const rec = (await req(h, 'get', `/entities/kit/records/${r.id}`, field).expect(200)).body.data as Rec;
    const missing = await go(field, r.id, { transition: 'inspect', version: rec.version }).expect(422);
    expect(missing.body.error.details).toMatchObject({ missing: ['form'], form: 'kit_check' });
    const invalid = await go(field, r.id, {
      transition: 'inspect',
      version: rec.version,
      formValues: { result: 'FAIL' },
    }).expect(400);
    expect(invalid.body.error.details).toEqual([expect.objectContaining({ code: 'REQUIRED' })]);
    const wrongOption = await go(field, r.id, {
      transition: 'inspect',
      version: rec.version,
      formValues: { result: 'MAYBE' },
    }).expect(400);
    expect(wrongOption.body.error.details).toEqual([expect.objectContaining({ code: 'OPTION' })]);
    expect(await h.owner.formSubmission.count({ where: { tenantId: A.tenantId, recordId: r.id } })).toBe(0);
    const beforeInspect = await mark(r.id);
    const ok = await go(field, r.id, {
      transition: 'inspect',
      version: rec.version,
      formValues: { result: 'FAIL', remark: 'Scratched lid', extra: 'dropped' },
    }).expect(201);
    expect(ok.body.data.log.submissionId).toEqual(expect.any(String));
    const sub = await h.owner.formSubmission.findUniqueOrThrow({
      where: { id: ok.body.data.log.submissionId as string },
    });
    expect(sub).toMatchObject({
      recordId: r.id,
      formKey: 'kit_check',
      data: { result: 'FAIL', remark: 'Scratched lid' },
    });
    // a self-transition: no exit / entry actions of OK
    expect(await effects(r.id, beforeInspect)).toEqual([]);
  });

  it('guard over $ctx.roles: hidden from and refused for the field user, available to and applied by the manager', async () => {
    const r = await toReview('Kit F');
    const p = await go(field, r.id, { transition: 'approve', version: r.version }).expect(201);
    await act(h, manager, p.body.data.record.pendingApprovalRequestId as string, 'APPROVE', 1).expect(201);
    const rec = (await req(h, 'get', `/entities/kit/records/${r.id}`, field).expect(200)).body.data as Rec;
    const fv = (await req(h, 'get', `/entities/kit/records/${r.id}/workflow`, field).expect(200)).body.data;
    expect(fv.available.map((a: { action: string }) => a.action)).not.toContain('close');
    const mv = (await req(h, 'get', `/entities/kit/records/${r.id}/workflow`, manager).expect(200)).body.data;
    expect(mv.available.map((a: { action: string }) => a.action)).toContain('close');
    const refused = await go(field, r.id, { transition: 'close', version: rec.version }).expect(409);
    expect(refused.body.error).toMatchObject({ code: 'INVALID_TRANSITION', details: { reason: 'GUARD_FAILED' } });
    const done = await go(manager, r.id, { transition: 'close', version: rec.version }).expect(201);
    expect(done.body.data.record.stateKey).toBe('DONE');
  });

  it('auto-numbering added later: no backfill, numbers grow past the padding, PATCH may repeat the stored value, empty import column', async () => {
    const old = (await create(admin, { name: 'Before numbering' }).expect(201)).body.data as Rec;
    const e = (await req(h, 'get', '/admin/studio/entities/kit', admin).expect(200)).body.data;
    await req(h, 'patch', '/admin/studio/entities/kit', admin, {
      version: e.version,
      definition: { ...e.draft, autoNumber: { field: 'kitNo', pattern: 'K{SEQ:2}', reset: 'NEVER' } },
      reason: 'numbers',
    }).expect(200);
    const e2 = (await req(h, 'get', '/admin/studio/entities/kit', admin).expect(200)).body.data;
    await req(h, 'post', '/admin/studio/entities/kit/publish', admin, { version: e2.version, reason: 'go' }).expect(
      201,
    );

    const stillOld = (await req(h, 'get', `/entities/kit/records/${old.id}`, admin).expect(200)).body.data as Rec;
    expect(stillOld.data.kitNo ?? null).toBeNull();
    const first = (await create(admin, { name: 'First numbered' }).expect(201)).body.data as Rec;
    expect(first.data.kitNo).toBe('K01');
    // repeating the stored value is not a change
    const same = await req(h, 'patch', `/entities/kit/records/${first.id}`, admin, {
      data: { kitNo: 'K01', name: 'Renamed' },
      version: first.version,
    }).expect(200);
    expect(same.body.data.data).toMatchObject({ kitNo: 'K01', name: 'Renamed' });
    // the old record cannot be given a number by hand either
    const hand = await req(h, 'patch', `/entities/kit/records/${old.id}`, admin, {
      data: { kitNo: 'K77' },
      version: stillOld.version,
    }).expect(400);
    expect(hand.body.error.details[0]).toMatchObject({
      path: 'kitNo',
      code: 'READ_ONLY',
      params: { reason: 'AUTO_NUMBER' },
    });
    // padding is a minimum width: the number grows
    await h.owner.entityNumberCounter.updateMany({
      where: { tenantId: A.tenantId, entityKey: 'kit', periodKey: 'ALL' },
      data: { lastValue: 99n },
    });
    expect(((await create(admin, { name: 'Hundred' }).expect(201)).body.data as Rec).data.kitNo).toBe('K100');
    // an import file may carry the column empty
    const imp = await req(h, 'post', '/entities/kit/imports', admin, {
      csv: 'name,kitNo\nImported,\n',
      dryRun: false,
    }).expect(201);
    expect(imp.body.data).toMatchObject({ status: 'DONE', result: { created: 1, errors: [] } });
    const list = (await req(h, 'get', '/entities/kit/records?search=Imported', admin).expect(200)).body.data as Rec[];
    expect(list.map((x) => x.data.kitNo)).toEqual(['K101']);
  });
});
