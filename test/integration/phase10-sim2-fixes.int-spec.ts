import { randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { encodeCursor } from '../../src/sync/cursor.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { VisitExecutionService } from '../../src/visits/visit-execution.service.js';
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
  type WebSession,
} from '../support/harness.js';

/**
 * PHASE10_CONTRACT §11.10 — server causes found by simulator run 2 (PHASE10_TEST_REPORT2.md): C1 form files of a visit
 * completion, C2 offline check-out after a selfie upload, H1 JOINT role, H2 work forms without form.submission.create,
 * the Field Employee role channel, M3 an offline claim missing a required custom field.
 */
const api = '/api/v1';
const L = (en: string) => ({ en });
type Res = {
  status: string;
  serverVersion?: number;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type Ticket = { fileId: string; url: string; headers: Record<string, string> };

describeDb('Phase 10 — simulator run 2 server fixes', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let fieldB: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let mgrId = '';
  const AT = { lat: 19.9975, lng: 73.7898 };
  const near = { checkInLat: 19.9976, checkInLng: 73.7899 };

  const send = (path: string, body: object, s: WebSession | Session) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) =>
    (await send('/mobile/sync/push', { operations: ops }, s).expect(200)).body.data.results as Res[];
  const visitVersion = async (id: string) => (await h.owner.visit.findUniqueOrThrow({ where: { id } })).version;
  const act = async (id: string, action: string, payload: Record<string, unknown>, s: Session = field) =>
    (
      await push(
        [syncOp({ entity: 'visit', entityId: id, op: 'ACTION', action, baseVersion: await visitVersion(id), payload })],
        s,
      )
    )[0]!;
  const local = (url: string) => {
    const u = new URL(url);
    return u.pathname + u.search;
  };
  const presign = (s: Session | WebSession, body: Record<string, unknown>) => send('/files/presign-upload', body, s);
  /** The phone's upload: presign (with or without a parent) → PUT → complete. */
  const upload = async (s: Session, fileId: string, purpose: string, parent?: { type: string; id: string }) => {
    const body = plainJpeg(`file ${fileId}`);
    const r = await presign(s, {
      fileId,
      purpose,
      mime: 'image/jpeg',
      sizeBytes: body.length,
      sha256: sha256(body),
      ...(parent ? { parent } : {}),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const t = r.body.data as Ticket;
    await h
      .http()
      .put(local(t.url))
      .set('Content-Type', t.headers['Content-Type'] ?? 'image/jpeg')
      .send(body)
      .expect(200);
    const c = await h
      .http()
      .post(`${api}/files/${fileId}/complete`)
      .set(s.headers)
      .send({ sha256: sha256(body) });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    return c.body.data as { id: string; status: string };
  };
  const presignBody = (fileId: string, extra: Record<string, unknown> = {}) => {
    const body = plainJpeg(`file ${fileId}`);
    return { fileId, purpose: 'FORM_FILE', mime: 'image/jpeg', sizeBytes: body.length, sha256: sha256(body), ...extra };
  };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P10S');
    B = await seedTestTenant(h, 'P10T');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // a published visit form with a photo and a signature, and a custom-purpose form
    await send(
      '/admin/studio/forms',
      {
        key: 'outlet_proof',
        labels: L('Outlet proof'),
        purpose: 'visit',
        schema: {
          schemaVersion: 1,
          fields: [
            { key: 'shelf', type: 'photo', labels: L('Shelf photo') },
            { key: 'sign', type: 'signature', labels: L('Owner signature') },
          ],
        },
        reason: 'test',
      },
      admin,
    ).expect(201);
    await send('/admin/studio/forms/outlet_proof/publish', { version: 1, reason: 'go' }, admin).expect(201);
    await send(
      '/admin/studio/forms',
      {
        key: 'free_survey',
        labels: L('Free survey'),
        purpose: 'custom',
        schema: { schemaVersion: 1, fields: [{ key: 'note', type: 'text', labels: L('Note') }] },
        reason: 'test',
      },
      admin,
    ).expect(201);
    await send('/admin/studio/forms/free_survey/publish', { version: 1, reason: 'go' }, admin).expect(201);
  });
  afterAll(async () => h?.close());

  describe('C1 — files of a visit purpose form', () => {
    const P = randomUUID(); // photo field
    const S = randomUUID(); // signature field
    const X = randomUUID(); // visit photo (evidence)
    let v0 = '';
    let submissionId = '';

    it('complete through sync: the form files are reserved for the submission, the visit photo for the visit', async () => {
      v0 = A.visitIds[0]!;
      expect((await act(v0, 'check_in', AT)).status).toBe('ACCEPTED');
      const done = await act(v0, 'complete', {
        ...AT,
        photoFileIds: [X],
        form: { formKey: 'outlet_proof', formVersion: 1, values: { shelf: [P], sign: S } },
      });
      expect(done.status, JSON.stringify(done)).toBe('ACCEPTED');
      submissionId = done.serverRecord!.formSubmissionId as string;
      for (const id of [P, S])
        expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id } })).toMatchObject({
          status: 'PENDING_UPLOAD',
          parentType: 'form_submission',
          parentId: submissionId,
        });
    });

    it('an installed phone uploads with parent = that visit: accepted (also after an earlier refusal), parent kept', async () => {
      // the same file id with a wrong visit is refused (MISMATCH) — and the retry with the right visit succeeds
      const wrong = await presign(field, presignBody(P, { parent: { type: 'visit', id: A.visitIds[1]! } }));
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.details[0]).toMatchObject({ path: 'parent', code: 'MISMATCH' });
      expect(await upload(field, P, 'FORM_FILE', { type: 'visit', id: v0 })).toMatchObject({ status: 'READY' });
      expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: P } })).toMatchObject({
        parentType: 'form_submission',
        parentId: submissionId,
      });
    });

    it('the current phone uploads without a parent: accepted, parent kept', async () => {
      expect(await upload(field, S, 'FORM_FILE')).toMatchObject({ status: 'READY' });
      expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: S } })).toMatchObject({
        parentType: 'form_submission',
        parentId: submissionId,
      });
    });

    it('the visit photo upload does not raise the visit version (C2: bookkeeping is not an edit)', async () => {
      const before = await visitVersion(v0);
      await upload(field, X, 'VISIT_PHOTO', { type: 'visit', id: v0 });
      const v = await h.owner.visit.findUniqueOrThrow({ where: { id: v0 } });
      expect(v.version).toBe(before);
      expect(v.flags).not.toContain('EVIDENCE_PENDING_UPLOAD');
    });

    it('the web reads the files on the visit and on the submission', async () => {
      const d = (await get(`/admin/visits/${v0}`, mgr).expect(200)).body.data;
      expect(d.form).toMatchObject({ formKey: 'outlet_proof', values: { shelf: [P], sign: S } });
      const sub = (await get(`/forms/submissions/${submissionId}`, admin).expect(200)).body.data;
      expect(sub.data).toMatchObject({ shelf: [P], sign: S });
      for (const id of [P, S]) {
        expect((await get(`/files/${id}`, mgr).expect(200)).body.data).toMatchObject({ status: 'READY' });
        await send(`/files/${id}/presign-download`, {}, mgr).expect(200);
      }
    });

    it('simulator part 2 N2: the list shows the visit form submission to whoever reads it alone, and hides it alike', async () => {
      const ids = async (s: WebSession) =>
        ((await get(`/forms/outlet_proof/submissions`, s).expect(200)).body.data as { id: string }[]).map((r) => r.id);
      // the Org Admin (form.submission.view, organization scope) — empty before the fix while the detail read worked
      expect(await ids(admin)).toContain(submissionId);
      await get(`/forms/submissions/${submissionId}`, admin).expect(200);
      // filtered by the visit: the same row
      const byRecord = (await get(`/forms/outlet_proof/submissions?recordId=${v0}`, admin).expect(200)).body.data as {
        id: string;
      }[];
      expect(byRecord.map((r) => r.id)).toEqual([submissionId]);
      // the other way: once the visit is gone, neither the list nor the single read shows it
      await h.owner.visit.update({ where: { id: v0 }, data: { deletedAt: new Date() } });
      try {
        expect(await ids(admin)).not.toContain(submissionId);
        await get(`/forms/submissions/${submissionId}`, admin).expect(404);
      } finally {
        await h.owner.visit.update({ where: { id: v0 }, data: { deletedAt: null } });
      }
    });

    it('another person, another organization and a wrong visit stay refused; an unknown id gains nothing', async () => {
      const Q = randomUUID();
      const done = await act(A.visitIds[1]!, 'check_in', AT);
      expect(done.status).toBe('ACCEPTED');
      const c = await act(A.visitIds[1]!, 'complete', {
        ...AT,
        form: { formKey: 'outlet_proof', formVersion: 1, values: { shelf: [Q] } },
      });
      expect(c.status).toBe('ACCEPTED');
      // the manager (another person) — with the visit as parent, and without a parent
      expect((await presign(mgrPhone, presignBody(Q, { parent: { type: 'visit', id: A.visitIds[1]! } }))).status).toBe(
        404,
      );
      const other = await presign(mgrPhone, presignBody(Q));
      expect(other.status).toBe(403);
      expect(other.body.error.details).toMatchObject({ reason: 'FILE_NOT_OWNED' });
      // another organization
      const orgB = await presign(fieldB, presignBody(Q));
      expect(orgB.status).toBe(403);
      expect(orgB.body.error.details).toMatchObject({ reason: 'FILE_NOT_OWNED' });
      // the owner with another of their visits
      expect((await presign(field, presignBody(Q, { parent: { type: 'visit', id: v0 } }))).status).toBe(400);
      expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: Q } })).toMatchObject({
        status: 'PENDING_UPLOAD',
        parentType: 'form_submission',
      });
      // a file id nobody references, uploaded without a parent: the uploader's own loose file, invisible to others,
      // attached to nothing
      const loose = randomUUID();
      await upload(field, loose, 'FORM_FILE');
      expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: loose } })).toMatchObject({
        ownerUserId: A.userId,
        parentType: null,
        parentId: null,
      });
      await get(`/files/${loose}`, mgr).expect(404);
    });

    it('a form file uploaded before the completion synced (parent = the visit) moves to the submission', async () => {
      const v = A.visitIds[2]!;
      const R = randomUUID();
      expect((await act(v, 'check_in', AT)).status).toBe('ACCEPTED');
      await upload(field, R, 'FORM_FILE', { type: 'visit', id: v });
      const c = await act(v, 'complete', {
        ...AT,
        form: { formKey: 'outlet_proof', formVersion: 1, values: { shelf: [R] } },
      });
      expect(c.status, JSON.stringify(c)).toBe('ACCEPTED');
      expect(await h.owner.fileMetadata.findUniqueOrThrow({ where: { id: R } })).toMatchObject({
        parentType: 'form_submission',
        parentId: c.serverRecord!.formSubmissionId,
      });
    });
  });

  describe('H1 — a manager’s team visits', () => {
    it('only a real, active joint participant gets role JOINT', async () => {
      const v = A.visitIds[3]!;
      const role = async () =>
        (
          await h.app
            .get(PrismaService)
            .withTenant(A.tenantId, (tx) => h.app.get(VisitExecutionService).one(tx, v, mgrId))
        ).role;
      expect(await role()).toBeUndefined();
      expect((await act(v, 'join', AT, mgrPhone)).serverRecord).toMatchObject({ role: 'JOINT' });
      expect(await role()).toBe('JOINT');
      const left = await act(v, 'leave_joint', {}, mgrPhone);
      expect(left.status, JSON.stringify(left)).toBe('ACCEPTED');
      expect(await role()).toBeUndefined();
      // the owner still sees OWNER
      const own = await h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => h.app.get(VisitExecutionService).one(tx, v, A.userId));
      expect(own.role).toBe('OWNER');
    });
  });

  describe('C2 — offline check-out after a selfie upload', () => {
    const checkIn = (date: string, extra: Record<string, unknown> = {}) =>
      syncOp({ entity: 'attendance', op: 'CREATE', payload: { date, ...near, ...extra } });
    const checkOut = (id: string, baseVersion: number) =>
      syncOp({
        entity: 'attendance',
        entityId: id,
        op: 'UPDATE',
        baseVersion,
        payload: { checkOut: true, checkOutLat: near.checkInLat, checkOutLng: near.checkInLng },
      });

    it('the selfie upload does not raise the day version; a check-out on the phone’s version is accepted', async () => {
      const selfie = randomUUID();
      const [ci] = await push([checkIn(A.today, { selfieFileId: selfie })]);
      expect(ci!.status, JSON.stringify(ci)).toBe('ACCEPTED');
      const id = ci!.serverRecord!.id as string;
      const read = ci!.serverRecord!.version as number;
      await upload(field, selfie, 'ATTENDANCE_SELFIE', { type: 'attendance_day', id });
      const day = await h.owner.attendanceDay.findUniqueOrThrow({ where: { id } });
      expect(day.version).toBe(read);
      expect(day.flags).not.toContain('EVIDENCE_PENDING_UPLOAD');
      const [co] = await push([checkOut(id, read)]);
      expect(co!.status, JSON.stringify(co)).toBe('ACCEPTED');
    });

    it('a version raised by server bookkeeping only (older server) does not make the own check-out a conflict', async () => {
      const [ci] = await push([checkIn(B.today)], fieldB);
      expect(ci!.status, JSON.stringify(ci)).toBe('ACCEPTED');
      const id = ci!.serverRecord!.id as string;
      const read = ci!.serverRecord!.version as number;
      await h.owner.attendanceDay.update({ where: { id }, data: { version: { increment: 1 } } });
      const [co] = await push([checkOut(id, read)], fieldB);
      expect(co!.status, JSON.stringify(co)).toBe('ACCEPTED');
      expect(co!.serverRecord).toMatchObject({ checkOutAt: expect.any(String) });
    });

    it('real conflicts stay: a day changed by someone else, and an automatic check-out — with the full server record', async () => {
      const [ci] = await push([checkIn(A.today)], mgrPhone);
      expect(ci!.status, JSON.stringify(ci)).toBe('ACCEPTED');
      const id = ci!.serverRecord!.id as string;
      const read = ci!.serverRecord!.version as number;
      // a manager correction (someone else wrote the day)
      const adminId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, email: A.adminEmail } }))
        .id;
      await h.owner.attendanceDay.update({
        where: { id },
        data: { version: { increment: 1 }, updatedBy: adminId, note: 'corrected' },
      });
      const [c1] = await push([checkOut(id, read)], mgrPhone);
      expect(c1!.status).toBe('CONFLICT');
      expect(c1!.serverRecord).toMatchObject({ id, checkInAt: expect.any(String), checkOutAt: null });
      expect(c1!.serverVersion).toBe(read + 1);
      // an automatic check-out
      await h.owner.attendanceDay.update({
        where: { id },
        data: { updatedBy: mgrId, autoCheckedOut: true, checkOutAt: new Date(), version: { increment: 1 } },
      });
      const [c2] = await push([checkOut(id, read + 1)], mgrPhone);
      expect(c2!.status).toBe('CONFLICT');
      expect(c2!.serverRecord).toMatchObject({ id, checkOutAt: expect.any(String) });
    });
  });

  describe('H2 — the purpose form of one’s own work', () => {
    it('loads with the work permission (no form.submission.create); other purposes, web and other modules refused', async () => {
      const perms = (await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } }))
        .permissionKeys;
      expect(perms).not.toContain('form.submission.create');
      await get('/forms/outlet_proof/published', field).expect(403);
      const f = (await get('/mobile/work-forms/outlet_proof', field).expect(200)).body.data;
      expect(f).toMatchObject({ key: 'outlet_proof', version: 1, purpose: 'visit' });
      expect((await get('/mobile/work-forms/outlet_proof?version=1', field).expect(200)).body.data.version).toBe(1);
      await get('/mobile/work-forms/free_survey', field).expect(404);
      await get('/mobile/work-forms/no_such_form', field).expect(404);
      await get('/mobile/work-forms/outlet_proof', mgr).expect(403);
      // another organization: the form does not exist there
      await get('/mobile/work-forms/outlet_proof', fieldB).expect(404);
      // the bootstrap lists it
      const boot = (await get('/mobile/bootstrap', field).expect(200)).body.data as { forms: { key: string }[] };
      expect(boot.forms.map((x) => x.key)).toContain('outlet_proof');
    });
  });

  describe('role channel', () => {
    it('a fresh organization’s Field Employee role is ACTIVE on MOBILE, calculated = confirmed', async () => {
      for (const t of [A, B]) {
        const r = await h.owner.role.findFirstOrThrow({ where: { tenantId: t.tenantId, key: 'FIELD_EMPLOYEE' } });
        expect(r).toMatchObject({ status: 'ACTIVE', calculatedChannel: 'MOBILE', confirmedChannel: 'MOBILE' });
      }
    });
  });

  describe('M3 — an offline claim missing a required custom field', () => {
    it('refused with field messages the phone can show; the corrected claim is accepted', async () => {
      await h
        .http()
        .put(`${api}/admin/custom-fields/claim`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({
          schema: {
            schemaVersion: 1,
            fields: [{ key: 'project', type: 'text', labels: L('Project'), required: true }],
          },
          version: 0,
          reason: 'claims need a project',
        })
        .expect(200);
      const id = randomUUID();
      const payload = { periodFrom: A.today, periodTo: addDays(A.today, 1), items: [] };
      const [r] = await push([syncOp({ entity: 'expense_claim', entityId: id, op: 'CREATE', payload })]);
      expect(r!.status).toBe('REJECTED');
      expect(r!.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { issues: [expect.objectContaining({ path: 'customData.project', code: 'REQUIRED' })] },
      });
      expect(await h.owner.expenseClaim.count({ where: { id } })).toBe(0);
      const [ok] = await push([
        syncOp({
          entity: 'expense_claim',
          entityId: id,
          op: 'CREATE',
          payload: { ...payload, customData: { project: 'P-7' } },
        }),
      ]);
      expect(ok!.status, JSON.stringify(ok)).toBe('ACCEPTED');
    });
  });

  describe('visit customer name (P10-BF64)', () => {
    type Change = { entity: string; id: string; version: number; record?: Record<string, unknown> };
    const pullAll = async (s: Session, start?: string) => {
      const out: Change[] = [];
      let cursor = start;
      for (let i = 0; i < 50; i++) {
        const b = (
          await h
            .http()
            .get(`${api}/mobile/sync/pull`)
            .query({ dataset: 'visits', ...(cursor ? { cursor } : {}) })
            .set(s.headers)
            .expect(200)
        ).body.data as { changes: Change[]; nextCursor: string; hasMore: boolean; resetRequired: boolean };
        if (b.resetRequired) return { out, cursor: '', reset: true };
        out.push(...b.changes);
        cursor = b.nextCursor;
        if (!b.hasMore) break;
      }
      return { out, cursor: cursor!, reset: false };
    };
    const nameOf = async (visitId: string) => {
      const v = await h.owner.visit.findUniqueOrThrow({ where: { id: visitId } });
      return (await h.owner.customer.findUniqueOrThrow({ where: { id: v.customerId } })).name;
    };

    it('the pulled visit carries its customer name — for the owner and on a manager’s phone (team visit)', async () => {
      const v = A.visitIds[0]!;
      const name = await nameOf(v);
      for (const s of [field, mgrPhone]) {
        const { out } = await pullAll(s);
        expect(out.find((c) => c.id === v)?.record).toMatchObject({ customerName: name });
        expect(out.filter((c) => c.record).every((c) => typeof c.record!.customerName === 'string')).toBe(true);
      }
      // another organization never receives it
      expect((await pullAll(fieldB)).out.some((c) => c.id === v)).toBe(false);
    });

    it('the push answer carries it on accepted and conflict paths', async () => {
      const v = A.visitIds[2]!;
      const name = await nameOf(v);
      const base = await visitVersion(v);
      const [stale] = await push([
        syncOp({ entity: 'visit', entityId: v, op: 'UPDATE', baseVersion: base + 5, payload: { notes: 'x' } }),
      ]);
      expect(stale!.status).toBe('CONFLICT');
      expect(stale!.serverRecord).toMatchObject({ customerName: name, version: base });
      const [ok] = await push([
        syncOp({ entity: 'visit', entityId: v, op: 'UPDATE', baseVersion: base, payload: { notes: 'shelf low' } }),
      ]);
      expect(ok!.status, JSON.stringify(ok)).toBe('ACCEPTED');
      expect(ok!.serverRecord).toMatchObject({ customerName: name });
    });

    it('visits already on phones get it: an older cursor re-pulls once (resetRequired), no version raised', async () => {
      const versions = async () =>
        (await h.owner.visit.findMany({ where: { tenantId: A.tenantId }, select: { id: true, version: true } }))
          .map((x) => `${x.id}:${x.version}`)
          .sort();
      const before = await versions();
      const { cursor } = await pullAll(mgrPhone);
      // the same cursor without the record-shape revision = the cursor a phase-09 / earlier server handed out
      const [body] = cursor.split('.');
      const payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as { d: string };
      expect(payload.d).toMatch(/\|pos:[^|]+\|shape:4$/);
      const old = encodeCursor(
        { ...payload, d: payload.d.replace(/\|pos:[^|]+\|shape:4$/, '') } as Parameters<typeof encodeCursor>[0],
        h.app.get<AppConfig>(APP_CONFIG).SYNC_CURSOR_SECRET,
      );
      expect((await pullAll(mgrPhone, old)).reset).toBe(true);
      expect((await pullAll(mgrPhone, cursor)).reset).toBe(false);
      expect(await versions()).toEqual(before);
    });
  });
});
