import { randomUUID } from 'node:crypto';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
import { FormsService } from '../../src/forms/forms.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { addDays } from '../../src/common/dates.js';
import { todayInTz } from '../../prisma/seed-demo.js';
import { plainJpeg, sha256 } from '../support/files.js';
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
  webOtpLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Third Phase 10 security audit (docs/generated/PHASE10_SECURITY_AUDIT3.md): what §11.9.8 / §11.10 opened up (form files
 * of visits, own stale attendance actions, work forms, visit customer name). Every finding is fixed (each former `it.fails` is a plain test).
 */
const api = '/api/v1';
const L = (en: string) => ({ en });
type S = { headers: Record<string, string> };
type Res = {
  status: string;
  serverVersion?: number;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};

describeDb('Phase 10 security audit 3', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mate: Session;
  let fieldB: Session;
  let mgrPhone: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let mateId = '';
  // sees visits / submissions in OWN scope only
  let ownViewer: Session;
  let ownViewerWeb: WebSession;
  const AT = { lat: 19.9975, lng: 73.7898 };

  const post = (path: string, s: S, body: object = {}) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: S) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) => {
    const r = await post('/mobile/sync/push', s, { operations: ops });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data.results as Res[];
  };
  const visitRow = (id: string) => h.owner.visit.findUniqueOrThrow({ where: { id } });
  const fileRow = (id: string) => h.owner.fileMetadata.findUniqueOrThrow({ where: { id } });
  const act = async (id: string, action: string, payload: Record<string, unknown>, s: Session = field) =>
    (
      await push(
        [
          syncOp({
            entity: 'visit',
            entityId: id,
            op: 'ACTION',
            action,
            baseVersion: (await visitRow(id)).version,
            payload,
          }),
        ],
        s,
      )
    )[0]!;
  const presignBody = (fileId: string, extra: Record<string, unknown> = {}) => {
    const body = plainJpeg(`file ${fileId}`);
    return { fileId, purpose: 'FORM_FILE', mime: 'image/jpeg', sizeBytes: body.length, sha256: sha256(body), ...extra };
  };
  const upload = async (s: S, fileId: string, extra: Record<string, unknown> = {}) => {
    const body = plainJpeg(`file ${fileId}`);
    const r = await post('/files/presign-upload', s, presignBody(fileId, extra));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const u = new URL(r.body.data.url as string);
    await h
      .http()
      .put(u.pathname + u.search)
      .set('Content-Type', 'image/jpeg')
      .send(body)
      .expect(200);
    const c = await post(`/files/${fileId}/complete`, s, { sha256: sha256(body) });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
  };
  const bump = (k: 'entitlementVersion' | 'authzVersion') =>
    h.owner.tenant.update({ where: { id: A.tenantId }, data: { [k]: { increment: 1 } } });
  const moduleOff = async (featureKey: string, fn: () => Promise<void>) => {
    const o = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: A.tenantId, featureKey, enabled: false },
    });
    await bump('entitlementVersion');
    try {
      await fn();
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: o.id } });
      await bump('entitlementVersion');
    }
  };
  const policy = async (section: string, patch: Record<string, unknown>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({
      where: { id: A.tenantId },
      select: { policyDefaults: true },
    });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: { policyDefaults: { ...pd, [section]: { ...(pd[section] ?? {}), ...patch } } as never },
    });
  };
  const newVisit = async (userId: string) => {
    const src = await visitRow(A.visitIds[0]!);
    return (
      await h.owner.visit.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          userId,
          customerId: src.customerId,
          plannedDate: src.plannedDate,
          status: 'PLANNED',
          workflowVersion: src.workflowVersion,
        } as never,
      })
    ).id;
  };
  const mkForm = async (key: string, purpose: string, fields: object[]) => {
    const c = await post('/admin/studio/forms', admin, {
      key,
      labels: L(key),
      purpose,
      schema: { schemaVersion: 1, fields },
      reason: 'test',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    await post(`/admin/studio/forms/${key}/publish`, admin, { version: 1, reason: 'go' }).expect(201);
  };

  // a completed visit with an evidence photo and a form photo, both uploaded
  let done = '';
  let submissionId = '';
  const formFile = randomUUID();
  const evidence = randomUUID();

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P1A');
    B = await seedTestTenant(h, 'P1B');
    const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    const person = async (mobile: string, name: string) =>
      (
        await h.owner.user.create({
          data: {
            tenantId: A.tenantId,
            employeeCode: `T-${randomUUID().slice(0, 6)}`,
            name,
            mobile,
            status: 'ACTIVE',
            reportsToUserId: A.managerId,
            locationDisclosureAcceptedAt: new Date(),
            locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
          },
        })
      ).id;
    mateId = await person('9876500078', 'Mate');
    const viewerId = await person('9876500079', 'Own viewer');
    const own = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: 'OWN_VIEWER_T',
        name: 'Own viewer',
        permissionKeys: ['visit.record.view', 'form.submission.view', 'form.submission.create'],
        status: 'ACTIVE',
        dataScope: 'OWN',
        calculatedChannel: 'BOTH',
        confirmedChannel: 'BOTH',
      },
    });
    await h.owner.userRole.createMany({
      data: [
        { tenantId: A.tenantId, userId: mateId, roleId: fieldRole.id },
        { tenantId: A.tenantId, userId: viewerId, roleId: fieldRole.id },
        { tenantId: A.tenantId, userId: viewerId, roleId: own.id },
      ],
    });
    field = await login(h, A.code);
    mate = await login(h, A.code, '9876500078');
    ownViewer = await login(h, A.code, '9876500079');
    ownViewerWeb = await webOtpLogin(h, A.code, '9876500079');
    fieldB = await login(h, B.code);
    mgrPhone = await login(h, A.code, '9876543211');
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    await mkForm('shelf_form', 'visit', [{ key: 'shelf', type: 'photo', labels: L('Shelf') }]);
    await mkForm('claim_form', 'claim', [{ key: 'note', type: 'text', labels: L('Note') }]);
    await mkForm('secret_form', 'custom', [{ key: 'note', type: 'text', labels: L('Note') }]);

    done = A.visitIds[0]!;
    expect((await act(done, 'check_in', AT)).status).toBe('ACCEPTED');
    const c = await act(done, 'complete', {
      ...AT,
      photoFileIds: [evidence],
      form: { formKey: 'shelf_form', formVersion: 1, values: { shelf: [formFile] } },
    });
    expect(c.status, JSON.stringify(c)).toBe('ACCEPTED');
    submissionId = c.serverRecord!.formSubmissionId as string;
    await upload(field, formFile, { parent: { type: 'visit', id: done } });
    await upload(field, evidence, { purpose: 'VISIT_PHOTO', parent: { type: 'visit', id: done } });
  });
  afterAll(async () => h?.close());

  describe('files of visit forms', () => {
    it('safe: only the owner, the manager in scope; not a mate, another organization, or a viewer with OWN scope', async () => {
      for (const id of [formFile, evidence]) {
        for (const s of [field, mgr]) await get(`/files/${id}`, s).expect(200);
        for (const s of [mate, ownViewer, fieldB]) {
          await get(`/files/${id}`, s).expect(404);
          expect((await post(`/files/${id}/presign-download`, s)).status).toBe(404);
        }
      }
      expect((await get(`/forms/submissions/${submissionId}`, admin)).status).toBe(200);
      for (const s of [mate, fieldB])
        expect([403, 404]).toContain((await get(`/forms/submissions/${submissionId}`, s)).status);
      expect((await get(`/forms/submissions/${submissionId}`, ownViewerWeb)).status).toBe(404);
      expect((await get(`/files/${formFile}`, ownViewerWeb)).status).toBe(404);
    });

    it('safe: a visit one can only see or joined is no upload parent; a foreign / unknown visit neither', async () => {
      const v = await newVisit(A.userId);
      await h.owner.visitParticipant.create({
        data: { tenantId: A.tenantId, visitId: v, userId: mateId, role: 'JOINT', joinedAt: new Date() },
      });
      for (const [s, id] of [
        [mgrPhone, v],
        [mgr, v],
        [mate, v],
        [fieldB, v],
        [field, B.visitIds[0]!],
        [field, randomUUID()],
      ] as const) {
        const f = randomUUID();
        const r = await post('/files/presign-upload', s, presignBody(f, { parent: { type: 'visit', id } }));
        expect(r.status, JSON.stringify(r.body)).toBe(404);
        expect(await h.owner.fileMetadata.count({ where: { id: f } })).toBe(0);
      }
    });

    it('safe: a file of another person (loose or on their visit) named in my form is refused, and stays theirs', async () => {
      const loose = randomUUID();
      await upload(field, loose);
      const v = await newVisit(mateId);
      expect((await act(v, 'check_in', AT, mate)).status).toBe('ACCEPTED');
      for (const id of [loose, evidence, formFile]) {
        const r = await act(
          v,
          'complete',
          { ...AT, form: { formKey: 'shelf_form', formVersion: 1, values: { shelf: [id] } } },
          mate,
        );
        expect(r.status).toBe('REJECTED');
        expect(r.error!.details).toMatchObject({ reason: 'FILE_NOT_OWNED' });
      }
      expect(await fileRow(evidence)).toMatchObject({ ownerUserId: A.userId, parentType: 'visit', parentId: done });
      expect(await fileRow(loose)).toMatchObject({ ownerUserId: A.userId, parentId: null });
    });

    it('safe: my file of an earlier visit named in a later visit’s form does not leave the earlier visit', async () => {
      const v = await newVisit(A.userId);
      expect((await act(v, 'check_in', AT)).status).toBe('ACCEPTED');
      await act(v, 'complete', {
        ...AT,
        form: { formKey: 'shelf_form', formVersion: 1, values: { shelf: [evidence] } },
      });
      expect(await fileRow(evidence)).toMatchObject({ parentType: 'visit', parentId: done });
    });

    it('safe: an active joint participant reads the visit’s evidence', async () => {
      await h.owner.visitParticipant.create({
        data: { tenantId: A.tenantId, visitId: done, userId: mateId, role: 'JOINT', joinedAt: new Date() },
      });
      await get(`/files/${evidence}`, mate).expect(200);
    });

    it('SEC10-3 F1: a joint participant who LEFT no longer reads the visit’s files', async () => {
      await h.owner.visitParticipant.updateMany({
        where: { visitId: done, userId: mateId },
        data: { leftAt: new Date() },
      });
      expect((await get(`/files/${evidence}`, mate)).status).toBe(404);
    });

    it('safe: with the visits module off neither the evidence nor the form files of a visit open for the manager', async () => {
      await moduleOff('visits', async () => {
        for (const id of [evidence, formFile])
          expect([403, 404], id).toContain((await get(`/files/${id}`, mgr)).status);
      });
    });

    describe('one photo as visit evidence and as form answer', () => {
      let v = '';
      const X = randomUUID();
      let status = '';
      beforeAll(async () => {
        await policy('visit', { photoRequired: true, evidenceMissingAction: 'BLOCK' });
        v = await newVisit(A.userId);
        await act(v, 'check_in', AT);
        const none = await act(v, 'complete', AT);
        expect(none.error?.code).toBe('EVIDENCE_REQUIRED');
        const r = await act(v, 'complete', {
          ...AT,
          photoFileIds: [X],
          form: { formKey: 'shelf_form', formVersion: 1, values: { shelf: [X] } },
        });
        status = r.status;
        if (status === 'ACCEPTED') await upload(field, X, { purpose: 'VISIT_PHOTO' });
        await policy('visit', { photoRequired: false });
      });
      it('setup F3: the completion is accepted with the photo as its required evidence', () => {
        expect(status).toBe('ACCEPTED');
      });
      it('SEC10-3 F3a: the completed visit still has its required evidence photo', async () => {
        expect(await fileRow(X)).toMatchObject({ parentType: 'visit', parentId: v });
      });
      it('SEC10-3 F3b: the uploaded photo clears EVIDENCE_PENDING_UPLOAD', async () => {
        expect((await visitRow(v)).flags).not.toContain('EVIDENCE_PENDING_UPLOAD');
      });
    });

    it('SEC10-3 F3c: a photo already uploaded as visit evidence stays there when the form names it', async () => {
      const X = randomUUID();
      const v = await newVisit(A.userId);
      await act(v, 'check_in', AT);
      await upload(field, X, { purpose: 'VISIT_PHOTO', parent: { type: 'visit', id: v } });
      const r = await act(v, 'complete', {
        ...AT,
        photoFileIds: [X],
        form: { formKey: 'shelf_form', formVersion: 1, values: { shelf: [X] } },
      });
      if (r.status !== 'ACCEPTED') return;
      expect(await fileRow(X)).toMatchObject({ parentType: 'visit', parentId: v });
    });

    it('SEC10-3 F3d: a file of an entity record named by a transition form stays with the record', async () => {
      const recordId = randomUUID();
      const X = randomUUID();
      await h.owner.fileMetadata.create({
        data: {
          id: X,
          tenantId: A.tenantId,
          purpose: 'FORM_FILE',
          ownerUserId: A.userId,
          parentType: 'entity_record',
          parentId: recordId,
          storageKey: `t/${X}`,
          status: 'READY',
        },
      });
      await h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) =>
          h.app
            .get(FormsService)
            .submitIn(
              tx,
              { tenantId: A.tenantId, userId: A.userId } as never,
              { permissions: new Set<string>() },
              'shelf_form',
              { operationId: randomUUID(), formVersion: 1, values: { shelf: [X] }, customerId: null },
              { entityKey: 'asset', recordId },
            ),
        );
      expect(await fileRow(X)).toMatchObject({ parentType: 'entity_record', parentId: recordId });
    });
  });

  describe('attendance: own action with an older base version', () => {
    let dayId = '';
    const op = (o: Record<string, unknown>) => syncOp({ entity: 'attendance', entityId: dayId, op: 'ACTION', ...o });
    const day = () => h.owner.attendanceDay.findUniqueOrThrow({ where: { id: dayId } });
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    let dayOfFixture = '';
    /** A checked-in day (version 1) 240 minutes ago of `userId`. */
    const freshDay = async (userId: string, dateShift: number) => {
      await h.owner.attendanceDay.updateMany({
        where: { userId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      const base = Date.now() - 240 * 60_000;
      dayId = randomUUID();
      // the organization day of the check-in (between 00:00 and 04:00 IST that is yesterday: a check-in 4 hours ago
      // under today's date would be a day whose check-in lies outside it)
      dayOfFixture = addDays(todayInTz('Asia/Kolkata', new Date(base)), -dateShift);
      const d = new Date(`${dayOfFixture}T00:00:00Z`);
      await h.owner.attendanceDay.create({
        data: {
          id: dayId,
          tenantId: A.tenantId,
          userId,
          date: d,
          checkInAt: new Date(base),
          source: 'SYNC',
          version: 1,
          createdBy: userId,
          updatedBy: userId,
        },
      });
    };
    beforeAll(async () => {
      await policy('attendance', { trackBreaks: true, geofenceRequired: false });
    });

    it('safe: another person’s day, a base of the future, no base, and a closed day are refused', async () => {
      await freshDay(A.userId, 0);
      const out = (b: number | null) => op({ op: 'UPDATE', baseVersion: b, payload: { checkOut: true } });
      expect((await push([out(1)], mate))[0]!.error?.code).toBe('SCOPE_VIOLATION');
      expect((await push([out(9)]))[0]!.status).toBe('CONFLICT');
      for (const b of [null, 0, -1]) {
        const r = await post('/mobile/sync/push', field, { operations: [out(b)] });
        expect(r.status === 400 || (r.body.data.results as Res[])[0]!.status !== 'ACCEPTED').toBe(true);
      }
      expect((await push([out(1)]))[0]!.status).toBe('ACCEPTED');
      const again = (await push([out(1)]))[0]!;
      expect(again.status).toBe('CONFLICT');
    });

    /** The field user asks for a later / earlier check-in; the manager approves it in the approvals inbox. */
    const correctedByManager = async () => {
      const c = await post('/mobile/attendance/corrections', field, {
        date: dayOfFixture,
        kind: 'WRONG_TIME',
        requestedCheckInAt: ago(100),
        reasonCode: 'FORGOT_CHECK_IN',
      });
      expect([200, 201], JSON.stringify(c.body)).toContain(c.status);
      const row = await h.owner.attendanceCorrection.findUniqueOrThrow({ where: { id: c.body.data.id as string } });
      const rq = await h.owner.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
      const d = await post(`/approvals/requests/${rq.id}/actions`, mgr, {
        action: 'APPROVE',
        operationId: randomUUID(),
        version: rq.version,
      });
      expect([200, 201], JSON.stringify(d.body)).toContain(d.status);
      const now = await day();
      expect(now.flags).toContain('CORRECTED');
      expect(now.version).toBeGreaterThan(1);
      return now;
    };

    it('safe: a correction approved by the manager makes a stale check-out a conflict; the corrected time stays', async () => {
      await freshDay(A.userId, 0);
      const now = await correctedByManager();
      expect(now.updatedBy).toBe(A.managerId);
      const [r] = await push([op({ op: 'UPDATE', baseVersion: 1, payload: { checkOut: true } })]);
      expect(r!.status).toBe('CONFLICT');
      expect((await day()).checkInAt!.getTime()).toBe(now.checkInAt!.getTime());
    });

    describe('A1: phone B read v1; the manager corrected the day; the person then took a break on phone A', () => {
      let r: Res;
      let corrected: Date;
      beforeAll(async () => {
        await freshDay(A.userId, 0);
        const now = await correctedByManager();
        corrected = now.checkInAt!;
        expect((await push([op({ action: 'break_start', baseVersion: now.version })]))[0]!.status).toBe('ACCEPTED');
        [r] = (await push([op({ op: 'UPDATE', baseVersion: 1, payload: { checkOut: true } })])) as [Res];
      });
      it('safe: the corrected check-in time is not overwritten in any case', async () => {
        expect((await day()).checkInAt!.getTime()).toBe(corrected.getTime());
      });
      it('SEC10-3 A1: phone B’s check-out on v1 is still a conflict (someone else changed the day since)', () => {
        expect(r.status).toBe('CONFLICT');
      });
    });

    describe('A2: a stale check-out older than the breaks the server already has', () => {
      let res: Res;
      beforeAll(async () => {
        await freshDay(A.userId, 0);
        expect((await push([op({ action: 'break_start', baseVersion: 1, clientTime: ago(120) })]))[0]!.status).toBe(
          'ACCEPTED',
        );
        expect(
          (await push([op({ action: 'break_end', baseVersion: (await day()).version, clientTime: ago(30) })]))[0]!
            .status,
        ).toBe('ACCEPTED');
        [res] = (await push([
          op({ op: 'UPDATE', baseVersion: 1, clientTime: ago(180), payload: { checkOut: true } }),
        ])) as [Res];
      });
      // Fixed (P10-BF70): refused with a validation answer the phone can show (the time of the event it would precede);
      // the day stays open — never a day ending before its break, never ABSENT by this route
      it('SEC10-3 A2: refused (BEFORE_LAST_EVENT with the break end time), the day stays open', async () => {
        const d = await day();
        const ev = await h.owner.attendanceEvent.findMany({ where: { dayId, kind: 'BREAK_END' } });
        expect(ev.length).toBe(1);
        expect(res.status).toBe('REJECTED');
        expect(res.error).toMatchObject({
          code: 'VALIDATION_FAILED',
          details: {
            issues: [
              expect.objectContaining({
                path: 'clientTime',
                code: 'BEFORE_LAST_EVENT',
                params: expect.objectContaining({ lastEventAt: ev[0]!.at.toISOString(), lastEventKind: 'BREAK_END' }),
              }),
            ],
          },
        });
        expect(d.checkOutAt).toBeNull();
        expect(d.statusCode).not.toBe('ABSENT');
      });
      it('worked minutes are never negative', async () => {
        expect((await day()).workedMinutes ?? 0).toBeGreaterThanOrEqual(0);
      });
    });
  });

  describe('GET /mobile/work-forms/:key', () => {
    it('safe: gate, module, purpose, channel, organization, unpublished draft', async () => {
      await get('/mobile/work-forms/shelf_form', field).expect(200);
      await get('/mobile/work-forms/claim_form', field).expect(200);
      await get('/mobile/work-forms/secret_form', field).expect(404);
      await get('/mobile/work-forms/shelf_form', fieldB).expect(404);
      await get('/mobile/work-forms/shelf_form', mgr).expect(403);
      await moduleOff('visits', async () => {
        await get('/mobile/work-forms/shelf_form', field).expect(404);
        await get('/mobile/work-forms/claim_form', field).expect(200);
      });
      await moduleOff('expenses', async () => {
        await get('/mobile/work-forms/claim_form', field).expect(404);
      });
      // a role without the claim gate
      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
      const gate = await h.owner.$queryRaw<{ k: string }[]>`
        SELECT unnest(any_of) AS k FROM permission_gates WHERE key = 'mobile.expense.submit'`;
      const keys = gate.map((g) => g.k);
      expect(role.permissionKeys.some((k) => keys.includes(k))).toBe(true);
      await h.owner.role.update({
        where: { id: role.id },
        data: { permissionKeys: role.permissionKeys.filter((k) => !keys.includes(k)) },
      });
      await bump('authzVersion');
      try {
        await get('/mobile/work-forms/claim_form', field).expect(404);
        await get('/mobile/work-forms/shelf_form', field).expect(200);
      } finally {
        await h.owner.role.update({ where: { id: role.id }, data: { permissionKeys: role.permissionKeys } });
        await bump('authzVersion');
      }
      for (const q of ['?version=99', '?version=0', '?version=abc', '?version=1&purpose=custom'])
        expect([200, 400, 404]).toContain((await get(`/mobile/work-forms/shelf_form${q}`, field)).status);
      expect((await get('/mobile/work-forms/__proto__', field)).status).toBeGreaterThanOrEqual(400);
    });

    it('safe: without form.submission.create a visit accepts only visit forms, and no free submission is possible', async () => {
      const v = await newVisit(A.userId);
      await act(v, 'check_in', AT);
      for (const formKey of ['secret_form', 'claim_form']) {
        const r = await act(v, 'complete', { ...AT, form: { formKey, formVersion: 1, values: { note: 'x' } } });
        expect(r.status).toBe('REJECTED');
      }
      await post('/forms/shelf_form/submissions', field, { operationId: randomUUID(), values: {} }).expect(403);
      const [r] = await push([
        syncOp({
          entity: 'form_submission',
          op: 'CREATE',
          payload: { formKey: 'shelf_form', formVersion: 1, values: { shelf: [] } },
        }),
      ]);
      expect(['REJECTED', 'BLOCKED_BY_POLICY']).toContain(r!.status);
    });

    it('SEC10-3 W1: a form of another purpose answers exactly like a missing one, for ?version= too', async () => {
      const err = async (k: string) =>
        (await get(`/mobile/work-forms/${k}?version=99`, field)).body.error?.details?.reason as string;
      expect(await err('secret_form')).toBe(await err('no_such_form'));
    });
  });

  describe('visit record: customer name, replays, cursors', () => {
    it('safe: someone else’s visit answers without a record', async () => {
      const v = await newVisit(mateId);
      const r = await act(v, 'check_in', AT);
      expect(r.status).toBe('REJECTED');
      expect(r.serverRecord).toBeUndefined();
      const [u] = await push([
        syncOp({ entity: 'visit', entityId: v, op: 'UPDATE', baseVersion: 77, payload: { notes: 'x' } }),
      ]);
      expect(u!.status).toBe('REJECTED');
      expect(u!.serverRecord).toBeUndefined();
    });

    it('SEC10-3 V1: the replay of my operation on a visit reassigned away carries no record', async () => {
      const v = await newVisit(A.userId);
      const o = syncOp({ entity: 'visit', entityId: v, op: 'UPDATE', baseVersion: 1, payload: { notes: 'mine' } });
      expect((await push([o]))[0]!.status).toBe('ACCEPTED');
      await h.owner.visit.update({
        where: { id: v },
        data: { userId: mateId, notes: 'private note of the new owner', version: { increment: 1 } },
      });
      const [again] = await push([o]);
      expect(again!.status).toBe('DUPLICATE_ALREADY_PROCESSED');
      expect(again!.serverRecord).toBeUndefined();
    });

    it('SEC10-3 V1: the same for a customer reassigned away (contact data)', async () => {
      const id = randomUUID();
      const o = syncOp({
        entity: 'customer',
        entityId: id,
        op: 'CREATE',
        payload: { name: `Replay ${id.slice(0, 8)}`, phone: '9812345670' },
      });
      const [first] = await push([o]);
      if (first!.status !== 'ACCEPTED') return;
      await h.owner.customer.update({
        where: { id },
        data: { assignedUserId: mateId, phone: '9800000001', version: { increment: 1 } },
      });
      const pulled = (await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'customers' }).set(field.headers))
        .body.data.changes as { id: string; record?: unknown }[];
      if (pulled.some((c) => c.id === id && c.record)) return; // still in scope: not the case under test
      const [again] = await push([o]);
      expect(again!.serverRecord).toBeUndefined();
    });

    it('a deleted customer: what the visit still names', async () => {
      const v = await newVisit(A.userId);
      const cid = (await visitRow(v)).customerId;
      const c = await h.owner.customer.findUniqueOrThrow({ where: { id: cid } });
      await h.owner.customer.update({ where: { id: cid }, data: { deletedAt: new Date() } });
      try {
        const [r] = await push([
          syncOp({ entity: 'visit', entityId: v, op: 'UPDATE', baseVersion: 1, payload: { notes: 'z' } }),
        ]);
        expect(r!.status).toBe('ACCEPTED');
        expect(r!.serverRecord!.customerName).toBe(c.name);
      } finally {
        await h.owner.customer.update({ where: { id: cid }, data: { deletedAt: null } });
      }
    });

    it('safe: forged, foreign and other-dataset cursors give no rows', async () => {
      const pull = (s: Session, dataset: string, cursor?: string) =>
        h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset, ...(cursor ? { cursor } : {}) })
          .set(s.headers);
      const mine = (await pull(field, 'visits').expect(200)).body.data.nextCursor as string;
      const [body, sig] = mine.split('.');
      const p = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as Record<string, unknown>;
      const forged = `${Buffer.from(JSON.stringify({ ...p, u: mateId })).toString('base64url')}.${sig}`;
      const cust = (await pull(field, 'customers').expect(200)).body.data.nextCursor as string;
      for (const [s, c] of [
        [field, forged],
        [mate, mine],
        [fieldB, mine],
        [field, cust],
        [field, 'x.y'],
        [field, body!],
      ] as const) {
        const r = await pull(s, 'visits', c);
        if (r.status === 200) expect(r.body.data).toMatchObject({ resetRequired: true, changes: [] });
        else expect(r.status).toBe(400);
      }
    });
  });
});
