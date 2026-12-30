import { randomUUID } from 'node:crypto';
import { type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness, login, type Session, webLogin } from '../support/harness.js';

type Contact = {
  lastContactAt: string | null;
  lastWorkReceivedAt: string | null;
  lastWorkingDay: string | null;
  devices: { id: string; status: string; unsent: { operations: number; files: number; reportedAt: string } | null }[];
  unsentAfter: string;
};
type Result = { contact: Contact; warnings: { code: string; params: Record<string, unknown> }[] };

/** P11-C51: before somebody leaves or moves, the preview says what may still be on their phone. Nothing is blocked. */
describeDb('Phase 11 — P11-C51: unsent work before an exit or transfer', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  const OLD = '2026-01-05T06:00:00.000Z';
  const heartbeat = (s: Session, unsent?: unknown) =>
    h
      .http()
      .post('/api/v1/mobile/devices/heartbeat')
      .set(s.headers)
      .send({ appVersion: '1.0.0', appBuild: 1, ...(unsent === undefined ? {} : { unsent }) });
  const push = (s: Session, body: object) =>
    h
      .http()
      .post('/api/v1/mobile/sync/push')
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const exit = async (f: HandoverFixture, body: object = {}, save = false): Promise<Result> => {
    const r = await f.post(`/employees/${f.first}/exit${save ? '' : '/preview'}`, {
      kind: 'EXIT',
      reason: 'Leaves',
      ...body,
    });
    expect(r.status, JSON.stringify(r.body.error)).toBe(200);
    return r.body.data as Result;
  };
  const codes = (r: Result) => r.warnings.map((w) => w.code).filter((c) => /UNSENT|CONTACT/.test(c));
  const device = (f: HandoverFixture, s: Session) =>
    h.owner.device.findFirstOrThrow({ where: { tenantId: f.tenantId, deviceKey: s.deviceId } });
  /** the seeded devices and sessions are out of the way */
  const fixture = async (code: string) => {
    const f = await handoverFixture(h, code);
    const s = await login(h, f.A.code);
    const { id } = await device(f, s);
    await h.owner.device.updateMany({ where: { userId: f.first, id: { not: id } }, data: { status: 'REVOKED' } });
    return { f, s, id };
  };

  it('an older app: not known, never 0; then the heartbeat reports, numbers that make no sense are ignored', async () => {
    const { f, s, id } = await fixture('UNS1');
    await heartbeat(s).expect(200);
    const own = async () => (await exit(f)).contact.devices.find((d) => d.id === id)!;
    expect((await own()).unsent).toBeNull();
    expect(codes(await exit(f))).toEqual([]);

    await heartbeat(s, { operations: 3, files: 2, oldestAt: OLD }).expect(200);
    const r = await exit(f);
    expect((await own()).unsent).toMatchObject({ operations: 3, files: 2, oldestAt: OLD });
    expect(r.warnings.find((w) => w.code === 'UNSENT_WORK')!.params).toMatchObject({
      operations: 3,
      files: 2,
      oldestAt: OLD,
    });
    expect(r.contact.unsentAfter).toBe('CANNOT_BE_SENT');

    // a heartbeat without the field says nothing new; one with nonsense neither, and it is not refused
    await heartbeat(s).expect(200);
    for (const bad of [{ operations: -1, files: 0, oldestAt: null }, { operations: 'x' }, 7, null])
      await heartbeat(s, bad).expect(200);
    expect((await own()).unsent).toMatchObject({ operations: 3, files: 2 });

    // a clock that runs ahead: not later than now; nothing left: no oldest, no warning
    await heartbeat(s, { operations: 1, files: 0, oldestAt: '2099-01-01T00:00:00.000Z' }).expect(200);
    const d = await device(f, s);
    expect(d.unsentOldestAt!.getTime()).toBeLessThanOrEqual(Date.now());
    await heartbeat(s, { operations: 0, files: 0, oldestAt: OLD }).expect(200);
    expect((await own()).unsent).toMatchObject({ operations: 0, files: 0, oldestAt: null });
    expect(codes(await exit(f))).toEqual([]);
  });

  it('a push reports what stays on the phone; nonsense does not stop the push', async () => {
    const { f, s, id } = await fixture('UNS2');
    const op = () => ({
      operationId: randomUUID(),
      entity: 'visit',
      entityId: randomUUID(),
      op: 'UPDATE',
      payload: { notes: 'x' },
      baseVersion: 1,
      clientTime: new Date().toISOString(),
    });
    const sent = await push(s, { operations: [op()], unsent: { operations: 4, files: 0, oldestAt: null } }).expect(200);
    expect(sent.body.data.results).toHaveLength(1);
    const unsent = async () => (await exit(f)).contact.devices.find((d) => d.id === id)!.unsent;
    expect(await unsent()).toMatchObject({ operations: 4, files: 0 });
    const bad = await push(s, { operations: [op()], unsent: { operations: 1e12 } }).expect(200);
    expect(bad.body.data.results).toHaveLength(1);
    await push(s, { operations: [op()] }).expect(200);
    expect(await unsent()).toMatchObject({ operations: 4, files: 0 });
  });

  it('the last contact, the last work received and the last working day', async () => {
    const { f, s, id } = await fixture('UNS3');
    const past = new Date(`${shift(f.A.today, -40)}T06:00:00.000Z`);
    const quiet = async () => {
      await h.owner.device.updateMany({ where: { userId: f.first }, data: { lastSeenAt: past } });
      await h.owner.session.updateMany({ where: { userId: f.first }, data: { lastSeenAt: past } });
    };
    await h.owner.processedSyncOperation.deleteMany({ where: { userId: f.first } });
    await quiet();
    const r = await exit(f);
    expect(r.contact).toMatchObject({ lastContactAt: past.toISOString(), lastWorkReceivedAt: null });
    expect(r.contact.lastWorkingDay! < f.A.today).toBe(true);
    expect(r.contact.devices.find((d) => d.id === id)!.unsent).toBeNull();
    expect(codes(r)).toEqual(['NO_CONTACT_SINCE_WORKING_DAY']);
    // the day named in the request counts
    expect((await exit(f, { lastWorkingDay: f.A.today })).contact.lastWorkingDay).toBe(f.A.today);
    // accepted work is contact, and it is the last work received
    const at = new Date();
    await h.owner.processedSyncOperation.create({
      data: {
        tenantId: f.tenantId,
        userId: f.first,
        operationId: randomUUID(),
        entity: 'visit',
        entityId: randomUUID(),
        op: 'UPDATE',
        status: 'ACCEPTED',
        createdAt: at,
      },
    });
    const after = await exit(f);
    expect(after.contact).toMatchObject({
      lastContactAt: at.toISOString(),
      lastWorkReceivedAt: at.toISOString(),
    });
    expect(codes(after)).toEqual([]);
    await heartbeat(s).expect(200);
  });

  it('several phones are added up; the exit is never blocked; a transfer still accepts the work', async () => {
    const { f, s } = await fixture('UNS4');
    const second = await login(h, f.A.code);
    await h.owner.device.updateMany({ where: { deviceKey: s.deviceId }, data: { status: 'ACTIVE', revokedAt: null } });
    const first = await device(f, s);
    await h.owner.device.update({
      where: { id: first.id },
      data: { unsentOperations: 2, unsentFiles: 1, unsentReportedAt: new Date(OLD) },
    });
    await heartbeat(second, { operations: 5, files: 0, oldestAt: null }).expect(200);
    const want = { operations: 7, files: 1, reportedAt: OLD };
    const move = await f.handOver(f.first, f.taker, '/preview').expect(200);
    expect(move.body.data.contact.unsentAfter).toBe('STILL_ACCEPTED');
    expect((move.body.data as Result).warnings.find((w) => w.code === 'UNSENT_WORK')!.params).toMatchObject(want);

    const r = await exit(f, { revokeDevices: true }, true);
    expect(r.warnings.find((w) => w.code === 'UNSENT_WORK')!.params).toMatchObject(want);
    expect(r.contact.unsentAfter).toBe('CANNOT_BE_SENT');
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: f.first } })).status).toBe('EXITED');
    // and so it is: the phone of somebody who left sends nothing any more
    expect((await heartbeat(second, { operations: 0, files: 0, oldestAt: null })).status).toBeGreaterThanOrEqual(401);
  });

  it('only for whoever may see the preview: not another organization, not the person without the right', async () => {
    const { f } = await fixture('UNS5');
    const other = await handoverFixture(h, 'UNS6');
    const body = { kind: 'EXIT', reason: 'x' };
    const foreign = await other.post(`/employees/${f.first}/exit/preview`, body);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toContain('lastContactAt');
    const manager = await webLogin(h, f.A.code, '9876543211');
    const r = await h
      .http()
      .post(`/api/v1/admin/employees/${f.first}/exit/preview`)
      .set({ ...manager.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
    expect(r.status).toBe(403);
  });
});
