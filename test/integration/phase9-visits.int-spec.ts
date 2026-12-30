import { createHash, randomUUID } from 'node:crypto';
import { addDays } from '../../src/common/dates.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../../src/rbac/disclosure-version.js';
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

const api = '/api/v1';
type Res = {
  status: string;
  serverRecord?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
const L = (en: string) => ({ en });
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describeDb('Phase 9 module 6 — visit execution (§6 / §11.6)', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;
  let field: Session;
  let mgrPhone: Session;
  let fieldB: Session;
  let mgr: WebSession;
  let admin: WebSession;
  let adminB: WebSession;
  let mgrId = '';

  const send = (path: string, body: object, s: WebSession | Session) =>
    h
      .http()
      .post(`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession | Session) => h.http().get(`${api}${path}`).set(s.headers);
  const push = async (ops: Record<string, unknown>[], s: Session = field) =>
    (await send('/mobile/sync/push', { operations: ops }, s).expect(200)).body.data.results as Res[];
  const version = async (id: string) => (await h.owner.visit.findUniqueOrThrow({ where: { id } })).version;
  const act = async (
    id: string,
    action: string,
    payload: Record<string, unknown>,
    s: Session = field,
    clientTime = new Date().toISOString(),
  ) =>
    (
      await push(
        [
          syncOp({
            entity: 'visit',
            entityId: id,
            op: 'ACTION',
            action,
            baseVersion: await version(id),
            clientTime,
            payload,
          }),
        ],
        s,
      )
    )[0]!;
  const policy = async (tenantId: string, visit: Record<string, unknown>) => {
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
    await h.owner.tenant.update({
      where: { id: tenantId },
      data: { policyDefaults: { ...pd, visit: { ...(pd.visit ?? {}), ...visit } } as never },
    });
  };
  // customer 0 of the seed sits at (19.9975, 73.7898)
  const AT = { lat: 19.9975, lng: 73.7898 };
  const FAR = { lat: 20.2, lng: 73.9 };

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'P9V');
    B = await seedTestTenant(h, 'P9W');
    field = await login(h, A.code);
    mgrPhone = await login(h, A.code, '9876543211');
    fieldB = await login(h, B.code);
    mgr = await webLogin(h, A.code, '9876543211');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgrId = (await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } })).id;
    // production defaults of the visit rules (the harness relaxes them for older suites)
    await policy(A.tenantId, { requireAttendance: true, photoRequired: true, minDurationMin: 5 });
    // a published visit form; purpose SURVEY requires it
    await send(
      '/admin/studio/forms',
      {
        key: 'shop_audit',
        labels: L('Shop audit'),
        purpose: 'visit',
        schema: {
          schemaVersion: 1,
          fields: [{ key: 'shelfShare', type: 'number', labels: L('Shelf share %'), required: true, min: 0, max: 100 }],
        },
        reason: 'test',
      },
      admin,
    ).expect(201);
    await send('/admin/studio/forms/shop_audit/publish', { version: 1, reason: 'go' }, admin).expect(201);
    await h.owner.$executeRawUnsafe(
      `UPDATE master_values mv SET metadata = mv.metadata || '{"formKey":"shop_audit","formRequired":true}'::jsonb
         FROM master_lists ml WHERE ml.id = mv.list_id AND ml.key = 'visit_purpose' AND mv.code = 'SURVEY'
          AND mv.tenant_id = '${A.tenantId}'`,
    );
  });
  afterAll(async () => h?.close());

  it('check-in rules: attendance first, radius BLOCK / FLAG, mock + accuracy flags, server-corrected time', async () => {
    const v0 = A.visitIds[0]!;
    const noAtt = await act(v0, 'check_in', { ...AT });
    expect(noAtt.status).toBe('REJECTED');
    expect(noAtt.error).toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'ATTENDANCE_REQUIRED', permanent: true },
    });
    // attendance (phone sync)
    const [att] = await push([
      syncOp({
        entity: 'attendance',
        entityId: randomUUID(),
        op: 'CREATE',
        payload: { date: A.today, checkInLat: AT.lat, checkInLng: AT.lng },
      }),
    ]);
    expect(att!.status).toBe('ACCEPTED');
    // the attendance day must cover the visit's recorded check-in time (review H3): checked in 30 minutes ago
    await h.owner.attendanceDay.update({
      where: { id: att!.serverRecord!.id as string },
      data: { checkInAt: new Date(Date.now() - 30 * 60_000) },
    });
    await policy(A.tenantId, { outOfRadiusAction: 'BLOCK' });
    const out = await act(v0, 'check_in', { ...FAR });
    expect(out.status).toBe('REJECTED');
    expect(out.error!.details).toMatchObject({ reason: 'OUT_OF_RADIUS', radiusM: 200, permanent: true });
    expect(Number(out.error!.details!.distanceM)).toBeGreaterThan(20_000);
    await policy(A.tenantId, { outOfRadiusAction: 'FLAG' });
    // checked in 12 minutes ago while offline (no deviceTime): the client time is kept, flagged OFFLINE
    const ok = await act(v0, 'check_in', { ...FAR, accuracyM: 400, isMock: true }, field, ago(12));
    expect(ok.status).toBe('ACCEPTED');
    expect(ok.serverRecord).toMatchObject({
      status: 'IN_PROGRESS',
      radiusResult: 'OUTSIDE',
      checkInAccuracyM: 400,
      role: 'OWNER',
    });
    expect(ok.serverRecord!.flags).toEqual(
      expect.arrayContaining(['OUT_OF_RADIUS', 'MOCK_LOCATION', 'LOW_ACCURACY', 'OFFLINE']),
    );
    expect(Date.now() - Date.parse(ok.serverRecord!.checkInAt as string)).toBeGreaterThan(11 * 60_000);
    expect(ok.serverRecord!.participants).toEqual([expect.objectContaining({ userId: A.userId, role: 'PRIMARY' })]);
  });

  it('§11.13: check-in after the attendance day was checked out → REJECTED DAY_CHECKED_OUT (permanent), not recorded', async () => {
    await policy(B.tenantId, { requireAttendance: true });
    const [att] = await push(
      [
        syncOp({
          entity: 'attendance',
          entityId: randomUUID(),
          op: 'CREATE',
          payload: { date: B.today, checkInLat: AT.lat, checkInLng: AT.lng },
        }),
      ],
      fieldB,
    );
    expect(att!.status).toBe('ACCEPTED');
    await h.owner.attendanceDay.update({
      where: { id: att!.serverRecord!.id as string },
      data: { checkInAt: new Date(Date.now() - 3 * 3_600_000), checkOutAt: new Date(Date.now() - 3_600_000) },
    });
    const v = B.visitIds[0]!;
    const r = await act(v, 'check_in', { ...AT }, fieldB);
    expect(r).toMatchObject({
      status: 'REJECTED',
      error: {
        code: 'FORBIDDEN',
        details: { reason: 'DAY_CHECKED_OUT', permanent: true, dayId: att!.serverRecord!.id },
      },
    });
    expect((await h.owner.visit.findUniqueOrThrow({ where: { id: v } })).status).toBe('PLANNED');
  });

  it('completion: evidence, minimum duration, outcomes + productive, form, follow-up, duplicate completion', async () => {
    const v0 = A.visitIds[0]!;
    const noPhoto = await act(v0, 'complete', { outcome: 'ORDER' });
    expect(noPhoto).toMatchObject({
      status: 'REJECTED',
      error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['photo'] } },
    });
    // a second visit checked in just now → too short
    const v1 = A.visitIds[1]!;
    expect((await act(v1, 'check_in', { lat: 20.0015, lng: 73.7928 })).status).toBe('ACCEPTED');
    const short = await act(v1, 'complete', { outcome: 'ORDER', photoFileIds: [randomUUID()] });
    expect(short).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    expect(JSON.stringify(short.error!.details)).toContain('MIN_DURATION');
    // simulator M1: the phone shows "at least N minutes (you have M)"
    expect(short.error!.details).toMatchObject({
      issues: [{ code: 'MIN_DURATION', params: { minMinutes: expect.any(Number), actualMinutes: 0 } }],
    });
    // simulator H3: bootstrap carries the same requirements so the phone warns before Complete
    const boot = await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200);
    const rules = boot.body.data.visitRules as {
      minDurationMin: number;
      evidenceMissingAction: string;
      photoRequired: boolean;
      purposes: { code: string; photoMin: number | null }[];
    };
    expect(rules).toMatchObject({ evidenceMissingAction: 'BLOCK', photoRequired: true, shortDurationAction: 'BLOCK' });
    expect(
      (short.error!.details as { issues: { params: { minMinutes: number } }[] }).issues[0]!.params.minMinutes,
    ).toBe(rules.minDurationMin);
    expect(rules.purposes.length).toBeGreaterThan(0);
    // mobile asks (2026-12-22): policy.visit carries the same names; masters sync carries leave_type + purpose metadata
    expect(Object.keys(boot.body.data.policy.visit)).toEqual(
      expect.arrayContaining([
        'minDurationMin',
        'photoRequired',
        'signatureRequired',
        'shortDurationAction',
        'evidenceMissingAction',
      ]),
    );
    const survey = await h.owner.masterValue.findFirstOrThrow({
      where: { tenantId: A.tenantId, code: 'SURVEY', list: { key: 'visit_purpose' } },
    });
    await h.owner.masterValue.update({
      where: { id: survey.id },
      data: { metadata: { photoMin: 2, minDurationMin: 10, signatureRequired: true }, version: { increment: 1 } },
    });
    const masters: { listKey: string; code: string; metadata: Record<string, unknown> }[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const r = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset: 'masters', ...(cursor ? { cursor } : {}) })
          .set(field.headers)
          .expect(200)
      ).body.data as { changes: { record?: (typeof masters)[number] }[]; nextCursor: string; hasMore: boolean };
      masters.push(...r.changes.flatMap((c) => (c.record ? [c.record] : [])));
      cursor = r.nextCursor;
      if (!r.hasMore) break;
    }
    expect(masters.filter((m) => m.listKey === 'leave_type').map((m) => m.code)).toEqual(
      expect.arrayContaining(['CASUAL', 'SICK']),
    );
    expect(masters.find((m) => m.listKey === 'visit_purpose' && m.code === 'SURVEY')!.metadata).toMatchObject({
      photoMin: 2,
      minDurationMin: 10,
      signatureRequired: true,
    });
    await h.owner.masterValue.update({
      where: { id: survey.id },
      data: { metadata: survey.metadata ?? {}, version: { increment: 1 } },
    });
    // nothing of the rejected op stays (savepoint): the referenced photo id was rolled back
    expect(await h.owner.fileMetadata.count({ where: { parentType: 'visit', parentId: v1 } })).toBe(0);

    const photo = randomUUID();
    const d1 = addDays(A.today, 3);
    const done = await act(v0, 'complete', {
      photoFileIds: [photo],
      outcomes: [
        { code: 'ORDER', value: 1200, note: '10 cases' },
        { code: 'COLLECTION', value: 500 },
      ],
      form: { formKey: 'shop_audit', formVersion: 1, values: { shelfShare: 40 } },
      followUp: { kind: 'VISIT', date: d1, note: 'Bring the new scheme' },
      notes: 'Good visit',
    });
    expect(done.status).toBe('ACCEPTED');
    const rec = done.serverRecord!;
    expect(rec).toMatchObject({ status: 'COMPLETED', productive: true, outcome: 'ORDER', photoFileIds: [photo] });
    expect(rec.durationMin as number).toBeGreaterThanOrEqual(11);
    expect(rec.flags).toEqual(expect.arrayContaining(['EVIDENCE_PENDING_UPLOAD']));
    expect(rec.outcomes).toEqual([
      { code: 'ORDER', value: 1200, note: '10 cases' },
      { code: 'COLLECTION', value: 500, note: null },
    ]);
    const sub = await h.owner.formSubmission.findUniqueOrThrow({ where: { id: rec.formSubmissionId as string } });
    expect(sub).toMatchObject({ formKey: 'shop_audit', entityKey: 'visit', recordId: v0, data: { shelfShare: 40 } });
    const fu = await h.owner.carryForwardRecord.findFirstOrThrow({ where: { fromVisitId: v0 } });
    expect(fu).toMatchObject({
      decision: 'FOLLOW_UP',
      newUserId: A.userId,
      toItemId: null,
      remark: 'Bring the new scheme',
    });
    const kinds = (await h.owner.visitEvent.findMany({ where: { visitId: v0 }, orderBy: { at: 'asc' } })).map(
      (e) => e.kind,
    );
    expect(kinds).toEqual(
      expect.arrayContaining([
        'CHECK_IN',
        'COMPLETED',
        'FORM_SUBMITTED',
        'EVIDENCE_ADDED',
        'FOLLOW_UP_CREATED',
        'FLAGGED',
      ]),
    );
    // a second completion is refused (the server copy is never overwritten)
    const again = await act(v0, 'complete', { outcome: 'ORDER', photoFileIds: [photo] });
    expect(again.status).toBe('REJECTED');
    // the trail is append-only for the API role
    await expect(
      h.app
        .get((await import('../../src/prisma/prisma.service.js')).PrismaService)
        .withTenant(A.tenantId, (tx) => tx.$executeRawUnsafe(`DELETE FROM visit_events WHERE visit_id = '${v0}'`)),
    ).rejects.toThrow();
  });

  it('purpose rules (form required), unplanned visits with approval, custom data', async () => {
    // unknown purpose
    const bad = await push([
      syncOp({
        entity: 'visit',
        entityId: randomUUID(),
        op: 'CREATE',
        payload: { customerId: A.customerIds[2], plannedDate: A.today, status: 'UNPLANNED', purposeCode: 'NOPE' },
      }),
    ]);
    expect(bad[0]).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    await policy(A.tenantId, { allowUnplanned: false });
    const off = await push([
      syncOp({
        entity: 'visit',
        entityId: randomUUID(),
        op: 'CREATE',
        payload: { customerId: A.customerIds[2], plannedDate: A.today, status: 'UNPLANNED' },
      }),
    ]);
    expect(off[0]).toMatchObject({
      status: 'REJECTED',
      error: { details: { reason: 'UNPLANNED_NOT_ALLOWED', permanent: true } },
    });
    await policy(A.tenantId, { allowUnplanned: true, unplannedNeedsApproval: true });
    const id = randomUUID();
    const [made] = await push([
      syncOp({
        entity: 'visit',
        entityId: id,
        op: 'CREATE',
        payload: { customerId: A.customerIds[2], plannedDate: A.today, status: 'UNPLANNED', purposeCode: 'SURVEY' },
      }),
    ]);
    expect(made!.status).toBe('ACCEPTED');
    expect(made!.serverRecord).toMatchObject({
      source: 'UNPLANNED',
      purposeCode: 'SURVEY',
      flags: ['UNPLANNED_PENDING_APPROVAL'],
    });
    const row = await h.owner.visit.findUniqueOrThrow({ where: { id } });
    expect(row.unplannedApprovalRequestId).toBeTruthy();
    // executed meanwhile; the purpose needs its form
    expect((await act(id, 'check_in', { lat: 20.0055, lng: 73.7958 }, field, ago(8))).status).toBe('ACCEPTED');
    const noForm = await act(id, 'complete', { outcome: 'ORDER', photoFileIds: [randomUUID()] });
    expect(noForm).toMatchObject({
      status: 'REJECTED',
      error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['form'] } },
    });
    const wrongForm = await act(id, 'complete', {
      outcome: 'ORDER',
      photoFileIds: [randomUUID()],
      form: { formKey: 'shop_audit', formVersion: 1, values: { shelfShare: 400 } },
    });
    expect(wrongForm).toMatchObject({ status: 'REJECTED', error: { code: 'VALIDATION_FAILED' } });
    // manager rejects the unplanned visit → kept for history, flagged, excluded from KPIs
    const inbox = (await get('/approvals/inbox', mgr).expect(200)).body.data as {
      id: string;
      entityKey: string;
      version: number;
    }[];
    const item = inbox.find((i) => i.id === row.unplannedApprovalRequestId)!;
    expect(item.entityKey).toBe('visit');
    await send(
      `/approvals/requests/${item.id}/actions`,
      { action: 'REJECT', version: item.version, operationId: randomUUID(), comment: 'Not on the beat' },
      mgr,
    ).expect(201);
    const after = await h.owner.visit.findUniqueOrThrow({ where: { id } });
    expect(after.flags).toContain('UNPLANNED_REJECTED');
    expect(after.flags).not.toContain('UNPLANNED_PENDING_APPROVAL');
    await policy(A.tenantId, { unplannedNeedsApproval: false });
  });

  it('joint visits: join / leave, permission, scope, duplicate, pull role JOINT', async () => {
    const v2 = A.visitIds[2]!;
    // not joinable while only planned for today? (OPEN today is joinable) → join, then field user starts it
    const j = await act(v2, 'join', { lat: AT.lat, lng: AT.lng }, mgrPhone);
    expect(j.status).toBe('ACCEPTED');
    expect(j.serverRecord).toMatchObject({ role: 'JOINT' });
    expect((j.serverRecord!.participants as { role: string }[]).map((p) => p.role).sort()).toEqual([
      'JOINT',
      'PRIMARY',
    ]);
    expect((await act(v2, 'join', {}, mgrPhone)).error!.code).toBe('DUPLICATE');
    // own visit / another organization / no permission
    expect((await act(v2, 'join', {})).status).toBe('REJECTED');
    expect((await act(v2, 'join', {}, fieldB)).error!.code).toBe('NOT_FOUND');
    // the manager's pull shows the visit read-only
    const pull = (await get('/mobile/sync/pull?dataset=visits', mgrPhone).expect(200)).body.data;
    const mine = (pull.changes as { id: string; record?: Record<string, unknown> }[]).find((c) => c.id === v2);
    expect(mine?.record).toMatchObject({ role: 'JOINT' });
    const left = await act(v2, 'leave_joint', {}, mgrPhone);
    expect(left.status).toBe('ACCEPTED');
    expect(await h.owner.visitParticipant.count({ where: { visitId: v2, leftAt: { not: null } } })).toBe(1);
    expect((await act(v2, 'leave_joint', {}, mgrPhone)).error!.code).toBe('NOT_FOUND');
    const kinds = (await h.owner.visitEvent.findMany({ where: { visitId: v2 } })).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['JOINED', 'LEFT']));
    expect(mgrId).toBeTruthy();
  });

  it('Phase 10 §11.8: a joint visit reaches the joiner through sync while joined and leaves it (tombstone) after', async () => {
    // a peer field user who sees only own visits (FIELD_EMPLOYEE, OWN) but may join any visit of the organization
    const fieldRole = await h.owner.role.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'FIELD_EMPLOYEE' } });
    const joiner = await h.owner.role.create({
      data: {
        tenantId: A.tenantId,
        key: `JOINER_${randomUUID().slice(0, 6)}`,
        name: 'Joiner',
        permissionKeys: ['mobile.access', 'visit.joint.create'],
        status: 'ACTIVE',
        dataScope: 'ORG',
        calculatedChannel: 'MOBILE',
        confirmedChannel: 'MOBILE',
      },
    });
    const u = await h.owner.user.create({
      data: {
        tenantId: A.tenantId,
        employeeCode: `PEER-${randomUUID().slice(0, 6)}`,
        name: 'Peer',
        mobile: '9876500088',
        status: 'ACTIVE',
        locationDisclosureAcceptedAt: new Date(),
        locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
      },
    });
    for (const roleId of [fieldRole.id, joiner.id])
      await h.owner.userRole.create({ data: { tenantId: A.tenantId, userId: u.id, roleId } });
    const peer = await login(h, A.code, '9876500088');
    type Pull = { changes: { id: string; deleted: boolean; record?: Record<string, unknown> }[]; nextCursor: string };
    const pull = async (cursor?: string) =>
      (
        await get(
          `/mobile/sync/pull?dataset=visits${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          peer,
        ).expect(200)
      ).body.data as Pull;
    const v2 = A.visitIds[2]!;
    const first = await pull();
    expect(first.changes.find((c) => c.id === v2)).toBeUndefined();
    // accepted join: the push result and the next pull carry the visit with role JOINT
    const j = await act(v2, 'join', { lat: AT.lat, lng: AT.lng }, peer);
    expect(j.status, JSON.stringify(j.error)).toBe('ACCEPTED');
    expect(j.serverRecord).toMatchObject({ id: v2, role: 'JOINT' });
    const joined = await pull(first.nextCursor);
    const got = joined.changes.find((c) => c.id === v2);
    expect(got).toMatchObject({ deleted: false, record: { role: 'JOINT', userId: A.userId } });
    expect(
      (got!.record!.participants as { userId: string; role: string }[]).find((p) => p.userId === u.id),
    ).toMatchObject({ role: 'JOINT' });
    // a full pull (fresh phone) has it too
    expect((await pull()).changes.find((c) => c.id === v2)?.record).toMatchObject({ role: 'JOINT' });
    // leave: the next incremental pull sends a tombstone; a full pull no longer has it
    expect((await act(v2, 'leave_joint', {}, peer)).status).toBe('ACCEPTED');
    const after = await pull(joined.nextCursor);
    expect(after.changes.find((c) => c.id === v2)).toMatchObject({ deleted: true });
    expect(after.changes.find((c) => c.id === v2)?.record).toBeUndefined();
    expect((await pull()).changes.find((c) => c.id === v2)).toBeUndefined();
    // the owner still has it, without the peer among the participants
    const own = (await get('/mobile/sync/pull?dataset=visits', field).expect(200)).body.data as Pull;
    const mine = own.changes.find((c) => c.id === v2)!;
    expect(mine.record).toMatchObject({ role: 'OWNER' });
    expect((mine.record!.participants as { userId: string }[]).some((p) => p.userId === u.id)).toBe(false);
    // joining again brings it back
    expect((await act(v2, 'join', {}, peer)).status).toBe('ACCEPTED');
    expect((await pull(after.nextCursor)).changes.find((c) => c.id === v2)).toMatchObject({ deleted: false });
    expect((await act(v2, 'leave_joint', {}, peer)).status).toBe('ACCEPTED');
  });

  it('web reads: list, summary, detail (trail, form, evidence, follow-up, access audit), scope, channel, module off', async () => {
    const v0 = A.visitIds[0]!;
    const list = (await get(`/admin/visits?date=${A.today}`, mgr).expect(200)).body;
    const r0 = (list.data as Record<string, unknown>[]).find((r) => r.id === v0)!;
    expect(r0).toMatchObject({
      userId: A.userId,
      status: 'COMPLETED',
      statusCategory: 'DONE',
      source: 'PLANNED',
      productive: true,
      outcomeCodes: ['ORDER', 'COLLECTION'],
      radiusResult: 'OUTSIDE',
      participantCount: 1,
    });
    expect(list.pagination.total).toBeGreaterThanOrEqual(6);
    const unplanned = (await get(`/admin/visits?date=${A.today}&source=UNPLANNED`, mgr).expect(200)).body.data;
    expect(unplanned).toHaveLength(1);
    expect((await get(`/admin/visits?date=${A.today}&flag=OUT_OF_RADIUS`, mgr).expect(200)).body.data).toHaveLength(1);
    await get(`/admin/visits?from=${A.today}&to=${addDays(A.today, 40)}`, mgr).expect(400);
    const sum = (await get(`/admin/visits/summary?date=${A.today}`, mgr).expect(200)).body.data;
    // the unplanned visit was rejected: a count of its own, in no other (P11-C78)
    expect(sum).toMatchObject({ completed: 1, unplanned: 0, rejected: 1, productive: 1, outOfRadius: 1 });
    expect(sum.byUser[0]).toMatchObject({ userId: A.userId, completed: 1 });
    const d = (await get(`/admin/visits/${v0}`, mgr).expect(200)).body.data;
    expect(d.customer).toMatchObject({ id: A.customerIds[0] });
    expect(d.form).toMatchObject({ formKey: 'shop_audit', values: { shelfShare: 40 } });
    expect(d.evidence).toHaveLength(1);
    expect(d.outcomes[0]).toMatchObject({ code: 'ORDER', value: 1200 });
    expect(d.followUps).toEqual([expect.objectContaining({ kind: 'VISIT', status: 'WAITING' })]);
    expect(d.events.map((e: { kind: string }) => e.kind)).toContain('CHECK_IN');
    expect(await h.owner.locationAccessAudit.count({ where: { tenantId: A.tenantId, kind: 'VISIT_DETAIL' } })).toBe(1);
    // isolation / channel / permission
    await get(`/admin/visits/${v0}`, adminB).expect(404);
    const bRows = (await get(`/admin/visits?date=${A.today}`, adminB).expect(200)).body.data as { id: string }[];
    expect(bRows.filter((r) => A.visitIds.includes(r.id))).toEqual([]);
    await get(`/admin/visits?date=${A.today}`, field).expect(403);
    // module off
    await h.owner.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId: B.tenantId, featureKey: 'visits' } },
      create: { tenantId: B.tenantId, featureKey: 'visits', enabled: false, reason: 'test' },
      update: { enabled: false },
    });
    await h.owner.tenant.update({ where: { id: B.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    const b = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    expect((await get('/admin/visits', b).expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
  });

  it('phone pull carries the execution fields', async () => {
    const pull = (await get('/mobile/sync/pull?dataset=visits', field).expect(200)).body.data;
    const v0 = (pull.changes as { id: string; record?: Record<string, unknown> }[]).find(
      (c) => c.id === A.visitIds[0],
    )!;
    expect(v0.record).toMatchObject({
      status: 'COMPLETED',
      productive: true,
      source: 'PLANNED',
      role: 'OWNER',
      outcomes: expect.any(Array),
      photoFileIds: expect.any(Array),
      flags: expect.any(Array),
    });
  });

  it('review M4 / M6: FLAG policies complete with SHORT_DURATION + EVIDENCE_MISSING; earlier follow-up date adjusted', async () => {
    // visit 1 is still checked in (its short completion was refused above)
    const v1 = A.visitIds[1]!;
    await policy(A.tenantId, { evidenceMissingAction: 'FLAG', shortDurationAction: 'FLAG' });
    const r = await act(v1, 'complete', {
      outcome: 'ORDER',
      followUp: { kind: 'VISIT', date: addDays(A.today, -2), note: 'past date' },
    });
    expect(r.status).toBe('ACCEPTED');
    expect(r.serverRecord!.flags).toEqual(expect.arrayContaining(['SHORT_DURATION', 'EVIDENCE_MISSING']));
    const ev = await h.owner.visitEvent.findMany({ where: { visitId: v1, kind: 'FLAGGED' } });
    const adj = ev.find((e) => (e.data as { flags?: string[] }).flags?.includes('FOLLOW_UP_DATE_ADJUSTED'));
    expect(adj?.data).toMatchObject({ requestedDate: addDays(A.today, -2), date: A.today });
    await policy(A.tenantId, { evidenceMissingAction: 'BLOCK', shortDurationAction: 'BLOCK' });
  });

  it('a purpose that asks for 12 photos since before the limit: 10 are enough, earlier photos of the visit count (P11-C56)', async () => {
    const where = { tenantId: A.tenantId, code: 'ORDER', list: { key: 'visit_purpose' } };
    const old = await h.owner.masterValue.findFirstOrThrow({ where });
    const meta = (metadata: unknown) =>
      h.owner.masterValue.update({ where: { id: old.id }, data: { metadata: metadata as never } });
    await meta({ photoMin: 12 });
    try {
      const boot = await h.http().get(`${api}/mobile/bootstrap`).set(field.headers).expect(200);
      expect(boot.body.data.visitRules.purposes.find((p: { code: string }) => p.code === 'ORDER')).toMatchObject({
        photoMin: 10,
      });
      const id = randomUUID();
      const [made] = await push([
        syncOp({
          entity: 'visit',
          entityId: id,
          op: 'CREATE',
          payload: { customerId: A.customerIds[2], plannedDate: A.today, status: 'UNPLANNED', purposeCode: 'ORDER' },
        }),
      ]);
      expect(made!.status).toBe('ACCEPTED');
      const photos = Array.from({ length: 10 }, () => randomUUID());
      const at = { lat: 20.0055, lng: 73.7958 };
      // ids named in a step whose workflow asks for no photo are not attached to the visit: they do not count …
      const cin = await act(id, 'check_in', { ...at, photoFileIds: photos.slice(0, 4) }, field, ago(8));
      expect(cin.status).toBe('ACCEPTED');
      expect(await h.owner.fileMetadata.count({ where: { parentType: 'visit', parentId: id } })).toBe(0);
      // … photos taken earlier and uploaded for this visit do
      for (const fileId of photos.slice(0, 4))
        await h
          .http()
          .post(`${api}/files/presign-upload`)
          .set({ ...field.headers, 'Idempotency-Key': randomUUID() })
          .send({
            fileId,
            purpose: 'VISIT_PHOTO',
            mime: 'image/jpeg',
            sizeBytes: 1000,
            sha256: createHash('sha256').update(fileId).digest('hex'),
            parent: { type: 'visit', id },
          })
          .expect(200);
      // 4 before + 5 = 9: one is missing
      const nine = await act(id, 'complete', { outcome: 'ORDER', photoFileIds: photos.slice(4, 9) });
      expect(nine).toMatchObject({
        status: 'REJECTED',
        error: { code: 'EVIDENCE_REQUIRED', details: { missing: ['photo'] } },
      });
      // 4 + 6 = 10: all photos attached to the visit count, not only those of the last action
      const ten = await act(id, 'complete', { outcome: 'ORDER', photoFileIds: photos.slice(4) });
      expect(ten, JSON.stringify(ten.error)).toMatchObject({
        status: 'ACCEPTED',
        serverRecord: { status: 'COMPLETED' },
      });
    } finally {
      await meta(old.metadata ?? {});
    }
  });
});
